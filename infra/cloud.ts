import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { alchemyEnvironment, Bucket, must, run, withPipe } from './aws.ts';
import { findProblems, waitForRelease } from './check.ts';
import { findApiProblems } from './check-api.ts';
import type { Site } from './commands.ts';
import { type AskAws, checkDomain } from './dns.ts';
import { packageService } from './package.ts';
import type { Release } from './release.ts';
import {
  ensureSecrets,
  passedName,
  previewPublicKey,
  SECRETS,
  type SecretStore,
  secretName,
  watcherStateName,
} from './secrets.ts';
import type { Service } from './service.ts';
import {
  APP,
  fileOriginsOf,
  filesBucketName,
  functionNames,
  LOGINS,
  STAGES,
  type Stage,
  siteUrl,
  stateStoreName,
  tagsFor,
} from './stage.ts';
import { report } from './status.ts';
import { ROLES, type Role } from './watcher/decide.ts';

const STACK = 'infra/stack.ts';
const ROOT = join(import.meta.dirname, '..');
/** What the two functions write, and what Lambda copies from. */
const logGroupsOf = (name: string) => ['', '.local'].map((end) => `/aws/lambda/web/${name}${end}`);
const KEEP_LOGS_DAYS = '30';

const siteSchema = z.object({
  /** The one that CloudFront gave it. */
  address: z.string(),
  distributionId: z.string(),
  functions: z.array(z.string()),
});

/** What a deploy has made for the service. */
const apiSchema = z.object({
  address: z.string(),
  api: z.object({
    database: z.string().regex(/^[\w.-]+\.on\.aws$/),
    roles: z.record(z.enum(ROLES), z.string()),
    urls: z.record(z.enum(ROLES), z.url()),
  }),
});
type Api = z.output<typeof apiSchema>['api'];
/** How visitors get to a function, as AWS has it now. */
const endpointSchema = z.object({
  revisionWeights: z.array(z.object({ revisionId: z.string(), weight: z.number() })),
  throttleConfig: z.object({ rateLimit: z.number().optional() }).optional(),
});
type Endpoint = z.output<typeof endpointSchema>;
type Endpoints = Partial<Record<Role, Endpoint>>;
/** The version of each function, by the name that AWS gave it. */
const passedSchema = z.object({ public: z.string(), back: z.string() });
type Passed = z.output<typeof passedSchema>;
/** Where Lambda took the code of a version from. */
const revisionSchema = z.object({
  buildConfig: z.object({
    codeConfig: z.object({ s3Object: z.object({ bucket: z.string(), key: z.string() }) }),
  }),
});
const offIn = (endpoints: Endpoints) =>
  ROLES.filter((role) => endpoints[role]?.throttleConfig?.rateLimit === 0);

