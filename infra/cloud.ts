import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { Bucket, must, run } from './aws.ts';
import { findProblems, waitForRelease } from './check.ts';
import type { Site } from './commands.ts';
import { type AskAws, checkDomain } from './dns.ts';
import type { Release } from './release.ts';
import { STAGES, type Stage, siteUrl, stateStoreName, tagsFor } from './stage.ts';
import { report } from './status.ts';

const STACK = 'infra/stack.ts';

const filesSchema = z.object({ bucket: z.string() });
const siteSchema = filesSchema.extend({
  /** The one that CloudFront gave it. */
  address: z.string(),
  distributionId: z.string(),
  functions: z.array(z.string()),
});

const versionsSchema = z.object({
  Versions: z.array(z.object({ Key: z.string(), VersionId: z.string() })).nullish(),
  DeleteMarkers: z.array(z.object({ Key: z.string(), VersionId: z.string() })).nullish(),
});
const taggingSchema = z.object({
  TagSet: z.array(z.object({ Key: z.string(), Value: z.string() })),
});
/** S3 takes 1000 at once, but they also have to fit into an argument. */
const MAX_DELETED = 500;

/** A stage at AWS, through Alchemy and the AWS CLI. */
export class AwsSite implements Site {
  readonly stage: Stage;
  readonly isProtected: boolean;
  readonly #env: NodeJS.ProcessEnv;
  readonly #out: string;

  /** `out` is the folder with what was built. */
  constructor(stage: Stage, env: NodeJS.ProcessEnv, out: string) {
    this.stage = stage;
    this.isProtected = STAGES[stage].isProtected;
    this.#env = { ...env, ALCHEMY_STAGE: stage };
    this.#out = out;
  }

  async checkDomain() {
    const { domain } = STAGES[this.stage];
    if (domain) await checkDomain(this.#aws, this.stage, domain);
  }

  async preview(release: Release) {
    const more = (await this.#hasState()) ? {} : { SITE_WITHOUT_STATE: '1' };
    await this.#alchemy(['plan', STACK, '--stage', this.stage, '--detailed'], release, more);
  }

  async files() {
    const outputs = await this.#outputs();
    if (!outputs) return null;
    return new Bucket(filesSchema.parse(outputs).bucket, this.#env, this.#out);
  }

  async deploy(release: Release | null) {
    await this.#alchemy(['deploy', STACK, '--stage', this.stage, '--yes'], release);
    await this.#tagState();
  }

  async inspect(release: Release) {
    const { domain } = STAGES[this.stage];
    const { address } = siteSchema.parse(await this.#outputs());
    const target = { url: siteUrl(address, domain), domain, release };
    const isLive = await waitForRelease(target);
    const problems = isLive ? await findProblems(target) : [`It doesn't show ${release.id}`];
    return { url: target.url, problems };
  }

  async report() {
    const outputs = siteSchema.parse(await this.#outputs());
    return report(this.#aws, { stage: this.stage, ...outputs });
  }

  async destroy() {
    if (!(await this.#hasState())) throw new Error('This stage has not been deployed yet');
    await this.#alchemy(['destroy', STACK, '--stage', this.stage, '--yes']);
    const bucket = ['--bucket', this.#stateBucket()];
    // It keeps old versions, and can only be deleted without any.
    const listed = await this.#aws(['s3api', 'list-object-versions', ...bucket]);
    const { Versions, DeleteMarkers } = versionsSchema.parse(listed ?? {});
    const all = [...(Versions ?? []), ...(DeleteMarkers ?? [])];
    for (let i = 0; i < all.length; i += MAX_DELETED) {
      const Objects = all
        .slice(i, i + MAX_DELETED)
        .map(({ Key, VersionId }) => ({ Key, VersionId }));
      const objects = JSON.stringify({ Objects, Quiet: true });
      await this.#aws(['s3api', 'delete-objects', ...bucket, '--delete', objects]);
    }
    await this.#aws(['s3api', 'delete-bucket', ...bucket]);
    const key = ['--key-id', await this.#stateKey()];
    // The shortest there is. The key costs nothing from now on.
    await this.#aws(['kms', 'schedule-key-deletion', ...key, '--pending-window-in-days', '7']);
  }

  readonly #aws: AskAws = async (args) => {
    const argv = ['aws', ...args, '--output', 'json'];
    const text = await must(argv, { env: this.#env, quiet: true });
    return text.trim() ? JSON.parse(text) : null;
  };

  async #alchemy(args: string[], release: Release | null = null, more = {}): Promise<void> {
    const file = join(this.#out, '../release.json');
    if (release) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(release));
    }
    const env = { ...this.#env, ...(release ? { SITE_RELEASE: file } : {}), ...more };
    await must(['pnpm', 'exec', 'alchemy', ...args], { env });
  }

  /** The bucket that Alchemy keeps its state in. */
  #stateBucket(): string {
    const { AWS_ACCOUNT_ID, AWS_REGION } = this.#env;
    return `alchemy-state-${stateStoreName(this.stage)}-${AWS_ACCOUNT_ID}-${AWS_REGION}-an`;
  }

  /** The id of the key that the state is encrypted with. */
  async #stateKey(): Promise<string> {
    const alias = `alias/alchemy-state-${stateStoreName(this.stage)}`;
    const answer = await this.#aws(['kms', 'describe-key', '--key-id', alias]);
    return z.object({ KeyMetadata: z.object({ KeyId: z.string() }) }).parse(answer).KeyMetadata
      .KeyId;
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
      ...['kms', 'tag-resource', '--key-id', await this.#stateKey(), '--tags'],
      ...tags.map(([key, value]) => `TagKey=${key},TagValue=${value}`),
    ]);
  }

  /** Whether there is state yet. The first deploy makes it. */
  async #hasState(): Promise<boolean> {
    const args = ['aws', 's3api', 'head-bucket', '--bucket', this.#stateBucket()];
    const { code, stderr } = await run(args, { env: this.#env, quiet: true });
    if (code !== 0 && !stderr.includes('404')) throw new Error(stderr);
    return code === 0;
  }

  /** What the last deploy made, or null before the first. */
  async #outputs(): Promise<unknown> {
    if (!(await this.#hasState())) return null;
    const state = new Bucket(this.#stateBucket(), this.#env, this.#out);
    const text = await state.read(`trackmelt/${this.stage}/__stack_output__.json`);
    return text ? JSON.parse(text) : null;
  }
}
