// Renders a few seconds of every preset to find the ones that crash, stay black or
// white, or don't move, and keeps a thumbnail of the rest for the preset picker.
// Progress is saved, so it can be stopped and started again.
import { existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import type { Preset } from '../src/presets/catalog.ts';
import { LAUNCH } from '../src/render/pipeline.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';
import { checkPicture } from '../src/render/verify.ts';

const SECONDS = 8;
const data = resolve('data/presets');
const log = join(data, 'screening.jsonl');
const thumbnails = join(data, 'thumbnails');
const work = await mkdtemp(join(data, '.screen-'));
const limit = Number(process.argv[2] ?? Number.POSITIVE_INFINITY);

const sandbox = new DockerSandbox({ image: 'projectm-renderer', cpus: 2, memoryMb: 2048 });
await mkdir(thumbnails, { recursive: true });

const kick = '0.6*sin(2*PI*55*t)*exp(-6*mod(t,0.5))';
const tune = '0.2*sin(2*PI*(220+110*floor(mod(t,4)))*t)';
const hat = '0.15*(random(0)-0.5)*exp(-20*mod(t+0.25,0.5))';
const audio = await sandbox.run({
  argv: [
    ...(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i'] as const),
    `aevalsrc='${kick}+${tune}+${hat}':s=44100:d=${SECONDS}`,
    ...['-ac', '2', '-c:a', 'pcm_s16le', '-f', 'wav', '/out/audio.wav'],
  ],
  mounts: [{ host: work, container: '/out', writable: true }],
  timeoutMs: 30_000,
});
if (audio.exitCode !== 0) throw new Error(audio.stderr);

async function screen({ id, path }: Preset): Promise<string> {
  const out = await mkdtemp(join(work, 'preset-'));
  const pipeline = [
    'filesrc location=/in/audio.wav ! wavparse ! audioconvert !',
    'projectm preset=/in/preset.milk enable-playlist=false texture-dir=/opt/projectm/textures !',
    'video/x-raw,width=320,height=180,framerate=30/1 ! tee name=video',
    'video. ! queue ! videorate ! video/x-raw,framerate=1/1 ! videoconvert ! jpegenc quality=80 !',
    'multifilesink location=/out/%d.jpg',
    'video. ! queue ! videorate ! video/x-raw,framerate=1/1 ! videoconvert ! videoscale !',
    'video/x-raw,format=GRAY8,width=64,height=36 ! filesink location=/out/gray',
  ];
  try {
    const { exitCode } = await sandbox.run({
      argv: [...LAUNCH, ...pipeline.join(' ').split(' ')],
      mounts: [
        { host: join(work, 'audio.wav'), container: '/in/audio.wav' },
        { host: join(data, 'pack', path), container: '/in/preset.milk' },
        { host: out, container: '/out', writable: true },
      ],
      timeoutMs: 60_000,
    });
    if (exitCode !== 0) return 'crashes';
    const [problem] = checkPicture(await readFile(join(out, 'gray')));
    if (!problem) await copyFile(join(out, `${SECONDS - 2}.jpg`), join(thumbnails, `${id}.jpg`));
    return problem ?? 'ok';
  } catch (error) {
    return error instanceof Error && error.name === 'SandboxTimeoutError' ? 'too slow' : 'crashes';
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

const presets: Preset[] = JSON.parse(await readFile(join(data, 'index.json'), 'utf8'));
const results = new Map<string, string>(
  existsSync(log)
    ? (await readFile(log, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [],
);
const todo = presets.filter(({ id }) => !results.has(id)).slice(0, limit);
console.log(`${results.size} done, ${todo.length} to go`);

const queue = todo.values();
const workers = Math.max(1, Math.floor(availableParallelism() / 3));
await Promise.all(
  Array.from({ length: workers }, async () => {
    for (const preset of queue) {
      const result = await screen(preset);
      results.set(preset.id, result);
      await appendFile(log, `${JSON.stringify([preset.id, result])}\n`);
    }
  }),
);
await rm(work, { recursive: true, force: true });

const bad = [...results].filter(([, result]) => result !== 'ok').sort();
await writeFile(
  'presets/screened-out.json',
  `${JSON.stringify(Object.fromEntries(bad), null, 2)}\n`,
);
console.log(`${results.size} screened, ${bad.length} screened out`);