const keySchema = z.object({
  KeyMetadata: z.object({ KeyId: z.string() }),
});
const parametersSchema = z.object({ Parameters: z.array(z.object({ Value: z.string() })) });
const taggingSchema = z.object({
  TagSet: z.array(z.object({ Key: z.string(), Value: z.string() })),
});
/** One after the other, whatever fails. Returns what did. */
async function tryAll(steps: Record<string, () => Promise<unknown>>): Promise<string[]> {
  const failed: string[] = [];
  for (const [name, step] of Object.entries(steps)) {
    await step().catch((error: Error) => failed.push(`${name} did not work: ${error.message}`));
  }
  return failed;
}
const ifMissing = (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

/** A stage at AWS, through Alchemy and the AWS CLI. */
export class AwsSite implements Site {
  readonly stage: Stage;
  readonly isProtected: boolean;
  readonly ownsFiles: boolean;
  readonly #env: NodeJS.ProcessEnv;
  readonly #out: string;
  /** Where the state of this stage is on this computer, if it is. */
  readonly #localState: string | null = null;

  /** `out` is the folder with what was built. */
  constructor(stage: Stage, env: NodeJS.ProcessEnv, out: string) {
    this.stage = stage;
    this.isProtected = STAGES[stage].isProtected;
    this.ownsFiles = STAGES[stage].ownsFiles;
    // Only `#alchemy` sets the others. Left over in a shell, they would make a second site, or
    // show another release.
    const own = { ALCHEMY_STAGE: stage, SITE_WITHOUT_STATE: undefined, SITE_RELEASE: undefined };
    this.#env = { ...env, ...own, SITE_SERVICE: undefined };
    this.#out = out;
    if (!STAGES[stage].hasLocalState) return;
    // Otherwise it would land in the folder of the code, and be lost with it.
    if (!env.SITE_STATE_DIR) throw new Error(`SITE_STATE_DIR has to be set for ${stage}`);
    this.#env.ALCHEMY_DIR = env.SITE_STATE_DIR;
    this.#localState = join(env.SITE_STATE_DIR, 'state', APP, stage);
  }

  async checkDomain() {
    const { domain } = STAGES[this.stage];
    if (domain) await checkDomain(this.#aws, this.stage, domain);
  }

  async preview(release: Release) {
    const more = {
      ...((await this.hasState()) ? {} : { SITE_WITHOUT_STATE: '1' }),
      ...(STAGES[this.stage].hasApi ? await this.#previewService() : {}),
    };
    await this.#alchemy(['plan', STACK, '--stage', this.stage, '--detailed'], release, more);
  }

  async files() {
    const { AWS_ACCOUNT_ID = '', AWS_REGION: region = '', SITE_PROD_ACCOUNT_ID } = this.#env;
    const account = this.ownsFiles ? AWS_ACCOUNT_ID : SITE_PROD_ACCOUNT_ID || AWS_ACCOUNT_ID;
    const name = filesBucketName({ account, region });
    return (await this.#hasBucket(name, account)) ? new Bucket(name, this.#env, this.#out) : null;
  }

  async deploy(release: Release | null) {
    const hasService = release && STAGES[this.stage].hasApi;
    const left = hasService ? await this.#deployService(release) : [];
    if (!hasService) await this.#deployStack(release);
    if (!this.#localState) await this.#tagState();
    return left;
  }

  async #deployStack(release: Release | null, more = {}) {
    await this.#alchemy(['deploy', STACK, '--stage', this.stage, '--yes'], release, more);
  }

  /**
   * The database comes before the code that needs it, so visitors have the old version until its tables are ready.
   * Whatever fails, nothing after it is done, and all of it can be repeated.
   */
  async #deployService(release: Release): Promise<string[]> {
    await this.#needAssetsBucket();
    const downloadsKey = await ensureSecrets(this.#secrets, this.stage);
    const commit = await this.#package();
    const service = { downloadsKey, commit, deploy: new Date().toISOString() };
    // The first time, there is neither a database nor a role to make a login for. Nobody is sent to it yet.
    if (!(await this.#api())) await this.#deployFunctions(release, { ...service, isOpen: false });
    const before = await this.#api();
    if (!before) throw new Error('The deploy has made no functions');
    await this.#updateDatabase(before.api);
    const { address } = before;
    const passed = await this.#passed();
    const open = async () => {
      // As late as possible, since the watcher may turn one off or on at any time. Before any version has passed, they
      // are off because of that, and have to be on to pass.
      const off = passed ? offIn(await this.#endpoints()) : [];
      await this.#deployFunctions(release, { ...service, address, off, isOpen: true });
    };
    let now: Endpoints = {};
    let problems: string[];
    try {
      // CloudFront refuses a change to the site if one of its origins changes at that moment, and Alchemy does both at
      // once. The second time, only the site is left to change.
      await open().catch(async (error: unknown) => {
        process.stderr.write(`Trying once more, since this failed: ${error}\n`);
        await open();
      });
      do {
        now = await this.#endpoints();
        problems = await this.#findApiProblems(commit, offIn(now));
        // The watcher may have turned one off in the meantime, and then that is all that was wrong.
      } while (problems.length > 0 && `${offIn(await this.#endpoints())}` !== `${offIn(now)}`);
    } catch (error) {
      // By then, the functions may have a new version that nobody has checked.
      problems = [String(error)];
    }
    if (problems.length === 0) return this.#savePassed(now, passed);
    const failed = passed ? await this.#putBack(before.api, passed) : await this.#turnOff();
    const done = passed
      ? 'The version before is back.'
      : 'No version has passed yet, so both functions are off until one does.';
    const what = failed.length === 0 ? [done] : ['Undoing it did not work in full:', ...failed];
    throw new Error(['The new service has problems:', ...problems, ...what].join('\n'));
  }

  /** Alchemy only misses it halfway, once it has made other things. */
  async #needAssetsBucket() {
    const { AWS_ACCOUNT_ID: account = '', AWS_REGION: region = '' } = this.#env;
    if (await this.#hasBucket(`alchemy-assets-${account}-${region}-an`, account)) return;
    throw new Error(
      "Alchemy's bucket for code is missing. See the first deploy in docs/HOSTING.md",
    );
  }

  async #deployFunctions(release: Release, service: Omit<Service, 'off'> & { off?: Role[] }) {
    await this.#deployStack(release, this.#serviceEnv({ off: [], ...service }));
    for (const group of Object.values(functionNames(this.stage)).flatMap(logGroupsOf)) {
      const keep = ['--log-group-name', group, '--retention-in-days', KEEP_LOGS_DAYS];
      await this.#aws(['logs', 'put-retention-policy', ...keep]);
    }
  }

  readonly #serviceEnv = (service: Service) => ({ SITE_SERVICE: JSON.stringify(service) });

  async #previewService() {
    const before = await this.#api();
    return this.#serviceEnv({
      downloadsKey: await previewPublicKey(this.#secrets, this.stage),
      commit: await this.#package(),
      deploy: new Date().toISOString(),
      off: offIn(await this.#endpoints()),
      isOpen: before !== null,
      ...(before && { address: before.address }),
    });
  }

  /** Puts the service where Alchemy takes it from, and says which commit it is. */
  async #package(): Promise<string> {
    const { DATA_DIR = join(ROOT, 'data') } = this.#env;
    await packageService(join(this.#out, '../api'), {
      ...{ root: ROOT, dataDir: DATA_DIR },
      run: (argv, cwd) => must(argv, { env: this.#env, quiet: true, cwd }),
    });
    const git = ['git', 'describe', '--always', '--abbrev=40', '--exclude=*', '--dirty'];
    return (await must(git, { env: this.#env, quiet: true, cwd: ROOT })).trim();
  }

  /** Both can sign in, and find the tables that they need. Only this ever changes tables or rights. */
  async #updateDatabase(api: Api) {
    const logins = ROLES.map((role) => `${LOGINS[role]}=${api.roles[role]}`);
    await must(['node', join(ROOT, 'infra/logins.ts'), ...logins], { env: await this.#admin(api) });
    await this.#prepareTables(api, ROOT);
  }

  async #admin({ database }: Api) {
    const env = await alchemyEnvironment(this.#env);
    return { ...env, DATABASE_URL: `postgres://admin@${database}/postgres` };
  }

  /** `pnpm tables` of the version in this folder. */
  async #prepareTables(api: Api, cwd: string) {
    const args = ['node', 'scripts/tables.ts', LOGINS.public, LOGINS.back];
    await must(args, { env: await this.#admin(api), cwd });
  }

  /** What the last deploy made for the service, or null if there was none. */
  async #api() {
    return apiSchema.safeParse(await this.#outputs()).data ?? null;
  }

  async #endpoints(): Promise<Endpoints> {
    const found: Endpoints = {};
    for (const role of ROLES) {
      const args = ['aws', 'lambda-web', 'get-web-function-endpoint', ...this.#endpointOf(role)];
      const { code, stdout, stderr } = await run([...args, '--output', 'json'], {
        ...{ env: this.#env, quiet: true },
      });
      if (code === 0) found[role] = endpointSchema.parse(JSON.parse(stdout));
      // Anything else could hide that it is turned off.
      else if (!stderr.includes('ResourceNotFoundException')) throw new Error(stderr);
    }
    return found;
  }

  #endpointOf(role: Role) {
    return ['--function-name', functionNames(this.stage)[role], '--endpoint-name', 'default'];
  }

  /**
   * Newer tables are no problem for the version before, since a change only adds something. But the new version may
   * have taken rights away that this one still needs. Returns what didn't work, and does the rest all the same.
   */
  #putBack(api: Api, passed: Passed): Promise<string[]> {
    const show = (role: Role) =>
      this.#updateEndpoint(role, [
        ...['--revision-weights', JSON.stringify([{ revisionId: passed[role], weight: 100 }])],
      ]);
    return tryAll({
      'Its rights to the tables': async () =>
        this.#prepareTables(api, await this.#fetchPackage(passed.back)),
      'The back before': () => show('back'),
      'The function for visitors before': () => show('public'),
    });
  }

  /** The watcher takes this for something that somebody did by hand, so only a deploy turns them on again. */
  #turnOff(): Promise<string[]> {
    const turnOff = (role: Role) =>
      this.#updateEndpoint(role, ['--throttle-config', 'rateLimit=0']);
    return tryAll({
      'Turning off the function for visitors': () => turnOff('public'),
      'Turning off the back': () => turnOff('back'),
    });
  }

  async #updateEndpoint(role: Role, change: string[]) {
    const update = ['lambda-web', 'update-web-function-endpoint'];
    await this.#aws([...update, ...this.#endpointOf(role), ...change]);
  }

  /** The versions that passed the checks last, or null before any did. */
  async #passed(): Promise<Passed | null> {
    const text = await this.#secrets.read(passedName(this.stage));
    return text === null ? null : passedSchema.parse(JSON.parse(text));
  }

  /**
   * One that is off can't be checked, so for that the version before stays the one to go back to. Returns what there is
   * left to do.
   */
  async #savePassed(now: Endpoints, before: Passed | null): Promise<string[]> {
    const off = offIn(now);
    const idOf = (role: Role) =>
      off.includes(role) ? before?.[role] : now[role]?.revisionWeights[0]?.revisionId;
    const { data: passed } = passedSchema.safeParse({ public: idOf('public'), back: idOf('back') });
    if (passed) {
      const put = ['ssm', 'put-parameter', '--name', passedName(this.stage), '--type', 'String'];
      await this.#aws([...put, '--overwrite', '--value', JSON.stringify(passed)]);
    }
    const what = passed
      ? 'Its new version is there, but nobody has checked it.'
      : 'So no version of the service has passed all checks yet, and there is none to go back to.';
    return off.map(
      (role) =>
        `${functionNames(this.stage)[role]} is turned off. ${what} Deploy again once it is on. ` +
        'If its limit for the day is used up, that is after midnight in UTC.',
    );
  }

  /** Gets the code of the back as it was, and says where it is now. */
  async #fetchPackage(revision: string): Promise<string> {
    const back = ['--function-name', functionNames(this.stage).back, '--revision-id', revision];
    const answer = await this.#aws(['lambda-web', 'get-web-function-revision', ...back]);
    const { bucket, key } = revisionSchema.parse(answer).buildConfig.codeConfig.s3Object;
    const dir = join(this.#out, '../api-before');
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const quiet = { env: this.#env, quiet: true };
    await must(['aws', 's3', 'cp', `s3://${bucket}/${key}`, `${dir}.zip`], quiet);
    await must(['unzip', '-q', '-o', `${dir}.zip`, '-d', dir], quiet);
    return dir;
  }

  async #findApiProblems(commit: string, off: Role[]): Promise<string[]> {
    const now = await this.#api();
    const token = await this.#secrets.read(secretName(this.stage, 'OPERATOR_TOKEN'));
    if (!now || !token) return ['The deploy is not complete'];
    const url = siteUrl(now.address, STAGES[this.stage].domain);
    return findApiProblems({ url, urls: now.api.urls, commit, token, off });
  }

  async inspect(release: Release) {
    const { domain } = STAGES[this.stage];
    const { address } = await this.#site();
    const { AWS_ACCOUNT_ID: account = '', AWS_REGION: region = '' } = this.#env;
    const fileOrigins = fileOriginsOf(this.stage, { account, region });
    const target = { url: siteUrl(address, domain), domain, release, fileOrigins };
    const isLive = await waitForRelease(target);
    const problems = isLive ? await findProblems(target) : [`It doesn't show ${release.id}`];
    return { url: target.url, problems };
  }

  async report() {
    return report(this.#aws, { stage: this.stage, ...(await this.#site()) });
  }

  async destroy() {
    if (!this.#localState) throw new Error(`The state of ${this.stage} is not on this computer`);
    if (!(await this.hasState())) throw new Error('This stage has not been deployed yet');
    await this.#alchemy(['destroy', STACK, '--stage', this.stage, '--yes']);
    if (STAGES[this.stage].hasApi) await this.#forgetSecrets();
    await rm(this.#localState, { recursive: true, force: true });
  }

  readonly #aws: AskAws = async (args) => {
    const argv = ['aws', ...args, '--output', 'json'];
    const text = await must(argv, { env: this.#env, quiet: true });
    return text.trim() ? JSON.parse(text) : null;
  };

  readonly #secrets: SecretStore = {
    read: async (name) => {
      // This one doesn't fail for a name that isn't there, so an error is always a real one.
      const args = ['ssm', 'get-parameters', '--with-decryption', '--names', name];
      return parametersSchema.parse(await this.#aws(args)).Parameters[0]?.Value ?? null;
    },
    create: async (name, value) => {
      const args = ['aws', 'ssm', 'put-parameter', '--name', name, '--type', 'SecureString'];
      // Others on this computer can see what a program is started with, but not what is sent to it.
      const given = [...args, '--value', 'file:///dev/stdin', '--output', 'json'];
      await must(withPipe(given), { env: this.#env, quiet: true, input: value });
    },
  };

  /** Alchemy doesn't know of these. */
  async #forgetSecrets() {
    const names = SECRETS.map((secret) => secretName(this.stage, secret));
    const all = [...names, watcherStateName(this.stage), passedName(this.stage)];
    await this.#aws(['ssm', 'delete-parameters', '--names', ...all]);
  }

  async #alchemy(args: string[], release: Release | null = null, more = {}): Promise<void> {
    const file = join(this.#out, '../release.json');
    if (release) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(release));
    }
    const env = await alchemyEnvironment(this.#env);
    const own = { ...(release ? { SITE_RELEASE: file } : {}), ...more };
    await must(['pnpm', 'exec', 'alchemy', ...args], { env: { ...env, ...own } });
  }

  /** The bucket that Alchemy keeps its state in. */
  #stateBucket(): string {
    const { AWS_ACCOUNT_ID, AWS_REGION } = this.#env;
    return `alchemy-state-${stateStoreName(this.stage)}-${AWS_ACCOUNT_ID}-${AWS_REGION}-an`;
  }

  /** The key that the state is encrypted with. */
  async #stateKey() {
    const alias = `alias/alchemy-state-${stateStoreName(this.stage)}`;
    const answer = await this.#aws(['kms', 'describe-key', '--key-id', alias]);
    return keySchema.parse(answer).KeyMetadata;
  }

  /** On what Alchemy has made for itself, since it puts no tags of ours there. */
  async #tagState() {
    const tags = Object.entries(tagsFor(this.stage, 'state'));
    const bucket = ['--bucket', this.#stateBucket()];
    const set = await this.#aws(['s3api', 'get-bucket-tagging', ...bucket]).catch(() => null);
    const others = (set ? taggingSchema.parse(set).TagSet : []).filter(
      ({ Key }) => !tags.some(([key]) => key === Key),
    );
    const TagSet = [...others, ...tags.map(([Key, Value]) => ({ Key, Value }))];
    await this.#aws([
      's3api',
      'put-bucket-tagging',
      ...bucket,
      '--tagging',
      JSON.stringify({ TagSet }),
    ]);
    await this.#aws([
      ...['kms', 'tag-resource', '--key-id', (await this.#stateKey()).KeyId, '--tags'],
      ...tags.map(([key, value]) => `TagKey=${key},TagValue=${value}`),
    ]);
  }

  /** Whether there is state yet. The first deploy makes it. */
  async hasState(): Promise<boolean> {
    if (this.#localState) return (await stat(this.#localState).catch(ifMissing)) !== null;
    return this.#hasBucket(this.#stateBucket(), this.#env.AWS_ACCOUNT_ID ?? '');
  }

  /** Names can be guessed and taken, so one of somebody else is an error. */
  async #hasBucket(name: string, account: string): Promise<boolean> {
    const owner = ['--expected-bucket-owner', account];
    const args = ['aws', 's3api', 'head-bucket', '--bucket', name, ...owner];
    const { code, stderr } = await run(args, { env: this.#env, quiet: true });
    if (code !== 0 && !stderr.includes('404')) throw new Error(stderr);
    return code === 0;
  }

  /** What a complete deploy has made. */
  async #site() {
    const outputs = await this.#outputs();
    if (!outputs) throw new Error('This stage has not been deployed yet');
    const { data, error } = siteSchema.safeParse(outputs);
    if (data) return data;
    const missing = error.issues.map(({ path }) => path.join('.')).join(', ');
    throw new Error(
      `The deploy isn't complete, with no ${missing} yet. Deploy ${this.stage} again`,
    );
  }

  async #readOutputs(name: string): Promise<string | null> {
    if (this.#localState) return readFile(join(this.#localState, name), 'utf8').catch(ifMissing);
    const state = new Bucket(this.#stateBucket(), this.#env, this.#out);
    return state.read(`${APP}/${this.stage}/${name}`);
  }

  /** What the last deploy made, or null before the first. */
  async #outputs(): Promise<unknown> {
    if (!(await this.hasState())) return null;
    const text = await this.#readOutputs('__stack_output__.json');
    return text ? JSON.parse(text) : null;
  }
}
