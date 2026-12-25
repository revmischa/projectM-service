import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

const HASH_LENGTH = 12;
const hash = z.string().regex(/^[0-9a-f]{12}$/);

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
  presets: hash,
  /** By song. */
  samples: z.record(z.string().regex(/^[\w-]+$/), hash),
});
export type Release = z.infer<typeof releaseSchema>;

/** Files that belong together, by their name within the set. Values are paths on this computer. */
export type FileSet = Map<string, string>;

export async function hashFile(path: string): Promise<string> {
  const sum = createHash('sha256');
  await pipeline(createReadStream(path), sum);
  return sum.digest('hex');
}

export async function hashSet(files: FileSet): Promise<string> {
  const sum = createHash('sha256');
  for (const [name, path] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    sum.update(`${name}\0${await hashFile(path)}\n`);
  }
  return sum.digest('hex').slice(0, HASH_LENGTH);
}

export function createRelease(parts: Omit<Release, 'id'>): Release {
  const id = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, HASH_LENGTH);
  return releaseSchema.parse({ id, ...parts });
}

/** Where the files of a release are in the bucket. */
export function foldersOf({ page, lists, backdrop, presets, samples }: Release): string[] {
  return [
    `page/${page}`,
    `lists/${lists}`,
    `backdrop/${backdrop}`,
    `presets/${presets}`,
    ...Object.entries(samples).map(([song, version]) => `samples/${song}/${version}`),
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

/** Folders of loops and samples that no release shows any more. The pages stay, to go back to. */
export function outdatedFolders(sent: string[], release: Release): string[] {
  const current = new Set(foldersOf(release));
  return sent.filter((folder) => !folder.startsWith('page/') && !current.has(folder));
}
