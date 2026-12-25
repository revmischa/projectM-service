import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { awsEnvironment, Bucket, must, run } from './aws.ts';
import { build } from './build.ts';
import { findProblems, waitForRelease } from './check.ts';
import { contentType } from './headers.ts';
import {
  foldersOf,
  historySchema,
  outdatedFolders,
  type Release,
  releaseSchema,
  withPageOf,
  withRelease,
} from './release.ts';
import { STAGES, type Stage, stageSchema, stateStoreName } from './stage.ts';

const OUT = join(import.meta.dirname, '../dist/site');
const STACK = 'infra/stack.ts';
const HISTORY = 'releases/history.json';
/** The release that was shown last, whether or not it passed the check. */
const LIVE = 'releases/live.json';
const outputsSchema = z.object({ bucket: z.string(), url: z.url(), distribution: z.string() });
type Outputs = z.infer<typeof outputsSchema>;

type Env = Record<string, string>;

const releaseKey = (id: string) => `releases/${id}.json`;

class Site {
  readonly #stage: Stage;
  readonly #env: NodeJS.ProcessEnv;

  constructor(stage: Stage, env: NodeJS.ProcessEnv) {
    this.#stage = stage;
    this.#env = { ...env, ALCHEMY_STAGE: stage };
  }

  async alchemy(
    args: string[],
    { release, more = {} }: { release?: Release; more?: Env } = {},
  ): Promise<string> {
    const file = join(OUT, '../release.json');
    if (release) await writeFile(file, JSON.stringify(release));
    const env = { ...this.#env, ...(release ? { SITE_RELEASE: file } : {}), ...more };
    return must(['pnpm', 'exec', 'alchemy', ...args], { env });
  }

  /** The bucket that Alchemy keeps its state in. */
  #stateBucket(): string {
    const { AWS_ACCOUNT_ID, AWS_REGION } = this.#env;
    return `alchemy-state-${stateStoreName(this.#stage)}-${AWS_ACCOUNT_ID}-${AWS_REGION}-an`;
  }

