// Puts songs and finished videos on the website, for people without a song at hand.
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { loadCatalog } from '../src/presets/pack.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';
import {
  CODECS,
  listName,
  mainPlaylist,
  STREAMS,
  streamArgs,
  streamName,
} from '../src/render/streams.ts';

const [listFile, outDir = 'data/samples'] = process.argv.slice(2);
if (!listFile) {
  console.error('Usage: pnpm samples <list.json> [folder, default data/samples]');
  process.exit(2);
}

const FILE_ENDINGS = [
  ...['.mp3', '.jpg'],
  ...CODECS.map((codec) => `${listName('', codec)}.m3u8`),
  ...CODECS.flatMap((codec) => STREAMS.map((stream) => streamName('', codec, stream))).flatMap(
    (name) => [`${name}.m3u8`, `${name}.mp4`],
  ),
  // From before there were several qualities.
  ...['.webm', '.mp4'],
];

const listSchema = z.strictObject({
  by: z.strictObject({ name: z.string(), url: z.url({ protocol: /^https$/ }).optional() }),
  samples: z.array(
    z.strictObject({
      id: z.string().regex(/^[\w-]+$/),
      title: z.string(),
      /** Relative to the list. The video can be of any size, for example 4K. */
      audio: z.string(),
      video: z.string(),
      /** The moment to show before it plays. */
      posterSeconds: z.number().min(0).default(10),
      presetSeconds: z.number().positive(),
      /** Ids, in the order shown. */
      presets: z.array(z.string()).min(1),
    }),
  ),
});
const { by, samples } = listSchema.parse(JSON.parse(await readFile(listFile, 'utf8')));
const out = resolve(outDir);

/** The old samples get deleted in the end, so nothing else may be in their folder. */
async function checkReplaceable() {
  const files = await readdir(out).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (files.length === 0) return;
  const oldSample = z.object({ id: z.string(), video: z.string().optional() });
  const oldSchema = z.object({ by: z.object({}), samples: z.array(oldSample) });
  const index = await readFile(join(out, 'index.json'), 'utf8').catch(() => 'null');
  const old = oldSchema.safeParse(JSON.parse(index)).data?.samples;
  const ours = new Set([
    'index.json',
    ...(old ?? []).flatMap(({ id, video = id }) =>
      FILE_ENDINGS.flatMap((ending) => [id + ending, video + ending]),
    ),
  ]);
  const other = old ? files.find((file) => !ours.has(file)) : files[0];
  if (other) throw new Error(`${out} has other files in it, such as ${other}. Pick another folder`);
}
await checkReplaceable();

const catalog = await loadCatalog('data/presets/index.json', [
  'presets/removed.json',
  'presets/screened-out.json',
]);
const gpu = process.env.RENDERER_GPU === 'true';
const sandbox = new DockerSandbox({ image: 'projectm-renderer', cpus: 8, gpu });
const from = dirname(resolve(listFile));
await mkdir(dirname(out), { recursive: true });
const work = await mkdtemp(`${out}.`);
// Nothing is left of it if this fails halfway.
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

async function ffmpeg(...args: string[]) {
  const { exitCode, stderr } = await sandbox.run({
    argv: ['ffmpeg', '-v', 'error', '-y', ...args],
    mounts: [
      { host: from, container: '/from', writable: false },
      { host: work, container: '/to', writable: true },
    ],
    // 4K takes a while without a GPU: hours for a long song.
    timeoutMs: 6 * 60 * 60_000,
    gpu,
  });
  if (exitCode !== 0) throw new Error(stderr);
}

// Browsers keep playlists for a while, and an old one would point to the wrong places in a new video.
const version = Date.now().toString(36);
const list = [];
for (const { id, title, audio, video, posterSeconds, presetSeconds, presets } of samples) {
  await ffmpeg('-i', `/from/${audio}`, '-vn', '-b:a', '256k', `/to/${id}.mp3`);
  const name = `${id}-${version}`;
  const outputs = CODECS.flatMap((codec) =>
    STREAMS.map((stream) => streamArgs({ folder: '/to', id: name, codec, stream, gpu })),
  );
  // Reading 4K takes longer than a GPU needs for all of them. Not tried without one, where all at once may
  // need too much memory.
  for (const args of gpu ? [outputs.flat()] : outputs)
    await ffmpeg('-i', `/from/${video}`, ...args);
  for (const codec of CODECS) {
    const playlists: string[] = [];
    for (const stream of STREAMS) {
      const file = join(work, `${streamName(name, codec, stream)}.m3u8`);
      playlists.push(await readFile(file, 'utf8'));
    }
    const list = join(work, `${listName(name, codec)}.m3u8`);
    await writeFile(list, mainPlaylist(name, codec, playlists));
  }
  const still = ['-ss', String(posterSeconds), '-i', `/from/${video}`, '-frames:v', '1'];
  await ffmpeg(...still, '-vf', 'scale=1280:-2', '-q:v', '4', `/to/${id}.jpg`);
  const shown = presets.map((preset, i) => {
    const { name } = catalog.get(preset) ?? {};
    if (!name) throw new Error(`${id} shows ${preset}, which isn't in the catalog`);
    return { id: preset, name, startSeconds: i * presetSeconds };
  });
  list.push({ id, title, video: name, presets: shown });
  console.log(title);
}

await writeFile(join(work, 'index.json'), `${JSON.stringify({ by, samples: list }, null, 2)}\n`);
// The old ones stay up until the new ones are done.
await checkReplaceable();
await rm(out, { recursive: true, force: true });
await rename(work, out);
