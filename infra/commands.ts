import {
  findLosses,
  foldersOf,
  historySchema,
  outdatedFolders,
  type Release,
  releaseSchema,
  withPageOf,
  withRelease,
} from './release.ts';
import type { Stage } from './stage.ts';

const HISTORY = 'releases/history.json';
/** The release that was shown last, whether or not it passed the check. */
const LIVE = 'releases/live.json';
const releaseKey = (id: string) => `releases/${id}.json`;

/** The bucket of the site. */
export interface Files {
  /** Null if there is no such file. */
  read(key: string): Promise<string | null>;
  write(key: string, text: string): Promise<void>;
  /** Sends a folder of what was built. */
  send(folder: string): Promise<void>;
  /** What was built for a folder. */
  names(folder: string): Promise<string[]>;
  list(): Promise<string[]>;
  removeFolder(folder: string): Promise<void>;
}

/** One stage at AWS. */
export interface Site {
  readonly stage: Stage;
  readonly isProtected: boolean;
  /** Stops if the domain leads somewhere else. */
  checkDomain(): Promise<void>;
  preview(release: Release): Promise<void>;
  /** The bucket for the files, and null before the first deploy. */
  files(): Promise<Files | null>;
  /** Without a release, only makes the bucket for the files. */
  deploy(release: Release | null): Promise<void>;
  /** Waits until the release shows up, and returns everything that is wrong with it. */
  inspect(release: Release): Promise<{ url: string; problems: string[] }>;
  report(): Promise<string>;
  /** Deletes everything, and the state in the end. */
  destroy(): Promise<void>;
}

export interface Options {
  build: () => Promise<Release>;
  log: (text: string) => void;
  /** Whether loops and samples that are live now may go, or a site may start without any. */
  allowFewer: boolean;
}

async function needFiles(site: Site): Promise<Files> {
  const files = await site.files();
  if (!files) throw new Error('This stage has not been deployed yet');
  return files;
}

async function readRelease(files: Files, id: string): Promise<Release> {
  const text = await files.read(releaseKey(id));
  if (!text) throw new Error(`The bucket has no release ${id}`);
  return releaseSchema.parse(JSON.parse(text));
}

const readHistory = async (files: Files) =>
  historySchema.parse(JSON.parse((await files.read(HISTORY)) ?? '[]'));

async function readLive(files: Files): Promise<Release | null> {
  const text = await files.read(LIVE);
  return text ? readRelease(files, releaseSchema.shape.id.parse(JSON.parse(text))) : null;
}

/** Sends each folder that isn't there in full. Names are enough, since their files never change. */
async function upload(files: Files, release: Release, log: Options['log']) {
  const sent = new Set(await files.list());
  for (const folder of foldersOf(release)) {
    const names = await files.names(folder);
    if (names.every((name) => sent.has(`${folder}/${name}`))) continue;
    log(`Sending ${folder}`);
    await files.send(folder);
  }
}

/** Loops and samples that were taken out must not stay, not even for going back. */
async function removeOutdated(files: Files, release: Release, log: Options['log']) {
  for (const folder of outdatedFolders(await files.list(), release)) {
    log(`Removing ${folder}`);
    await files.removeFolder(folder);
  }
}

/** Shows a release. What was there before it stays until this one has passed the check. */
async function show(
  site: Site,
  files: Files,
  release: Release,
  history: string[],
  log: Options['log'],
) {
  await files.write(releaseKey(release.id), JSON.stringify(release));
  await files.write(LIVE, JSON.stringify(release.id));
  await site.deploy(release);
  await inspect(site, release, log);
  await files.write(HISTORY, JSON.stringify(withRelease(history, release.id)));
  await removeOutdated(files, release, log);
}

async function inspect(site: Site, release: Release, log: Options['log']) {
  const { url, problems } = await site.inspect(release);
  if (problems.length > 0) throw new Error([url, ...problems].join('\n'));
  log(`${url} shows ${release.id}, and all checks passed`);
}

/** Shows what a deploy would change. Changes nothing. */
async function preview(site: Site, { build, log, allowFewer }: Options) {
  await site.checkDomain();
  const release = await build();
  log(`${countsOf(release)}: ${foldersOf(release).join(', ')}`);
  const files = await site.files();
  const losses = findLosses(release, files && (await readLive(files)));
  await site.preview(release);
  confirm(losses, { log, allowFewer });
}

const countsOf = ({ id, loops, samples }: Release) =>
  `Release ${id} with ${loops.length} loops, ${Object.keys(samples).length} samples`;

/** Stops if anything gets lost, unless that is meant. */
function confirm(losses: string[], { log, allowFewer }: Pick<Options, 'log' | 'allowFewer'>) {
  if (losses.length === 0) return;
  const text = losses.join('\n');
  if (!allowFewer) throw new Error(`${text}\nIs DATA_DIR right? If so, add --allow-fewer`);
  log(text);
}

async function deploy(site: Site, { build, log, allowFewer }: Options) {
  await site.checkDomain();
  const release = await build();
  log(countsOf(release));
  let files = await site.files();
  confirm(findLosses(release, files && (await readLive(files))), { log, allowFewer });
  // The files go first, so the site never shows up without them.
  if (!files) await site.deploy(null);
  files ??= await needFiles(site);
  await upload(files, release, log);
  await show(site, files, release, await readHistory(files), log);
}

async function check(site: Site, { log }: Options) {
  const release = await readLive(await needFiles(site));
  if (!release) throw new Error('There is no release yet');
  await inspect(site, release, log);
}

/**
 * Shows the last page that passed the check and isn't the one shown now. The loops and samples stay
 * those of now, since older ones may have been withdrawn.
 */
async function rollback(site: Site, { log }: Options) {
  await site.checkDomain();
  const files = await needFiles(site);
  const history = await readHistory(files);
  const live = await readLive(files);
  if (!live || history.length === 0) throw new Error('No release has passed the check yet');
  for (const [i, id] of [...history.entries()].reverse()) {
    const older = await readRelease(files, id);
    if (older.page !== live.page) {
      return show(site, files, withPageOf(older, live), history.slice(0, i), log);
    }
    if (i === history.length - 1 && id !== live.id) {
      throw new Error('Only loops and samples have changed. Those never go back, so deploy again');
    }
  }
  throw new Error('There is no page before this one');
}

async function status(site: Site, { log }: Options) {
  log(await site.report());
}

async function destroy(site: Site) {
  if (site.isProtected) throw new Error(`${site.stage} can't be deleted`);
  await site.destroy();
}

export const commands = { preview, deploy, check, rollback, status, destroy };
