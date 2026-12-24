// Makes the moving pictures behind the website, from the ids of a few presets.
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadCatalog } from '../src/presets/pack.ts';
import { renderVideo } from '../src/render/render.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';
import { renderSpecSchema } from '../src/render/spec.ts';
import { writeSong } from './song.ts';

/** Many presets need a while before they look like something. */
const WARM_UP = 8;
const LOOP = 10;

const catalog = await loadCatalog('data/presets/index.json', ['presets/removed.json']);
const presets = process.argv.slice(2).map((id) => {
  const preset = catalog.get(id);
  if (!preset) throw new Error(`No preset ${id}`);
  return preset;
});
if (presets.length === 0) {
  console.error('Usage: pnpm backdrop <preset id> ...');
  process.exit(2);
}

const out = resolve('public/backdrop');
const sandbox = new DockerSandbox({ image: 'projectm-renderer', cpus: 5 });
const work = await mkdtemp(resolve('data/.backdrop-'));

async function ffmpeg(...args: string[]) {
  const { exitCode, stderr } = await sandbox.run({
    argv: ['ffmpeg', '-v', 'error', '-y', ...args],
    mounts: [{ host: work, container: '/work', writable: true }],
    timeoutMs: 120_000,
  });
  if (exitCode !== 0) throw new Error(stderr);
}

// The second before the loop starts is faded in over its end, so it starts where it stopped.
const seamless = [
  `[0:v]trim=start=${WARM_UP - 1},setpts=PTS-STARTPTS,scale=640:360,fps=24,split[a][b]`,
  `[a]trim=1:${LOOP + 1},setpts=PTS-STARTPTS[main]`,
  '[b]trim=0:1,setpts=PTS-STARTPTS[before]',
  `[main][before]xfade=duration=1:offset=${LOOP - 1},format=yuv420p`,
].join(';');

try {
  const audioPath = join(work, 'song.mp3');
  await writeSong(sandbox, WARM_UP + LOOP + 2, audioPath);
  await Promise.all(
    presets.map(async ({ id, path }) => {
      const source = resolve('data/presets/pack', path);
      await renderVideo(sandbox, {
        ...{ audioPath, outputPath: join(work, `${id}-full.mp4`), maxDurationSeconds: 60 },
        choosePresets: () => [source],
        spec: renderSpecSchema.parse({ quality: '720p', fps: 30, presetSeconds: 60 }),
      });
      const [full, loop, still] = [`/work/${id}-full.mp4`, `/work/${id}.mp4`, `/work/${id}.jpg`];
      const encode = ['-an', '-c:v', 'libx264', '-preset', 'slow', '-crf', '33'];
      await ffmpeg(
        '-i',
        full,
        '-filter_complex',
        seamless,
        ...encode,
        '-movflags',
        '+faststart',
        loop,
      );
      await ffmpeg('-i', loop, '-frames:v', '1', '-q:v', '6', still);
      await copyFile(source, join(work, `${id}.milk`));
    }),
  );
  await rm(out, { recursive: true, force: true });
  await mkdir(out);
  for (const file of await readdir(work)) {
    if (/^[0-9a-f]{12}\.\w+$/.test(file)) await copyFile(join(work, file), join(out, file));
  }
  const list = presets.map(({ id, name }) => ({ id, name }));
  await writeFile(join(out, 'index.json'), `${JSON.stringify(list, null, 2)}\n`);
} finally {
  await rm(work, { recursive: true, force: true });
}
