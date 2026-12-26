import { glob, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { dataDirOf } from '../src/config.ts';
import type { PresetCatalog } from '../src/presets/catalog.ts';
import { loadCatalog } from '../src/presets/pack.ts';
import { CODECS, listName } from '../src/render/streams.ts';
import { apiTexts } from './api-texts.ts';
import { requestFunction } from './edge.ts';
import { type PageFiles, withHashedNames, withoutApi } from './page.ts';
import {
  createRelease,
  type FileSet,
  foldersOf,
  hashFile,
  hashSet,
  type Release,
} from './release.ts';

const ROOT = join(import.meta.dirname, '..');
const PUBLIC = join(ROOT, 'public');
/** From packages, for the page. Only what a script of ours refers to is taken along. */
const VENDOR: Record<string, string> = { 'vendor/hls.js': 'hls.js/dist/hls.light.min.mjs' };

export const loopsSchema = z.array(z.object({ id: z.string(), name: z.string() }));
const sampleSchema = z.looseObject({
  id: z.string().regex(/^[\w-]+$/),
  /** Its name changes with the video. */
  video: z.string().regex(/^[\w-]+$/),
  presets: z.array(z.looseObject({ id: z.string() })),
});
type Sample = z.infer<typeof sampleSchema>;
export const samplesSchema = z.looseObject({ samples: z.array(sampleSchema) });

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));

async function readPublic(): Promise<PageFiles> {
  const files: PageFiles = new Map();
  for await (const name of glob('**/*.*', { cwd: PUBLIC })) {
    if (!name.startsWith('backdrop/')) files.set(name, await readFile(join(PUBLIC, name)));
  }
  const scripts = [...files].filter(([name]) => name.endsWith('.js'));
  const code = scripts.map(([, content]) => content.toString('utf8')).join('\n');
  for (const [name, file] of Object.entries(VENDOR)) {
    if (!code.includes(`'/${name}'`)) continue;
    files.set(name, await readFile(fileURLToPath(import.meta.resolve(file))));
  }
  return files;
}

/** Loops of our own if there are any, and otherwise the few in the repository. */
async function readBackdrop(dataDir: string, catalog: PresetCatalog) {
  const read = async (dir: string) => {
    const index = join(dir, 'index.json');
    if (!(await exists(index))) return [];
    return loopsSchema.parse(await json(index)).filter(({ id }) => catalog.get(id));
  };
  const own = join(dataDir, 'backdrop');
  const ours = await read(own);
  const dir = ours.length > 0 ? own : join(PUBLIC, 'backdrop');
  const loops = ours.length > 0 ? ours : await read(dir);
  const files: FileSet = new Map(
    loops.flatMap(({ id }) =>
      ['jpg', 'mp4', 'milk'].map((type) => [`${id}.${type}`, join(dir, `${id}.${type}`)] as const),
    ),
  );
  return { loops, files };
}

/** The playlists that a player starts from. It picks one of them by what it can decode. */
export const listsOf = (video: string): string[] =>
  CODECS.map((codec) => `${listName(video, codec)}.m3u8`);

/** The names that a playlist refers to: other playlists, or videos. */
export function playlistFiles(playlist: string): string[] {
  const lines = playlist.split(/\r?\n/);
  const names = lines.flatMap((line) =>
    line.startsWith('#') ? (/[:,]URI="([^"]+)"/.exec(line)?.[1] ?? []) : line.trim() || [],
  );
  return [...new Set(names)];
}

/** Everything a sample needs, starting from what the page asks for. */
export async function filesOfSample(dir: string, sample: Sample): Promise<FileSet> {
  const files: FileSet = new Map();
  const add = async (name: string): Promise<void> => {
    if (files.has(name)) return;
    if (!isSampleFile(name, sample)) throw new Error(`${name} can't belong to ${sample.id}`);
    const path = join(dir, name);
    if (!(await exists(path))) throw new Error(`The sample ${sample.id} needs ${name}`);
    files.set(name, path);
    if (!name.endsWith('.m3u8')) return;
    for (const other of playlistFiles(await readFile(path, 'utf8'))) await add(other);
  };
  for (const name of [`${sample.id}.jpg`, `${sample.id}.mp3`, ...listsOf(sample.video)]) {
    await add(name);
  }
  return files;
}

/** The function at CloudFront finds files by these names too. */
const isSampleFile = (name: string, { id, video }: Pick<Sample, 'id' | 'video'>) =>
  [`${id}.jpg`, `${id}.mp3`].includes(name) ||
  (name.startsWith(video) && /^[\w-]*\.(?:m3u8|mp4)$/.test(name.slice(video.length)));

async function readSamples(dataDir: string, catalog: PresetCatalog) {
  const dir = join(dataDir, 'samples');
  const path = join(dir, 'index.json');
  const songs = new Map<string, FileSet>();
  const sources: FileSet = new Map();
  if (!(await exists(path))) return { index: { samples: [] }, songs, sources };
  const index = samplesSchema.parse(await json(path));
  for (const sample of index.samples) {
    songs.set(sample.id, await filesOfSample(dir, sample));
    for (const { id } of sample.presets) {
      const preset = catalog.get(id);
      if (preset) sources.set(`${id}/source.milk`, join(dataDir, 'presets', 'pack', preset.path));
    }
  }
  return { index, songs, sources };
}

