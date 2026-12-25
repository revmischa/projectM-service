// Makes the moving pictures behind the website, from the ids of a few presets.
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadCatalog } from '../src/presets/pack.ts';
import { FLASH_GRID, flashingShare } from '../src/render/flashing.ts';
import { renderVideo } from '../src/render/render.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';
import { renderSpecSchema } from '../src/render/spec.ts';
import { writeSong } from './song.ts';

/** Many presets need a while before they look like something. */
const WARM_UP = 8;
const LOOP = 10;
const FPS = 24;
const MAX_FLASHING = 0.1;
/** How many are rendered at the same time. */
const AT_ONCE = 3;

const catalog = await loadCatalog('data/presets/index.json', ['presets/removed.json']);
const { values, positionals } = parseArgs({
  options: { public: { type: 'boolean' }, gpu: { type: 'boolean' } },
  allowPositionals: true,
});
const presets = positionals.map((id) => {
  const preset = catalog.get(id);
  if (!preset) throw new Error(`No preset ${id}`);
  return preset;
});
if (presets.length === 0) {
  console.error('Usage: pnpm backdrop [--public] [--gpu] <preset id> ...');
  process.exit(2);
}

const out = resolve(values.public ? 'public/backdrop' : 'data/backdrop');
const sandbox = new DockerSandbox({
  image: 'projectm-renderer',
  cpus: 5,
  gpu: values.gpu ?? false,
});
const work = await mkdtemp(resolve('data/.backdrop-'));

async function ffmpeg(folder: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = await sandbox.run({
    argv: ['ffmpeg', '-v', 'error', '-y', ...args],
    mounts: [{ host: folder, container: '/work', writable: true }],
    timeoutMs: 120_000,
  });
  if (exitCode !== 0) throw new Error(stderr);
  return stdout;
}

// The second before the loop starts is faded in over its end, so it starts where it stopped.
const seamless = [
  `[0:v]trim=start=${WARM_UP - 1},setpts=PTS-STARTPTS,scale=640:360,fps=${FPS},split[a][b]`,
  `[a]trim=1:${LOOP + 1},setpts=PTS-STARTPTS[main]`,
  '[b]trim=0:1,setpts=PTS-STARTPTS[before]',
  `[main][before]xfade=duration=1:offset=${LOOP - 1},format=yuv420p`,
].join(';');

try {
  const audioPath = join(work, 'song.mp3');
  await writeSong(sandbox, WARM_UP + LOOP + 2, audioPath);
  const kept = new Set<string>();
  const waiting = [...presets];
  const one = async () => {
    for (let preset = waiting.shift(); preset; preset = waiting.shift()) {
      const { id, path, name } = preset;
      const source = resolve('data/presets/pack', path);
      // One for each, since the sandbox limits how much a folder can hold.
      const folder = join(work, id);
      await mkdir(folder);
      await renderVideo(sandbox, {
        ...{ audioPath, outputPath: join(folder, 'full.mp4'), maxDurationSeconds: 60 },
        choosePresets: () => [source],
        spec: renderSpecSchema.parse({ quality: '720p', fps: 30, presetSeconds: 60 }),
      });
      const [full, loop, still] = ['/work/full.mp4', `/work/${id}.mp4`, `/work/${id}.jpg`];
      const encode = ['-an', '-c:v', 'libx264', '-preset', 'slow', '-crf', '33'];
      await ffmpeg(
        folder,
        '-i',
        full,
        '-filter_complex',
        seamless,
        ...encode,
        '-movflags',
        '+faststart',
        loop,
      );
      await rm(join(folder, 'full.mp4'));
      const { width, height } = FLASH_GRID;
      const small = [
        '-vf',
        `scale=${width}:${height}:flags=area,format=rgb24`,
        '-f',
        'rawvideo',
        '-',
      ];
      const share = flashingShare(await ffmpeg(folder, '-i', loop, ...small), FPS);
      console.log(id, `${Math.round(share * 100)}% flashes`, name);
      if (share > MAX_FLASHING) continue;
      await ffmpeg(folder, '-i', loop, '-frames:v', '1', '-q:v', '6', still);
      await copyFile(source, join(folder, `${id}.milk`));
      kept.add(id);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, one));
  if (kept.size === 0) throw new Error('All of them flash too much');
  await rm(out, { recursive: true, force: true });
  await mkdir(out);
  for (const id of kept) {
    for (const file of await readdir(join(work, id))) {
      await copyFile(join(work, id, file), join(out, file));
    }
  }
  const list = presets.filter(({ id }) => kept.has(id)).map(({ id, name }) => ({ id, name }));
  await writeFile(join(out, 'index.json'), `${JSON.stringify(list, null, 2)}\n`);
} finally {
  await rm(work, { recursive: true, force: true });
}
