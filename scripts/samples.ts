// Puts songs and finished videos on the website, for people without a song at hand.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { loadCatalog } from '../src/presets/pack.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';

const [listFile, outDir = 'data/samples'] = process.argv.slice(2);
if (!listFile) {
  console.error('Usage: pnpm samples <list.json> [folder, default data/samples]');
  process.exit(2);
}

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
const catalog = await loadCatalog('data/presets/index.json', [
  'presets/removed.json',
  'presets/screened-out.json',
]);
const sandbox = new DockerSandbox({ image: 'projectm-renderer', cpus: 8 });
const from = dirname(resolve(listFile));
const out = resolve(outDir);
const work = `${out}.new`;
await rm(work, { recursive: true, force: true });
await mkdir(work, { recursive: true });

async function ffmpeg(...args: string[]) {
  const { exitCode, stderr } = await sandbox.run({
    argv: ['ffmpeg', '-v', 'error', '-y', ...args],
    mounts: [
      { host: from, container: '/from', writable: false },
      { host: work, container: '/to', writable: true },
    ],
    timeoutMs: 30 * 60_000,
  });
  if (exitCode !== 0) throw new Error(stderr);
}

const list = [];
for (const { id, title, audio, video, posterSeconds, presetSeconds, presets } of samples) {
  await ffmpeg('-i', `/from/${audio}`, '-vn', '-b:a', '256k', `/to/${id}.mp3`);
  await ffmpeg(
    ...['-i', `/from/${video}`, '-vf', 'scale=1920:1080:flags=lanczos,format=yuv420p'],
    // Small enough to start at once on most connections.
    ...['-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-maxrate', '9M', '-bufsize', '18M'],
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
await rm(out, { recursive: true, force: true });
await rename(work, out);
