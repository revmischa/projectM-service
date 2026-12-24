import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RenderError, renderVideo } from '../src/render/render.ts';
import { DockerSandbox } from '../src/render/sandbox.ts';
import { renderSpecSchema } from '../src/render/spec.ts';

const usage = `Usage: pnpm render <audio> <output.mp4> --preset <file.milk> [--preset <file.milk> ...]
  --quality 720p|1080p|4k   default 720p
  --fps 30|60               default 30
  --preset-seconds <n>      how long each preset is shown, default 15
  --cpus <n>                limit the renderer to this many CPUs
  --gpu                     render with an NVIDIA GPU
  --image <name>            default projectm-renderer`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    preset: { type: 'string', multiple: true, default: [] },
    quality: { type: 'string', default: '720p' },
    fps: { type: 'string', default: '30' },
    'preset-seconds': { type: 'string', default: '15' },
    cpus: { type: 'string' },
    gpu: { type: 'boolean', default: false },
    image: { type: 'string', default: 'projectm-renderer' },
  },
});
const [audio, output] = positionals;
if (!audio || !output || values.preset.length === 0) {
  console.error(usage);
  process.exit(2);
}

const sandbox = new DockerSandbox({
  image: values.image,
  gpu: values.gpu,
  ...(values.cpus ? { cpus: Number(values.cpus) } : {}),
});
try {
  const result = await renderVideo(sandbox, {
    audioPath: await realpath(audio),
    choosePresets: () => values.preset,
    outputPath: resolve(output),
    spec: renderSpecSchema.parse({
      quality: values.quality,
      fps: Number(values.fps),
      presetSeconds: Number(values['preset-seconds']),
    }),
    maxDurationSeconds: 3600,
  });
  const speed = result.durationSeconds / result.renderSeconds;
  console.log(
    `${output}: ${result.durationSeconds.toFixed(1)} s of audio in ${result.renderSeconds.toFixed(1)} s (${speed.toFixed(2)}x realtime)`,
  );
} catch (error) {
  if (!(error instanceof RenderError)) throw error;
  console.error(`${error.code}: ${error.message}`);
  if (typeof error.cause === 'string') console.error(error.cause);
  process.exit(1);
}
