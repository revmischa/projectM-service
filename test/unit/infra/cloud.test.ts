import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { awsEnvironment, Bucket } from '../../../infra/aws.ts';
import { AwsSite } from '../../../infra/cloud.ts';
import { foldersOf } from '../../../infra/release.ts';
import type { Stage } from '../../../infra/stage.ts';
import { smallSite } from './cloudfront.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

type Env = Record<string, string | undefined>;
/** What a program says, or an error for one that fails. */
type Answer = string | Error;

const ACCOUNT = '111122223333';
let dir = '';
let ran: { line: string; env: Env; input: string | null }[] = [];
/** By what the command contains. The first that fits counts, and all others say nothing. */
let answers: [part: string, answer: (env: Env) => Answer][] = [];
const linesWith = (part: string) => ran.filter(({ line }) => line.includes(part));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'site-'));
  ran = [];
  answers = [];
  vi.mocked(spawn).mockImplementation(((command: string, args: string[], { env }: { env: Env }) => {
    const line = [command, ...args].join(' ');
    const call = { line, env, input: null as string | null };
    ran.push(call);
    const answer = answers.find(([part]) => line.includes(part))?.[1](env) ?? '';
    const stdin = {
      end: (text: string) => {
        call.input = text;
      },
    };
    const child = { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin };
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

const key = JSON.stringify({ KeyMetadata: { KeyId: 'key-1' } });
const credentials = (id: string) =>
  JSON.stringify({ AccessKeyId: id, SecretAccessKey: 'secret', SessionToken: `token-${id}` });
const asAccount = (): typeof answers => [
  ['get-caller-identity', () => ACCOUNT],
  ['export-credentials', () => credentials('ID')],
  ['describe-key', () => key],
  ['get-parameters', () => JSON.stringify({ Parameters: [] })],
];
const stage = (env: Env = {}, name: Stage = 'dev') =>
  new AwsSite(
    name,
    { AWS_ACCOUNT_ID: ACCOUNT, AWS_REGION: 'us-west-2', SITE_STATE_DIR: dir, ...env },
    join(dir, 'out'),
  );
/** What Alchemy leaves of `dev` on this computer. */
const writeState = async (outputs: object) => {
  await mkdir(join(dir, 'state/trackmelt/dev'), { recursive: true });
  await writeFile(join(dir, 'state/trackmelt/dev/__stack_output__.json'), JSON.stringify(outputs));
};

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
    const site = new AwsSite('prod', await awsEnvironment(), join(dir, 'out'));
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
    const site = new AwsSite('prod', await awsEnvironment(), join(dir, 'out'));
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

describe('the state', () => {
  it('of dev is in the folder that is named, with no bucket or key', async () => {
    answers = asAccount();
    expect(() => stage({ SITE_STATE_DIR: undefined })).toThrow('SITE_STATE_DIR');
    expect(await stage().hasState()).toBe(false);
    await stage().deploy(smallSite().release);
    expect(linesWith('alchemy deploy')[0]?.env.ALCHEMY_DIR).toBe(dir);
    expect(ran.filter(({ line }) => /kms|alchemy-state/.test(line))).toEqual([]);
  });

  it('of dev is gone after a destroy, which can be repeated until then', async () => {
    await expect(stage().destroy()).rejects.toThrow('not been deployed');
    await writeState({});
    answers = [['alchemy destroy', () => new Error('denied')], ...asAccount()];
    await expect(stage().destroy()).rejects.toThrow('denied');
    expect(await stage().hasState()).toBe(true);
    answers = asAccount();
    await stage().destroy();
    expect(await stage().hasState()).toBe(false);
  });

  it('of prod is in a bucket, and never deleted', async () => {
    answers = asAccount();
    expect(await stage({}, 'prod').hasState()).toBe(true);
    expect(linesWith('head-bucket')[0]?.line).toContain(`alchemy-state-trackmelt-prod-${ACCOUNT}`);
    await expect(stage({}, 'prod').destroy()).rejects.toThrow('not on this computer');
    expect(linesWith('alchemy destroy')).toEqual([]);
  });
});

describe('the secrets', () => {
  const release = smallSite().release;

  it('are made before the first deploy, and shown to nobody', async () => {
    answers = asAccount();
    await stage().deploy(release);
    const made = linesWith('put-parameter');
    expect(made.map(({ line }) => /--name (\S+)/.exec(line)?.[1])).toEqual([
      '/trackmelt/dev/secrets/LINK_SECRET',
      '/trackmelt/dev/secrets/WORKER_TOKEN',
      '/trackmelt/dev/secrets/OPERATOR_TOKEN',
      '/trackmelt/dev/secrets/DOWNLOADS_PRIVATE_KEY',
    ]);
    const values = made.map(({ input }) => input ?? '');
    for (const value of values) {
      expect(value.length).toBeGreaterThan(32);
      // Of a key in PEM, the first line is the same in all.
      const part = value.split('\n')[1] ?? value;
      const seen = ran.flatMap(({ line, env }) => [line, ...Object.values(env)]).join('\n');
      expect(seen).not.toContain(part);
    }
    for (const { line } of made) expect(line).toContain('--type SecureString');
    const [deploy] = linesWith('alchemy deploy');
    expect(deploy?.env.SITE_DOWNLOADS_KEY).toContain('BEGIN PUBLIC KEY');
  });

  it('are neither made by a preview nor for a stage without the API', async () => {
    answers = asAccount();
    await stage().preview(release);
    expect(linesWith('alchemy plan')[0]?.env.SITE_DOWNLOADS_KEY).toContain('BEGIN PUBLIC KEY');
    await stage({ SITE_DOWNLOADS_KEY: 'left over' }, 'prod').deploy(release);
    expect(linesWith('alchemy deploy')[0]?.env.SITE_DOWNLOADS_KEY).toBeUndefined();
    expect(linesWith('put-parameter')).toEqual([]);
  });

  it('stop a deploy if AWS does not say whether they are there', async () => {
    answers = [['get-parameters', () => new Error('AccessDenied')], ...asAccount()];
    await expect(stage().deploy(release)).rejects.toThrow('AccessDenied');
    expect(linesWith('alchemy deploy')).toEqual([]);
  });

  it('go with the stage', async () => {
    await writeState({});
    answers = asAccount();
    await stage().destroy();
    const names = /--names (.*?) --output/.exec(linesWith('delete-parameters')[0]?.line ?? '')?.[1];
    expect(names?.split(' ')).toHaveLength(5);
    expect(names).toContain('/trackmelt/dev/watcher');
    expect(names).not.toContain('prod');
  });
});

describe('the bucket with the files', () => {
  const release = smallSite().release;
  const bucketOf = async (site: AwsSite) => {
    answers = asAccount();
    ran = [];
    await (await site.files())?.list();
    return /--bucket (\S+)/.exec(linesWith('list-objects-v2')[0]?.line ?? '')?.[1];
  };

  it('is the one of prod for both stages', async () => {
    const prod = stage({}, 'prod');
    expect(await bucketOf(prod)).toBe(`trackmelt-files-${ACCOUNT}-us-west-2`);
    expect(await bucketOf(stage())).toBe(`trackmelt-files-${ACCOUNT}-us-west-2`);
    const elsewhere = stage({ SITE_PROD_ACCOUNT_ID: '444455556666' });
    expect(await bucketOf(elsewhere)).toBe('trackmelt-files-444455556666-us-west-2');
    const [asked] = linesWith('head-bucket');
    expect(asked?.line).toContain('--expected-bucket-owner 444455556666');
    expect([prod.ownsFiles, stage().ownsFiles]).toEqual([true, false]);
  });

  it('is only missing when S3 says so', async () => {
    answers = [['head-bucket', () => new Error('(404) Not Found')]];
    expect(await stage().files()).toBeNull();
    answers = [['head-bucket', () => new Error('(403) Forbidden')]];
    await expect(stage().files()).rejects.toThrow('403');
  });

  it('gets files that are not there yet, and none is replaced', async () => {
    const folder = foldersOf(release)[0] ?? '';
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, folder, 'index.html'), '');
    await new Bucket('files', {}, dir).send(folder);
    expect(linesWith('s3 cp').map(({ line }) => line.includes('--no-overwrite'))).toEqual([true]);
  });
});

describe('the status', () => {
  it('says what is missing before a deploy is complete', async () => {
    await writeState({});
    const missing = 'no address, distributionId, functions yet';
    await expect(stage().report()).rejects.toThrow(missing);
    await expect(stage().inspect(smallSite().release)).rejects.toThrow(missing);
    await rm(join(dir, 'state'), { recursive: true });
    await expect(stage().report()).rejects.toThrow('not been deployed yet');
  });
});
