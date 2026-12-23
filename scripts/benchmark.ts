// Times whole renders, from upload to checked video, to find out what one costs.
// Every machine gets the same song and presets, so results can be compared.
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadCatalog } from '../src/presets/pack.ts';
import { renderVideo } from '../src/render/render.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';
import { presetCount, renderSpecSchema } from '../src/render/spec.ts';

const { values } = parseArgs({
  options: {
    /** Length of the song. */
    seconds: { type: 'string', default: '240' },
    formats: { type: 'string', default: '720p30,1080p30,4k30' },
    /** Renders at the same time, to see if one machine can share the work. */
    parallel: { type: 'string', default: '1' },
    /** What the machine costs, in dollars. */
    'per-hour': { type: 'string' },
    cpus: { type: 'string' },
    gpu: { type: 'boolean', default: false },
  },
});
const seconds = Number(values.seconds);
const parallel = Number(values.parallel);
const perHour = values['per-hour'] === undefined ? undefined : Number(values['per-hour']);
const formats = values.formats.split(',').map((format) => {
  const [, quality, fps] = /^(720p|1080p|4k)(30|60)$/.exec(format) ?? [];
  return { format, spec: renderSpecSchema.parse({ quality, fps: Number(fps), presetSeconds: 20 }) };
});

const presets = resolve('data/presets');
const catalog = await loadCatalog(join(presets, 'index.json'), [
  'presets/removed.json',
  'presets/screened-out.json',
]);
const sandbox = new DockerSandbox({
  image: 'projectm-renderer',
  gpu: values.gpu,
  ...(values.cpus ? { cpus: Number(values.cpus) } : {}),
});
const work = await mkdtemp(resolve('data/.benchmark-'));

try {
  const beat =
    '0.6*sin(2*PI*55*t)*exp(-6*mod(t,0.5))+0.2*sin(2*PI*(220+110*floor(mod(t,4)))*t)+0.15*(random(0)-0.5)*exp(-20*mod(t+0.25,0.5))';
  const song = await sandbox.run({
    argv: [
      ...(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i'] as const),
      ...[`aevalsrc='${beat}':s=44100:d=${seconds}`, '-f', 'mp3', '-'],
    ],
    mounts: [],
    timeoutMs: 60_000,
  });
  if (song.exitCode !== 0) throw new Error(song.stderr);
  const audioPath = join(work, 'song.mp3');
  await writeFile(audioPath, song.stdout);

  console.log(`${seconds} s song, ${parallel} at a time, ${values.gpu ? 'GPU' : 'CPU'}\n`);
  console.log('| Format | Time | Speed | Size | Cost per video |\n| --- | --- | --- | --- | --- |');
  for (const { format, spec } of formats) {
    const outputs = Array.from({ length: parallel }, (_, i) => join(work, `${format}-${i}.mp4`));
    const started = performance.now();
    await Promise.all(
      outputs.map((outputPath) =>
        renderVideo(sandbox, {
          ...{ audioPath, outputPath, spec, maxDurationSeconds: 3600 },
          choosePresets: (duration) =>
            catalog
              .pick(presetCount(duration, spec.presetSeconds), 1)
              .map(({ path }) => join(presets, 'pack', path)),
        }),
      ),
    );
    const took = (performance.now() - started) / 1000;
    const megabytes = (await stat(outputs[0] as string)).size / 1e6;
    const cost = perHour === undefined ? '' : `$${((took / 3600 / parallel) * perHour).toFixed(4)}`;
    const speed = `${((seconds * parallel) / took).toFixed(2)}x`;
    console.log(
      `| ${format} | ${took.toFixed(0)} s | ${speed} | ${megabytes.toFixed(0)} MB | ${cost} |`,
    );
    await Promise.all(outputs.map((path) => rm(path)));
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