  /** Whether that is there yet. The first deploy makes it. */
  async hasState(): Promise<boolean> {
    const args = ['aws', 's3api', 'head-bucket', '--bucket', this.#stateBucket()];
    const { code, stderr } = await run(args, { env: this.#env, quiet: true });
    if (code !== 0 && !stderr.includes('404')) throw new Error(stderr);
    return code === 0;
  }

  /** What the last deploy made, or null before the first. */
  async outputs(): Promise<Outputs | null> {
    if (!(await this.hasState())) return null;
    const state = new Bucket(this.#stateBucket(), this.#env);
    const text = await state.read(`trackmelt/${this.#stage}/__stack_output__.json`);
    return text ? outputsSchema.parse(JSON.parse(text)) : null;
  }

  bucket = ({ bucket }: Outputs) => new Bucket(bucket, this.#env);

  async deploy(release: Release) {
    await this.alchemy(['deploy', STACK, '--stage', this.#stage, '--yes'], { release });
  }

  async check(outputs: Outputs, release: Release) {
    const target = { url: outputs.url, domain: STAGES[this.#stage].domain, release };
    if (!(await waitForRelease(target))) throw new Error(`${release.id} doesn't show up`);
    const problems = await findProblems(target);
    if (problems.length > 0) throw new Error(problems.join('\n'));
    console.log(`${outputs.url} shows ${release.id}, and all checks passed`);
  }
}

async function readRelease(bucket: Bucket, id: string): Promise<Release> {
  const text = await bucket.read(releaseKey(id));
  if (!text) throw new Error(`The bucket has no release ${id}`);
  return releaseSchema.parse(JSON.parse(text));
}

const readHistory = async (bucket: Bucket) =>
  historySchema.parse(JSON.parse((await bucket.read(HISTORY)) ?? '[]'));

/** Sends what isn't there yet. A folder counts as sent once its mark is there, which goes last. */
async function upload(bucket: Bucket, release: Release) {
  for (const folder of foldersOf(release)) {
    if (await bucket.read(`sent/${folder}`)) continue;
    console.log(`Sending ${folder}`);
    const names = await readdir(join(OUT, folder), { recursive: true });
    const endings = new Set(names.flatMap((name) => /\.(\w+)$/.exec(name)?.[1] ?? []));
    for (const ending of endings) {
      await bucket.send(join(OUT, folder), folder, ending, contentType(`.${ending}`));
    }
    await bucket.write(`sent/${folder}`, JSON.stringify({ files: names.length }));
  }
  await bucket.write(releaseKey(release.id), JSON.stringify(release));
}

/** Loops and samples that were taken out must not stay, not even for going back. */
async function removeOutdated(bucket: Bucket, release: Release) {
  const sent = (await bucket.list('sent/')).map((key) => key.replace('sent/', ''));
  for (const folder of outdatedFolders(sent, release)) {
    console.log(`Removing ${folder}`);
    // The mark first, or a stop in between would leave one for files that are gone.
    await bucket.removeFile(`sent/${folder}`);
    await bucket.removeFolder(folder);
  }
}

/** Shows a release. What was there before it stays until this one has passed the check. */
async function show(site: Site, outputs: Outputs, release: Release, history: string[]) {
  const bucket = site.bucket(outputs);
  await bucket.write(releaseKey(release.id), JSON.stringify(release));
  await bucket.write(LIVE, JSON.stringify(release.id));
  await site.deploy(release);
  await site.check(outputs, release);
  await bucket.write(HISTORY, JSON.stringify(withRelease(history, release.id)));
  await removeOutdated(bucket, release);
}

async function needOutputs(site: Site): Promise<Outputs> {
  const outputs = await site.outputs();
  if (!outputs) throw new Error('This stage has not been deployed yet');
  return outputs;
}

const commands = {
  /** Shows what a deploy would change. Changes nothing. */
  async preview(site: Site, stage: Stage) {
    const release = await build(OUT, process.env);
    console.log(`Release ${release.id}: ${foldersOf(release).join(', ')}`);
    const more: Env = (await site.hasState()) ? {} : { SITE_WITHOUT_STATE: '1' };
    await site.alchemy(['plan', STACK, '--stage', stage, '--detailed'], { release, more });
  },

  async deploy(site: Site, stage: Stage) {
    const release = await build(OUT, process.env);
    await site.alchemy(['state', 'bootstrap', '--config', STACK]);
    // The first time, there is no bucket to send the files to yet.
    if (!(await site.outputs())) {
      await site.alchemy(['deploy', STACK, '--stage', stage, '--yes']);
    }
    const outputs = await needOutputs(site);
    const bucket = site.bucket(outputs);
    await upload(bucket, release);
    await show(site, outputs, release, await readHistory(bucket));
  },

  async check(site: Site) {
    const outputs = await needOutputs(site);
    const bucket = site.bucket(outputs);
    const id = (await readHistory(bucket)).at(-1);
    if (!id) throw new Error('There is no release yet');
    await site.check(outputs, await readRelease(bucket, id));
  },

  /**
   * If the live release failed the check, shows the last one that passed. Otherwise shows the page
   * before this one, with the loops and samples of today.
   */
  async rollback(site: Site) {
    const outputs = await needOutputs(site);
    const bucket = site.bucket(outputs);
    const history = await readHistory(bucket);
    const live = JSON.parse((await bucket.read(LIVE)) ?? 'null');
    const last = history.at(-1);
    if (!last) throw new Error('No release has passed the check yet');
    const current = await readRelease(bucket, last);
    if (live !== last) return show(site, outputs, current, history);
    const before = history.at(-2);
    if (!before) throw new Error('There is no release before this one');
    const release = withPageOf(await readRelease(bucket, before), current);
    await show(site, outputs, release, history.slice(0, -2));
  },
};

async function main([name = '', stageName]: string[]) {
  if (name === 'build') {
    const release = await build(OUT, process.env);
    console.log(await readFile(join(OUT, releaseKey(release.id)), 'utf8'));
    return;
  }
  const command = Object.entries(commands).find(([known]) => known === name)?.[1];
  const stage = stageSchema.safeParse(stageName).data;
  if (!command || !stage) {
    throw new Error(`pnpm site build, or pnpm site ${Object.keys(commands).join('|')} dev|prod`);
  }
  await command(new Site(stage, await awsEnvironment()), stage);
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
