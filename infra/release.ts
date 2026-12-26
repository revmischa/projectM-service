import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

const HASH_LENGTH = 12;
const hash = z.string().regex(/^[0-9a-f]{12}$/);
const fileName = /^[\w-]+$/;

/**
 * Which version of everything the site shows. The files of a version never change, so going back
 * is showing an older release again.
 */
export const releaseSchema = z.strictObject({
  /** Names the release, and changes with anything in it. */
  id: hash,
  /** SHA-256 of index.html, to see from outside which release is live. */
  index: z.string().regex(/^[0-9a-f]{64}$/),
  /** The page itself, by address, so that everything else can be refused without asking S3. */
  files: z.array(z.string()),
  page: hash,
  /** Which loops and samples there are. They go with those, not with the page. */
  lists: hash,
  backdrop: hash,
  /** The ids of the loops, which are those of their presets. */
  loops: z.array(hash),
  presets: hash,
  /** The ids of the presets that the samples show, whose source can be looked at. */
  sources: z.array(hash),
  /** Whether it has the picture and the source of every preset, for a page where one can choose them. */
  hasAllPresets: z.literal(true).optional(),
  /** How many that are, to notice if a folder has only some of them. */
  presetCount: z.number().int().optional(),
  /** By song. `video` is what the names of its streams start with. */
  samples: z.record(
    z.string().regex(fileName),
    z.strictObject({ version: hash, video: z.string().regex(fileName) }),
  ),
  /** What comes after that in the names of the streams, such as "-1080.mp4". */
  streams: z.array(z.string()),
});
export type Release = z.infer<typeof releaseSchema>;

/** Files that belong together, by their name within the set. Values are paths on this computer. */
export type FileSet = Map<string, string>;

export const sha256 = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

export async function hashFile(path: string): Promise<string> {
  const sum = createHash('sha256');
  await pipeline(createReadStream(path), sum);
  return sum.digest('hex');
}

function hashOfHashes(hashes: [name: string, hash: string][]): string {
  const sum = createHash('sha256');
  for (const [name, hash] of hashes.sort(([a], [b]) => (a < b ? -1 : 1))) {
    sum.update(`${name}\0${hash}\n`);
  }
  return sum.digest('hex').slice(0, HASH_LENGTH);
}

export async function hashSet(files: FileSet): Promise<string> {
  const hashes: [string, string][] = [];
  for (const [name, path] of files) hashes.push([name, await hashFile(path)]);
  return hashOfHashes(hashes);
}

/** The same for texts, to compare what a site serves with its release. */
export const hashTexts = (texts: Record<string, string>) =>
  hashOfHashes(Object.entries(texts).map(([name, text]) => [name, sha256(text)]));

export function createRelease(parts: Omit<Release, 'id'>): Release {
  // In one order, so that the same parts always make the same release.
  const text = JSON.stringify(Object.entries(parts).sort(([a], [b]) => (a < b ? -1 : 1)));
  return releaseSchema.parse({ id: sha256(text).slice(0, HASH_LENGTH), ...parts });
}

/** What the folders of all releases are in. */
export const FOLDERS = ['page', 'lists', 'backdrop', 'presets', 'samples'] as const;

/** Where the files of a release are in the bucket. */
export function foldersOf({ page, lists, backdrop, presets, samples }: Release): string[] {
  return [
    `page/${page}`,
    `lists/${lists}`,
    `backdrop/${backdrop}`,
    `presets/${presets}`,
    ...Object.entries(samples).map(([song, { version }]) => `samples/${song}/${version}`),
  ];
}

/** Releases that passed the check, the last of them live. */
export const historySchema = z.array(hash);

export const withRelease = (history: string[], id: string) =>
  history.at(-1) === id ? history : [...history, id];

/** The page of one release with the loops and samples of another. */
export function withPageOf({ index, files, page }: Release, media: Release): Release {
  const { id: _, ...rest } = media;
  return createRelease({ ...rest, index, files, page });
}

/**
 * Folders of loops and samples that none of these releases shows, given all files in the bucket.
 * The pages stay, to go back to.
 */
export function outdatedFolders(keys: string[], releases: Release[]): string[] {
  const current = new Set(releases.flatMap(foldersOf));
  const folders = keys.flatMap(
    (key) => /^((?:lists|backdrop|presets|samples\/[\w-]+)\/[0-9a-f]{12})/.exec(key)?.[1] ?? [],
  );
  return [...new Set(folders)].filter((folder) => !current.has(folder));
}

/**
 * What speaks against replacing one release with another: loops, samples or visuals that would go, or no loops or
 * samples at all in the first. A folder without the files, or with others, looks just like that.
 */
export function findLosses(next: Release, live: Release | null): string[] {
  const idsOf = ({ loops, samples }: Release) => ({ loops, samples: Object.keys(samples) });
  const [now, before] = [idsOf(next), live && idsOf(live)];
  const fewer = (live?.presetCount ?? 0) - (next.presetCount ?? 0);
  const visuals = fewer > 0 ? [`${fewer} of ${live?.presetCount} visuals would go`] : [];
  const others = (['loops', 'samples'] as const).flatMap((what) => {
    if (!before) return now[what].length === 0 ? `This release has no ${what}` : [];
    const gone = before[what].filter((id) => !now[what].includes(id));
    return gone.length > 0 ? `These ${what} would go: ${gone.join(', ')}` : [];
  });
  return [...others, ...visuals];
}