/** Links the files of a set into the folder it has in the bucket. */
async function link(folder: string, files: FileSet) {
  // Also without files, for example before there are any samples.
  await mkdir(folder, { recursive: true });
  const made = new Set<string>();
  for (const [name, path] of files) {
    const target = join(folder, name);
    if (!made.has(dirname(target))) await mkdir(dirname(target), { recursive: true });
    made.add(dirname(target));
    await symlink(resolve(path), target);
  }
}

/**
 * The folders these come from also hold loops and samples that nobody may see, for example because
 * they flash. So what goes out is compared with the lists once more, from the files themselves.
 */
export async function checkListed(out: string, { lists, backdrop, samples }: Release) {
  const loops = loopsSchema.parse(await json(join(out, 'lists', lists, 'backdrop/index.json')));
  const list = samplesSchema.parse(await json(join(out, 'lists', lists, 'samples/index.json')));
  const ids = new Set(loops.map(({ id }) => id));
  for (const name of await readdir(join(out, 'backdrop', backdrop))) {
    if (!ids.has(name.replace(/\.\w+$/, '')))
      throw new Error(`${name} is not in the list of loops`);
  }
  for (const song of await readdir(join(out, 'samples')).catch(() => [])) {
    const sample = list.samples.find(({ id }) => id === song);
    if (!sample) throw new Error(`${song} is not in the list of samples`);
    for (const name of await readdir(join(out, 'samples', song, samples[song]?.version ?? ''))) {
      if (!isSampleFile(name, sample)) throw new Error(`${name} is not a part of ${song}`);
    }
  }
}

/** The picture and the source of every visual that can be chosen. */
async function readPresets(dataDir: string, catalog: PresetCatalog): Promise<FileSet> {
  const dir = join(dataDir, 'presets');
  const pictures = new Set(await readdir(join(dir, 'thumbnails')));
  const files: FileSet = new Map();
  const missing: string[] = [];
  for (const { id, path } of catalog.filter()) {
    if (!pictures.has(`${id}.jpg`)) missing.push(id);
    files.set(`${id}/thumbnail.jpg`, join(dir, 'thumbnails', `${id}.jpg`));
    files.set(`${id}/source.milk`, join(dir, 'pack', path));
  }
  if (missing.length > 0) {
    throw new Error(`${missing.length} visuals have no picture, such as ${missing[0]}`);
  }
  return files;
}

/**
 * Puts everything a release consists of into a folder, laid out like the bucket. With an API behind the
 * page, that includes what the page and agents need for it.
 */
export async function build(
  out: string,
  env: NodeJS.ProcessEnv,
  { hasApi = false } = {},
): Promise<Release> {
  const dataDir = dataDirOf(env);
  const catalog = await loadCatalog(
    join(dataDir, 'presets', 'index.json'),
    ['removed', 'screened-out'].map((name) => join(ROOT, 'presets', `${name}.json`)),
  );
  const backdrop = await readBackdrop(dataDir, catalog);
  const samples = await readSamples(dataDir, catalog);

  const page = await readPublic();
  if (hasApi) {
    for (const [name, text] of await apiTexts()) page.set(name, text);
  } else {
    const html = page.get('index.html')?.toString('utf8') ?? '';
    page.set('index.html', Buffer.from(withoutApi(html)));
  }
  const presets = hasApi ? await readPresets(dataDir, catalog) : samples.sources;

  await rm(out, { recursive: true, force: true });
  const written: FileSet = new Map();
  for (const [name, content] of withHashedNames(page)) {
    const path = join(out, 'new-page', name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    written.set(name, path);
  }
  const lists: FileSet = new Map();
  for (const [name, list] of [
    ['backdrop', backdrop.loops],
    ['samples', samples.index],
  ] as const) {
    const path = join(out, 'new-lists', `${name}.json`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(list));
    lists.set(`${name}/index.json`, path);
  }
  const songs: Release['samples'] = {};
  const streams = new Set<string>();
  for (const { id, video } of samples.index.samples) {
    const files = samples.songs.get(id) ?? new Map();
    songs[id] = { version: await hashSet(files), video };
    for (const name of files.keys()) {
      if (/\.(?:m3u8|mp4)$/.test(name)) streams.add(name.slice(video.length));
    }
  }
  const release = createRelease({
    index: await hashFile(join(out, 'new-page', 'index.html')),
    files: [...written.keys()].map((name) => `/${name}`).sort(),
    page: await hashSet(written),
    lists: await hashSet(lists),
    backdrop: await hashSet(backdrop.files),
    loops: backdrop.loops.map(({ id }) => id),
    presets: await hashSet(presets),
    sources: [...samples.sources.keys()].map((name) => dirname(name)),
    ...(hasApi ? { hasAllPresets: true as const, presetCount: catalog.size } : {}),
    samples: songs,
    streams: [...streams].sort(),
  });
  const sets = [written, lists, backdrop.files, presets, ...samples.songs.values()];
  for (const [i, folder] of foldersOf(release).entries()) {
    await link(join(out, folder), sets[i] ?? new Map());
  }
  await checkListed(out, release);
  // Says so now if there is too much of anything for the function.
  requestFunction(release);
  await mkdir(join(out, 'releases'), { recursive: true });
  await writeFile(join(out, 'releases', `${release.id}.json`), JSON.stringify(release));
  return release;
}
