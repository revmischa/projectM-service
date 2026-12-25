import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { awsEnvironment, Bucket } from '../../../infra/aws.ts';
import { AwsSite } from '../../../infra/cloud.ts';
import { smallSite } from './cloudfront.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

type Env = Record<string, string | undefined>;
/** What a program says, or an error for one that fails. */
type Answer = string | Error;

const ACCOUNT = '111122223333';
let dir = '';
let ran: { line: string; env: Env }[] = [];
/** By what the command contains. The first that fits counts, and all others say nothing. */
let answers: [part: string, answer: (env: Env) => Answer][] = [];
const linesWith = (part: string) => ran.filter(({ line }) => line.includes(part));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'site-'));
  ran = [];
  answers = [];
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], { env }: { env: Env }) => {
    const line = [command, ...args].join(' ');
    ran.push({ line, env });
    const answer = answers.find(([part]) => line.includes(part))?.[1](env) ?? '';
    const child = { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: null };
    const events = Object.assign(new EventEmitter(), child);
    setImmediate(() => {
      const isFailure = answer instanceof Error;
      const output = isFailure ? child.stderr : child.stdout;
      output.emit('data', Buffer.from(isFailure ? answer.message : answer));
      events.emit('close', isFailure ? 1 : 0);
    });
    return events;
  }) as unknown as typeof spawn);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true });
});

const key = (KeyState: string) => JSON.stringify({ KeyMetadata: { KeyId: 'key-1', KeyState } });
const credentials = (id: string) =>
  JSON.stringify({ AccessKeyId: id, SecretAccessKey: 'secret', SessionToken: `token-${id}` });
const asAccount = (): typeof answers => [
  ['get-caller-identity', () => ACCOUNT],
  ['export-credentials', () => credentials('ID')],
  ['describe-key', () => key('Enabled')],
];
const stage = (env: Env = {}) =>
  new AwsSite(
    'dev',
    { AWS_ACCOUNT_ID: ACCOUNT, AWS_REGION: 'us-west-2', ...env },
    join(dir, 'out'),
  );

it('names the files of a folder as they are in the bucket', async () => {
  await mkdir(join(dir, 'presets/1/a'), { recursive: true });
  await writeFile(join(dir, 'file'), '');
  await symlink(join(dir, 'file'), join(dir, 'presets/1/a/source.milk'));
  expect(await new Bucket('files', {}, dir).names('presets/1')).toEqual(['a/source.milk']);
});

describe('the credentials', () => {
  beforeEach(() => {
    vi.stubEnv('SITE_AWS_ACCOUNT_ID', ACCOUNT);
    vi.stubEnv('SITE_AWS_REGION', 'us-west-2');
    vi.stubEnv('SITE_ALERT_EMAIL', 'costs@example.com');
    vi.stubEnv('AWS_REGION', 'us-west-2');
    vi.stubEnv('AWS_PROFILE', 'mine');
    vi.stubEnv('AWS_ACCESS_KEY_ID', undefined);
  });

  it('are renewed by the AWS CLI, and are new each time Alchemy starts', async () => {
    let count = 0;
    answers = [['export-credentials', () => credentials(`ID${++count}`)], ...asAccount()];
    const site = new AwsSite('dev', await awsEnvironment(), join(dir, 'out'));
    await site.deploy(null);
    await site.deploy(smallSite().release);
    const alchemy = linesWith('alchemy deploy').map(({ env }) => env);
    expect(alchemy.map((env) => env.AWS_ACCESS_KEY_ID)).toEqual(['ID1', 'ID2']);
    expect(alchemy.map((env) => env.AWS_SESSION_TOKEN)).toEqual(['token-ID1', 'token-ID2']);
    expect(alchemy.map((env) => env.AWS_PROFILE)).toEqual([undefined, undefined]);
    // With fixed ones it could not renew them during a long upload.
    const [cli] = linesWith('put-bucket-tagging');
    expect([cli?.env.AWS_PROFILE, cli?.env.AWS_ACCESS_KEY_ID]).toEqual(['mine', undefined]);
  });

  it('have to stay those of the same account', async () => {
    answers = asAccount();
    const site = new AwsSite('dev', await awsEnvironment(), join(dir, 'out'));
    answers = [['get-caller-identity', () => '444455556666'], ...asAccount()];
    await expect(site.deploy(null)).rejects.toThrow('another account');
    expect(linesWith('alchemy deploy')).toEqual([]);
  });
});

it('takes the release and the state from nowhere else', async () => {
  answers = asAccount();
  const site = stage({ SITE_WITHOUT_STATE: '1', SITE_RELEASE: '/other.json' });
  await site.deploy(null);
  await site.deploy(smallSite().release);
  const inherited = linesWith('alchemy deploy').map(({ env }) => env);
  expect(inherited.map((env) => env.SITE_WITHOUT_STATE)).toEqual([undefined, undefined]);
  expect(inherited.map((env) => env.SITE_RELEASE)).toEqual([undefined, join(dir, 'release.json')]);
});

describe('destroy', () => {
  it('can be repeated until the key is scheduled for deletion', async () => {
    const isDeleted = () => linesWith('delete-bucket').length > 0;
    answers = [
      ['head-bucket', () => (isDeleted() ? new Error('404') : '')],
      ['schedule-key-deletion', () => new Error('denied')],
      ...asAccount(),
    ];
    await expect(stage().destroy()).rejects.toThrow('denied');
    answers.splice(1, 1);
    await stage().destroy();
    expect(linesWith('schedule-key-deletion')).toHaveLength(2);
    expect(isDeleted()).toBe(true);
  });

  it('goes on when the key is scheduled already', async () => {
    answers = [['describe-key', () => key('PendingDeletion')], ...asAccount()];
    await stage().destroy();
    expect(linesWith('schedule-key-deletion')).toEqual([]);
    expect(linesWith('delete-bucket')).toHaveLength(1);
  });
});

describe('the status', () => {
  it('says what is missing before a deploy is complete', async () => {
    answers = [['__stack_output__', () => '{"bucket":"files"}']];
    const missing = 'no address, distributionId, functions yet';
    await expect(stage().report()).rejects.toThrow(missing);
    await expect(stage().inspect(smallSite().release)).rejects.toThrow(missing);
    answers = [['head-bucket', () => new Error('404')]];
    await expect(stage().report()).rejects.toThrow('not been deployed yet');
  });
});
