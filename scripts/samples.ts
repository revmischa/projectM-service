// Puts songs and finished videos on the website, for people without a song at hand.
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { loadCatalog } from '../src/presets/pack.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';

const [listFile, outDir = 'data/samples'] = process.argv.slice(2);
if (!listFile) {
  console.error('Usage: pnpm samples <list.json> [folder, default data/samples]');
  process.exit(2);
}

const FILE_TYPES = ['.mp3', '.webm', '.mp4', '.jpg'];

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
  const oldSchema = z.object({ by: z.object({}), samples: z.array(z.object({ id: z.string() })) });
  const index = await readFile(join(out, 'index.json'), 'utf8').catch(() => 'null');
  const old = oldSchema.safeParse(JSON.parse(index)).data?.samples;
  const ours = new Set([
    'index.json',
    ...(old ?? []).flatMap(({ id }) => FILE_TYPES.map((t) => id + t)),
  ]);
  const other = old ? files.find((file) => !ours.has(file)) : files[0];
  if (other) throw new Error(`${out} has other files in it, such as ${other}. Pick another folder`);
}
await checkReplaceable();

const catalog = await loadCatalog('data/presets/index.json', [
  'presets/removed.json',
  'presets/screened-out.json',
]);
const sandbox = new DockerSandbox({ image: 'projectm-renderer', cpus: 8 });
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
    // AV1 takes a while: many minutes for a long song.
    timeoutMs: 2 * 60 * 60_000,
  });
  if (exitCode !== 0) throw new Error(stderr);
}

const list = [];
for (const { id, title, audio, video, posterSeconds, presetSeconds, presets } of samples) {
  await ffmpeg('-i', `/from/${audio}`, '-vn', '-b:a', '256k', `/to/${id}.mp3`);
  const small = [
    '-threads',
    '8',
    '-i',
    `/from/${video}`,
    '-vf',
    'scale=1920:1080:flags=lanczos,format=yuv420p',
  ];
  // Smaller than H.264, by about half for most songs. The limit is what level 4.1 allows, which the page
  // tells browsers to expect.
  await ffmpeg(
    ...[...small, '-c:v', 'libsvtav1', '-preset', '8', '-crf', '46', '-g', '300'],
    ...['-maxrate', '20M', '-bufsize', '40M'],
    // Or it starts over 500 threads on a large machine, which the sandbox doesn't allow, and hangs.
    ...['-svtav1-params', 'lp=4'],
    ...['-c:a', 'libopus', '-b:a', '160k', `/to/${id}.webm`],
  );
  // For the others. Visuals can change every pixel in every frame, and turn into blocks at the usual rates.
  await ffmpeg(
    ...[...small, '-c:v', 'libx264', '-preset', 'slower', '-crf', '23'],
    ...['-maxrate', '16M', '-bufsize', '32M'],
    ...['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', `/to/${id}.mp4`],
  );
  const still = ['-ss', String(posterSeconds), '-i', `/to/${id}.mp4`, '-frames:v', '1'];
  await ffmpeg(...still, '-vf', 'scale=1280:-2', '-q:v', '4', `/to/${id}.jpg`);
  const shown = presets.map((preset, i) => {
    const { name } = catalog.get(preset) ?? {};
    if (!name) throw new Error(`${id} shows ${preset}, which isn't in the catalog`);
    return { id: preset, name, startSeconds: i * presetSeconds };
  });
  list.push({ id, title, presets: shown });
  console.log(title);
}

await writeFile(join(work, 'index.json'), `${JSON.stringify({ by, samples: list }, null, 2)}\n`);
// The old ones stay up until the new ones are done.
await checkReplaceable();
await rm(out, { recursive: true, force: true });
await rename(work, out);
