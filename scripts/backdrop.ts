// Makes the moving pictures behind the website, from the ids of a few presets.
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadCatalog } from '../src/presets/pack.ts';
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

const GRID = 64 * 36;
/**
 * How much of the picture flashes more than three times in the worst second. A flash is there and
 * back again, by a tenth of the full brightness. The guidelines for websites (WCAG 2.3.1) are about
 * a quarter of the middle of the view. This is a rough check, not one that proves a loop is safe.
 */
function flashingShare(frames: Buffer): number {
  const count = Math.floor(frames.length / GRID);
  const turns = new Uint8Array(count * GRID);
  for (let cell = 0; cell < GRID; cell++) {
    // Light, not the value in the file, which is far from linear.
    const light = (frame: number) => ((frames[frame * GRID + cell] ?? 0) / 255) ** 2.2;
    let extreme = light(0);
    let rising = 0;
    for (let frame = 1; frame < count; frame++) {
      const now = light(frame);
      const darker = Math.min(now, extreme);
      const direction = Math.sign(now - extreme);
      if (direction === rising) extreme = now;
      else if (Math.abs(now - extreme) >= 0.1 && darker < 0.8) {
        turns[frame * GRID + cell] = 1;
        rising = direction;
        extreme = now;
      }
    }
  }
  let worst = 0;
  for (let start = 0; start + FPS <= count; start++) {
    let cells = 0;
    for (let cell = 0; cell < GRID; cell++) {
      let sum = 0;
      for (let frame = start; frame < start + FPS; frame++) sum += turns[frame * GRID + cell] ?? 0;
      if (sum > 6) cells++;
    }
    worst = Math.max(worst, cells / GRID);
  }
  return worst;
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
      const small = ['-vf', 'scale=64:36:flags=area,format=gray', '-f', 'rawvideo', '-'];
      const share = flashingShare(await ffmpeg(folder, '-i', loop, ...small));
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
