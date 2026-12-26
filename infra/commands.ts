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
import { type Stage, stageSchema } from './stage.ts';

/**
 * What a stage notes in the bucket. The folders with the files are for both stages, and each says
 * here which of them it needs. Only its own notes are ever changed.
 */
export const notesOf = (stage: Stage) => ({
  all: `stages/${stage}/*`,
  history: `stages/${stage}/history.json`,
  /** The release that was shown last, whether or not it passed the check. */
  live: `stages/${stage}/live.json`,
  /** All that were sent, in full or in part, since the last one that passed. One may be shown. */
  tried: `stages/${stage}/tried.json`,
  release: (id: string) => `stages/${stage}/releases/${id}.json`,
});

/** The bucket with the files of both stages. */
export interface Files {
  /** Null if there is no such file. */
  read(key: string): Promise<string | null>;
  write(key: string, text: string): Promise<void>;
  /** Sends a folder of what was built. What is there already stays as it is. */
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
  /** Whether the bucket with the files belongs to this stage. The other one only adds to it. */
  readonly ownsFiles: boolean;
  /** Stops if the domain leads somewhere else. */
  checkDomain(): Promise<void>;
  preview(release: Release): Promise<void>;
  /** The bucket for the files, and null before it is made. */
  files(): Promise<Files | null>;
  /** Whether Alchemy knows of this stage, here. Without that it would make everything anew. */
  hasState(): Promise<boolean>;
  /** Without a release, only makes the bucket for the files. Returns what there is left to do. */
  deploy(release: Release | null): Promise<string[]>;
  /** Waits until the release shows up, and returns everything that is wrong with it. */
  inspect(release: Release): Promise<{ url: string; problems: string[] }>;
  report(): Promise<string>;
  /** Deletes everything except the files, and the state in the end. */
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

async function readRelease(files: Files, stage: Stage, id: string): Promise<Release> {
  const text = await files.read(notesOf(stage).release(id));
  if (!text) throw new Error(`The bucket has no release ${id} of ${stage}`);
  const { data } = releaseSchema.safeParse(JSON.parse(text));
  if (data) return data;
  throw new Error(`This code is too old for release ${id} of ${stage}. Deploy from newer code`);
}

const readIds = async (files: Files, key: string) =>
  historySchema.parse(JSON.parse((await files.read(key)) ?? '[]'));

const readHistory = (files: Files, stage: Stage) => readIds(files, notesOf(stage).history);

/** Null before the first, and after the stage was deleted. */
async function readLive(files: Files, stage: Stage): Promise<Release | null> {
  const text = await files.read(notesOf(stage).live);
  const id = releaseSchema.shape.id.nullable().parse(JSON.parse(text ?? 'null'));
  return id ? readRelease(files, stage, id) : null;
}

/** Before anything is sent, so that the other stage doesn't take it for a leftover. */
async function noteTried(files: Files, stage: Stage, release: Release) {
  const notes = notesOf(stage);
  await files.write(notes.release(release.id), JSON.stringify(release));
  const tried = new Set([...(await readIds(files, notes.tried)), release.id]);
  await files.write(notes.tried, JSON.stringify([...tried]));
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

/**
 * What the other stage may show: the last release that passed, or one that was tried after that.
 * If any of it can't be read, nothing may be deleted.
 */
async function neededByOther(files: Files, stage: Stage): Promise<Release[]> {
  const releases: Release[] = [];
  for (const other of stageSchema.options.filter((name) => name !== stage)) {
    const passed = (await readHistory(files, other)).slice(-1);
    for (const id of [...passed, ...(await readIds(files, notesOf(other).tried))]) {
      releases.push(await readRelease(files, other, id));
    }
  }
  return releases;
}

/**
 * Loops and samples that were taken out must not stay, not even for going back. They only stay as
 * long as the other stage shows them.
 */
async function removeOutdated(site: Site, files: Files, release: Release, log: Options['log']) {
  const own = outdatedFolders(await files.list(), [release]);
  if (own.length === 0) return;
  if (!site.ownsFiles) {
    log(`${own.length} folders that ${site.stage} doesn't show stay until prod is deployed`);
    return;
  }
  const others = await neededByOther(files, site.stage);
  const outdated = new Set(outdatedFolders(own, others));
  for (const folder of own) {
    if (!outdated.has(folder)) {
      log(`Keeping ${folder}, which the other stage shows`);
      continue;
    }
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
  const notes = notesOf(site.stage);
  await noteTried(files, site.stage, release);
  await files.write(notes.live, JSON.stringify(release.id));
  for (const text of await site.deploy(release)) log(text);
  await inspect(site, release, log);
  await files.write(notes.history, JSON.stringify(withRelease(history, release.id)));
  await files.write(notes.tried, '[]');
  await removeOutdated(site, files, release, log);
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
  const losses = findLosses(release, files && (await readLive(files, site.stage)));
  await site.preview(release);
  confirm(losses, { log, allowFewer });
}

const countsOf = ({ id, loops, samples, presetCount }: Release) =>
  `Release ${id} with ${loops.length} loops, ${Object.keys(samples).length} samples` +
  (presetCount === undefined ? '' : `, ${presetCount} visuals`);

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
  confirm(findLosses(release, files && (await readLive(files, site.stage))), { log, allowFewer });
  if (files && (await readHistory(files, site.stage)).length > 0 && !(await site.hasState())) {
    throw new Error(`${site.stage} is up, but its state is not here. A deploy would make another`);
  }
  if (!files && !site.ownsFiles) throw new Error('Deploy prod first, which has the files');
  // The clean-up needs this in the end. Then it would be too late to stop.
  if (files && site.ownsFiles) await neededByOther(files, site.stage);
  // The files go first, so the site never shows up without them.
  if (!files) await site.deploy(null);
  files ??= await needFiles(site);
  await noteTried(files, site.stage, release);
  await upload(files, release, log);
  await show(site, files, release, await readHistory(files, site.stage), log);
}

async function check(site: Site, { log }: Options) {
  const release = await readLive(await needFiles(site), site.stage);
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
  const history = await readHistory(files, site.stage);
  const live = await readLive(files, site.stage);
  if (!live || history.length === 0) throw new Error('No release has passed the check yet');
  for (const [i, id] of [...history.entries()].reverse()) {
    const older = await readRelease(files, site.stage, id);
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
  if (site.isProtected || site.ownsFiles) throw new Error(`${site.stage} can't be deleted`);
  // First, since a destroy can only be repeated until it is done. From here on, nothing in the
  // bucket is kept for this stage.
  const files = await site.files();
  const notes = notesOf(site.stage);
  await files?.write(notes.live, 'null');
  for (const note of [notes.history, notes.tried]) await files?.write(note, '[]');
  await site.destroy();
}

export const commands = { preview, deploy, check, rollback, status, destroy };
