import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { alchemyEnvironment, Bucket, must, run, withPipe } from './aws.ts';
import { findProblems, waitForRelease } from './check.ts';
import type { Site } from './commands.ts';
import { type AskAws, checkDomain } from './dns.ts';
import type { Release } from './release.ts';
import {
  ensureSecrets,
  previewPublicKey,
  SECRETS,
  type SecretStore,
  secretName,
  watcherStateName,
} from './secrets.ts';
import {
  APP,
  fileOriginsOf,
  filesBucketName,
  STAGES,
  type Stage,
  siteUrl,
  stateStoreName,
  tagsFor,
} from './stage.ts';
import { report } from './status.ts';

const STACK = 'infra/stack.ts';

const siteSchema = z.object({
  /** The one that CloudFront gave it. */
  address: z.string(),
  distributionId: z.string(),
  functions: z.array(z.string()),
});

const keySchema = z.object({
  KeyMetadata: z.object({ KeyId: z.string() }),
});
const parametersSchema = z.object({ Parameters: z.array(z.object({ Value: z.string() })) });
const taggingSchema = z.object({
  TagSet: z.array(z.object({ Key: z.string(), Value: z.string() })),
});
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
    this.#env = { ...env, ...own, SITE_DOWNLOADS_KEY: undefined };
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
      ...(await this.#downloadsKey(previewPublicKey)),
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
    const more = release ? await this.#downloadsKey(ensureSecrets) : {};
    await this.#alchemy(['deploy', STACK, '--stage', this.stage, '--yes'], release, more);
    if (!this.#localState) await this.#tagState();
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

  /** The public key for links to videos, if this stage has any. */
  async #downloadsKey(find: typeof ensureSecrets) {
    if (!STAGES[this.stage].hasApi) return {};
    return { SITE_DOWNLOADS_KEY: await find(this.#secrets, this.stage) };
  }

  /** Alchemy doesn't know of these. */
  async #forgetSecrets() {
    const names = SECRETS.map((secret) => secretName(this.stage, secret));
    const all = [...names, watcherStateName(this.stage)];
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
