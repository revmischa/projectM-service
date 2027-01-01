import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { awsEnvironment, Bucket } from '../../../infra/aws.ts';
import { findApiProblems } from '../../../infra/check-api.ts';
import { AwsSite } from '../../../infra/cloud.ts';
import { foldersOf } from '../../../infra/release.ts';
import type { Service } from '../../../infra/service.ts';
import type { Stage } from '../../../infra/stage.ts';
import { smallSite } from './cloudfront.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('../../../infra/package.ts', () => ({ packageService: vi.fn() }));
vi.mock('../../../infra/check-api.ts', () => ({ findApiProblems: vi.fn(async () => []) }));

type Env = Record<string, string | undefined>;
/** What a program says, or an error for one that fails. */
type Answer = string | Error;

const ACCOUNT = '111122223333';
let dir = '';
let ran: { line: string; env: Env; input: string | null; cwd?: string }[] = [];
/** By what the command contains. The first that fits counts, and all others say nothing. */
let answers: [part: string, answer: (env: Env, line: string) => Answer][] = [];
const linesWith = (part: string) => ran.filter(({ line }) => line.includes(part));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'site-'));
  ran = [];
  answers = [];
  vi.mocked(spawn).mockImplementation(((
    command: string,
    args: string[],
    { env, cwd }: { env: Env; cwd?: string },
  ) => {
    const line = [command, ...args].join(' ');
    const call = { line, env, input: null as string | null, ...(cwd && { cwd }) };
    ran.push(call);
    const answer = answers.find(([part]) => line.includes(part))?.[1](env, line) ?? '';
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
  vi.mocked(findApiProblems).mockReset().mockResolvedValue([]);
  await rm(dir, { recursive: true });
});

const key = JSON.stringify({ KeyMetadata: { KeyId: 'key-1' } });
const credentials = (id: string) =>
  JSON.stringify({ AccessKeyId: id, SecretAccessKey: 'secret', SessionToken: `token-${id}` });
const asAccount = (): typeof answers => [
  ['get-caller-identity', () => ACCOUNT],
  ['export-credentials', () => credentials('ID')],
  ['describe-key', () => key],
  // Only what was saved before.
  [
    'get-parameters',
    (_, line) => {
      const name = /--names (\S+)/.exec(line)?.[1] ?? '';
      const saved = linesWith(`put-parameter --name ${name} `)[0]?.input;
      return JSON.stringify({ Parameters: saved ? [{ Value: saved }] : [] });
    },
  ],
  [
    'get-web-function-endpoint',
    () =>
      JSON.stringify({
        revisionWeights: [{ revisionId: 'new', weight: 100 }],
        throttleConfig: { rateLimit: 100 },
      }),
  ],
  ['git describe', () => 'abc\n'],
  // A deploy of `dev` makes the service, and says what it made.
  ['alchemy deploy', (env) => (env.SITE_SERVICE ? saveOutputs(SERVICE) : '')],
];
const roleArn = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${name}`;
/** What Alchemy leaves of a deploy with the service. */
const SERVICE = {
  ...{ address: 'x.cloudfront.net', distributionId: 'D1', functions: [] },
  api: {
    database: 'abc.dsql.us-west-2.on.aws',
    roles: { public: roleArn('visitors'), back: roleArn('back') },
    urls: { public: 'https://public.example', back: 'https://back.example' },
  },
};
const saveOutputs = (outputs: object) => {
  mkdirSync(join(dir, 'state/trackmelt/dev'), { recursive: true });
  writeFileSync(join(dir, 'state/trackmelt/dev/__stack_output__.json'), JSON.stringify(outputs));
  return '';
};
/** What Alchemy was told about the service, each time. */
const serviceIn = (part: string): Service[] =>
  linesWith(part).map(({ env }) => JSON.parse(env.SITE_SERVICE ?? 'null'));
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
    for (let i = 0; i < 2; i++) await site.deploy(null);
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
  const file = join(dir, 'release.json');
  expect(inherited.map((env) => env.SITE_WITHOUT_STATE)).toEqual(Array(3).fill(undefined));
  expect(inherited.map((env) => env.SITE_RELEASE)).toEqual([undefined, file, file]);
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
    const made = linesWith('put-parameter').filter(({ line }) => line.includes('/secrets/'));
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
    expect(serviceIn('alchemy deploy')[0]?.downloadsKey).toContain('BEGIN PUBLIC KEY');
  });

  it('are neither made by a preview nor while there are only files', async () => {
    answers = asAccount();
    await stage().preview(release);
    expect(serviceIn('alchemy plan')[0]?.downloadsKey).toContain('BEGIN PUBLIC KEY');
    await stage({ SITE_SERVICE: 'left over' }, 'prod').deploy(null);
    expect(linesWith('alchemy deploy')[0]?.env.SITE_SERVICE).toBeUndefined();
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
    expect(names?.split(' ')).toHaveLength(6);
    expect(names).toContain('/trackmelt/dev/watcher');
    expect(names).not.toContain('prod');
  });
});

describe('a deploy with the service', () => {
  const release = smallSite().release;
  const STEPS: [step: string, part: string][] = [
    ['secrets', 'put-parameter --name /trackmelt/dev/secrets/LINK_SECRET'],
    ['logins', 'infra/logins.ts'],
    ['tables', 'scripts/tables.ts'],
    ['deploy', 'alchemy deploy'],
    ['back again', 'update-web-function-endpoint'],
  ];
  const steps = () =>
    ran.flatMap(({ line }) =>
      STEPS.filter(([, part]) => line.includes(part)).map(([step]) => step),
    );
  const endpoint = (rateLimit: number, revisionId = 'new') =>
    JSON.stringify({
      revisionWeights: [{ revisionId, weight: 100 }],
      throttleConfig: { rateLimit },
    });
  const PASSED = '/trackmelt/dev/passed';
  /** As after a deploy that passed its checks. */
  const passed: (typeof answers)[number] = [
    `get-parameters --with-decryption --names ${PASSED}`,
    () => JSON.stringify({ Parameters: [{ Value: '{"public":"public-1","back":"back-1"}' }] }),
  ];
  const savedAsPassed = () =>
    linesWith(`put-parameter --name ${PASSED}`).map(({ line }) =>
      JSON.parse(/--value (\{.*?\})/.exec(line)?.[1] ?? 'null'),
    );

  it('sends nobody to it the first time before the database is ready', async () => {
    answers = asAccount();
    await stage().deploy(release);
    expect(steps()).toEqual(['secrets', 'deploy', 'logins', 'tables', 'deploy']);
    expect(serviceIn('alchemy deploy')).toMatchObject([
      { isOpen: false, commit: 'abc' },
      { isOpen: true, commit: 'abc', address: 'x.cloudfront.net' },
    ]);
  });

  it('makes nothing if there is no bucket for the code', async () => {
    answers = [['head-bucket', () => new Error('(404) Not Found')], ...asAccount()];
    await expect(stage().deploy(release)).rejects.toThrow('bucket for code is missing');
    expect(steps()).toEqual([]);
  });

  it('updates the tables before the code after that', async () => {
    saveOutputs(SERVICE);
    answers = asAccount();
    await stage().deploy(release);
    expect(steps()).toEqual(['secrets', 'logins', 'tables', 'deploy']);
    const [logins, tables] = [linesWith('infra/logins.ts'), linesWith('scripts/tables.ts')].flat();
    expect(logins?.line).toContain(`visitors=${roleArn('visitors')} back=${roleArn('back')}`);
    expect(tables?.line).toMatch(/tables\.ts visitors back$/);
  });

  it('signs in as admin only for the logins and the tables', async () => {
    answers = asAccount();
    await stage().deploy(release);
    const asAdmin = ran.filter(({ env }) => env.DATABASE_URL !== undefined);
    expect(asAdmin.map(({ env }) => env.DATABASE_URL)).toEqual(
      Array(2).fill('postgres://admin@abc.dsql.us-west-2.on.aws/postgres'),
    );
    expect(asAdmin.map(({ line }) => /logins|tables/.exec(line)?.[0])).toEqual([
      'logins',
      'tables',
    ]);
  });

  it.each([
    ['infra/logins.ts', ['secrets', 'logins']],
    ['scripts/tables.ts', ['secrets', 'logins', 'tables']],
  ])('leaves the old version alone if %s fails, and can be repeated', async (part, done) => {
    saveOutputs(SERVICE);
    answers = [[part, () => new Error('no luck')], ...asAccount()];
    await expect(stage().deploy(release)).rejects.toThrow('no luck');
    expect(steps()).toEqual(done);
    ran = [];
    answers = asAccount();
    await stage().deploy(release);
    expect(steps()).toEqual(['secrets', 'logins', 'tables', 'deploy']);
  });

  it('goes on where the first one stopped', async () => {
    answers = [['scripts/tables.ts', () => new Error('no luck')], ...asAccount()];
    await expect(stage().deploy(release)).rejects.toThrow('no luck');
    expect(serviceIn('alchemy deploy').map(({ isOpen }) => isOpen)).toEqual([false]);
    ran = [];
    answers = asAccount();
    await stage().deploy(release);
    expect(serviceIn('alchemy deploy').map(({ isOpen }) => isOpen)).toEqual([true]);
  });

  it('leaves a function off that was turned off, and keeps the version that it can go back to', async () => {
    saveOutputs(SERVICE);
    answers = [
      ['get-web-function-endpoint --function-name trackmelt-dev-public', () => endpoint(0)],
      ['get-web-function-endpoint', () => endpoint(100)],
      ...[passed, ...asAccount()],
    ];
    const left = await stage().deploy(release);
    expect(left).toEqual([
      expect.stringMatching(
        /^trackmelt-dev-public is turned off.*nobody has checked it. Deploy again/,
      ),
    ]);
    expect(serviceIn('alchemy deploy')[0]?.off).toEqual(['public']);
    expect(vi.mocked(findApiProblems).mock.lastCall?.[0].off).toEqual(['public']);
    // Nobody could check the new one for visitors.
    expect(savedAsPassed()).toEqual([{ public: 'public-1', back: 'new' }]);
  });

  it('says what to do if one is turned off before any version has passed', async () => {
    let isOff = false;
    answers = [
      // The watcher does that while the first checks run.
      [
        'get-web-function-endpoint --function-name trackmelt-dev-public',
        () => endpoint(isOff ? 0 : 100),
      ],
      ...asAccount(),
    ];
    vi.mocked(findApiProblems).mockImplementationOnce(async () => {
      isOff = true;
      return ['/v1/offer answers 503, not 200'];
    });
    const left = await stage().deploy(release);
    expect(left).toEqual([
      expect.stringMatching(
        /^trackmelt-dev-public is turned off. So no version.*after midnight in UTC/,
      ),
    ]);
    expect(vi.mocked(findApiProblems).mock.calls.map(([{ off }]) => off)).toEqual([[], ['public']]);
    expect(savedAsPassed()).toEqual([]);
    expect(steps()).not.toContain('back again');
    // Later, with both on, all is well.
    isOff = false;
    expect(await stage().deploy(release)).toEqual([]);
    expect(savedAsPassed()).toEqual([{ public: 'new', back: 'new' }]);
  });

  it('stops if AWS does not say whether one is off', async () => {
    saveOutputs(SERVICE);
    answers = [
      ['get-web-function-endpoint', () => new Error('AccessDenied')],
      ...[passed, ...asAccount()],
    ];
    await expect(stage().deploy(release)).rejects.toThrow('AccessDenied');
    expect(linesWith('alchemy deploy')).toEqual([]);
  });

  it('tries again if CloudFront refuses two changes at once', async () => {
    saveOutputs(SERVICE);
    let count = 0;
    const refuse = () => (++count === 1 ? new Error('PreconditionFailed') : '');
    answers = [['alchemy deploy', refuse], passed, ...asAccount()];
    await stage().deploy(release);
    const [first, second, ...others] = serviceIn('alchemy deploy');
    // The same deploy, so the functions are left alone the second time.
    expect(second?.deploy).toBe(first?.deploy);
    expect(others).toEqual([]);
    expect(savedAsPassed()).toEqual([{ public: 'new', back: 'new' }]);
  });

  it('tries again in the first one too, before anybody is sent to the service', async () => {
    let count = 0;
    const refuseFirst = () =>
      ++count === 1 ? new Error('PreconditionFailed') : saveOutputs(SERVICE);
    answers = [['alchemy deploy', refuseFirst], ...asAccount()];
    await stage().deploy(release);
    const deploys = serviceIn('alchemy deploy');
    expect(deploys.map(({ isOpen }) => isOpen)).toEqual([false, false, true]);
  });

  it('is another one each time, or the same commit could not come back', async () => {
    answers = asAccount();
    await stage().deploy(release);
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] });
    await stage().deploy(release);
    vi.useRealTimers();
    const deploys = serviceIn('alchemy deploy');
    expect(new Set(deploys.map(({ commit }) => commit)).size).toBe(1);
    expect(deploys.at(-1)?.deploy).not.toBe(deploys.at(-2)?.deploy);
  });

  describe('that has problems', () => {
    const s3Object = { bucket: 'code', key: 'lambda/before.zip' };
    const before: typeof answers = [
      passed,
      [
        'get-web-function-revision --function-name trackmelt-dev-back --revision-id back-1',
        () => JSON.stringify({ buildConfig: { codeConfig: { s3Object } } }),
      ],
    ];
    const updates = () => linesWith('update-web-function-endpoint').map(({ line }) => line);
    beforeEach(() => {
      saveOutputs(SERVICE);
      vi.mocked(findApiProblems).mockResolvedValueOnce(['/v1/offer answers 502, not 200']);
    });

    it('goes back to the version that passed last, with its rights', async () => {
      answers = [...before, ...asAccount()];
      const failing = stage().deploy(release);
      await expect(failing).rejects.toThrow(
        '/v1/offer answers 502, not 200\nThe version before is back.',
      );
      expect(steps()).toEqual([
        ...['secrets', 'logins', 'tables', 'deploy'],
        ...['tables', 'back again', 'back again'],
      ]);
      // The new version may have taken rights away, so the old one gives itself what it needs, and with its own code.
      expect(linesWith('s3 cp')[0]?.line).toContain('s3://code/lambda/before.zip');
      const folders = linesWith('scripts/tables.ts').map(({ cwd }) => cwd?.split('/').at(-1));
      expect(folders).toEqual([process.cwd().split('/').at(-1), 'api-before']);
      const [back, visitors] = updates();
      expect(back).toContain('trackmelt-dev-back');
      expect(back).toContain('--revision-weights [{"revisionId":"back-1","weight":100}]');
      expect(visitors).toContain('trackmelt-dev-public');
      expect(visitors).toContain('--revision-weights [{"revisionId":"public-1","weight":100}]');
      // It must not turn one on that is off.
      expect(updates().join()).not.toContain('throttle');
      expect(savedAsPassed()).toEqual([]);
    });

    it('goes back as well if Alchemy fails, since it may have changed the functions by then', async () => {
      answers = [['alchemy deploy', () => new Error('no luck')], ...before, ...asAccount()];
      const failing = stage().deploy(release);
      await expect(failing).rejects.toThrow(/no luck\nThe version before is back\./);
      expect(linesWith('alchemy deploy')).toHaveLength(2);
      expect(updates()).toHaveLength(2);
      expect(savedAsPassed()).toEqual([]);
    });

    it('goes back as far as it can if a part of that fails', async () => {
      answers = [['s3 cp', () => new Error('gone')], ...before, ...asAccount()];
      const failing = stage().deploy(release);
      await expect(failing).rejects.toThrow('Undoing it did not work in full:\nIts rights');
      expect(updates()).toHaveLength(2);
    });

    it('turns both off if none has ever passed, until one does', async () => {
      answers = asAccount();
      await expect(stage().deploy(release)).rejects.toThrow(
        'both functions are off until one does',
      );
      expect(updates()).toHaveLength(2);
      for (const line of updates()) expect(line).toContain('--throttle-config rateLimit=0');
      expect(savedAsPassed()).toEqual([]);
      ran = [];
      // Turned off, but not by hand.
      answers = [['get-web-function-endpoint', () => endpoint(0)], ...asAccount()];
      vi.mocked(findApiProblems).mockResolvedValueOnce(['still wrong']);
      await expect(stage().deploy(release)).rejects.toThrow(
        'both functions are off until one does',
      );
      expect(serviceIn('alchemy deploy')[0]?.off).toEqual([]);
      expect(updates()).toHaveLength(2);
      ran = [];
      answers = asAccount();
      await stage().deploy(release);
      expect(updates()).toEqual([]);
      expect(savedAsPassed()).toEqual([{ public: 'new', back: 'new' }]);
    });
  });

  it('keeps logs for 30 days', async () => {
    saveOutputs(SERVICE);
    answers = asAccount();
    await stage().deploy(release);
    const groups = linesWith('put-retention-policy').map(({ line }) => line);
    expect(groups).toHaveLength(4);
    for (const line of groups) expect(line).toContain('--retention-in-days 30');
    expect(groups[0]).toContain('/aws/lambda/web/trackmelt-dev-');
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
