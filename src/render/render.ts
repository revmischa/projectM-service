import { copyFile, lstat, mkdir, mkdtemp, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { normalizeArgv, probeArgv, renderArgv, thumbnailArgv } from './pipeline.ts';
import { removeTree } from './remove.ts';
import { type Mount, type Sandbox, SandboxLimitError, SandboxTimeoutError } from './sandbox.ts';
import { type RenderSpec, SPEC_DEFAULTS, videoFormat } from './spec.ts';
import { checkPicture, checkStreams, parseProbe } from './verify.ts';

export type RenderErrorCode =
  /** The upload has no audio we can decode. */
  | 'bad_audio'
  | 'audio_too_long'
  /** The output looks broken because of the presets. Try others. */
  | 'bad_picture'
  | 'timeout'
  | 'render_failed';

export class RenderError extends Error {
  override name = 'RenderError';
  readonly code: RenderErrorCode;

  constructor(code: RenderErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

export interface RenderInput {
  audioPath: string;
  /**
   * Returns the preset files in the order to show them, once the length is known.
   * They repeat from the start if the song outlasts them.
   */
  choosePresets: (durationSeconds: number) => string[] | Promise<string[]>;
  outputPath: string;
  spec: RenderSpec;
  maxDurationSeconds: number;
}

export interface RenderResult {
  durationSeconds: number;
  renderSeconds: number;
}

const PREPARE_TIMEOUT_MS = 120_000;

export async function renderVideo(sandbox: Sandbox, input: RenderInput): Promise<RenderResult> {
  // Next to the output, so the finished file can be moved into place atomically.
  const work = await mkdtemp(join(dirname(input.outputPath), '.render-'));
  try {
    const { wav, durationSeconds } = await prepareAudio(sandbox, input, work);
    const presetPaths = await input.choosePresets(durationSeconds);
    if (presetPaths.length === 0) throw new RenderError('render_failed', 'No presets given');
    const presets = await copyPresets(presetPaths, work);

    const started = performance.now();
    const video = await render(sandbox, input.spec, {
      work,
      wav,
      presets,
      presetCount: presetPaths.length,
      durationSeconds,
    });
    const renderSeconds = (performance.now() - started) / 1000;

    await verify(sandbox, input.spec, video, durationSeconds);
    await rename(video, input.outputPath);
    return { durationSeconds, renderSeconds };
  } catch (error) {
    // Any of the tools can hang or flood us, not only the renderer.
    if (error instanceof SandboxLimitError) {
      throw new RenderError('render_failed', 'A tool wrote too much', { cause: error });
    }
    if (!(error instanceof SandboxTimeoutError)) throw error;
    throw new RenderError('timeout', 'A tool took too long', { cause: error });
  } finally {
    await removeTree(work);
  }
}

async function prepareAudio(sandbox: Sandbox, input: RenderInput, work: string) {
  const dir = join(work, 'audio');
  await mkdir(dir);
  const mounts: Mount[] = [
    { host: input.audioPath, container: '/in/upload' },
    { host: dir, container: '/out', writable: true },
  ];
  // Decode one second more than allowed, to tell "too long" from "exactly at the limit".
  const argv = normalizeArgv('/in/upload', '/out/audio.wav', input.maxDurationSeconds + 1);
  const decoded = await sandbox
    .run({ argv, mounts, timeoutMs: PREPARE_TIMEOUT_MS })
    .catch((error: unknown) => {
      if (!(error instanceof SandboxLimitError)) throw error;
      throw new RenderError('bad_audio', 'Decoding wrote too much', { cause: error });
    });
  if (decoded.exitCode !== 0) {
    throw new RenderError('bad_audio', 'Could not decode any audio', { cause: decoded.stderr });
  }

  const wav = join(dir, 'audio.wav');
  if (!(await isPlainFile(wav))) throw new RenderError('bad_audio', 'Could not decode any audio');
  const durationSeconds = (await probe(sandbox, wav)).format.duration ?? 0;
  if (durationSeconds < 1) throw new RenderError('bad_audio', 'The audio is under a second long');
  if (durationSeconds > input.maxDurationSeconds) {
    throw new RenderError(
      'audio_too_long',
      `The audio is longer than ${input.maxDurationSeconds} seconds`,
    );
  }
  return { wav, durationSeconds };
}

/** The plugin plays a directory in name order, so the names carry the sequence. */
async function copyPresets(paths: string[], work: string): Promise<string> {
  const dir = join(work, 'presets');
  await mkdir(dir);
  await Promise.all(
    paths.map((path, i) => copyFile(path, join(dir, `${String(i).padStart(5, '0')}.milk`))),
  );
  return dir;
}

interface Prepared {
  work: string;
  wav: string;
  presets: string;
  presetCount: number;
  durationSeconds: number;
}

async function render(sandbox: Sandbox, spec: RenderSpec, files: Prepared) {
  const dir = join(files.work, 'video');
  await mkdir(dir);
  const argv = renderArgv({
    audio: '/in/audio.wav',
    presetDir: '/in/presets',
    output: '/out/video.mp4',
    format: videoFormat(spec),
    presetSeconds: files.presetCount > 1 ? spec.presetSeconds : 0,
    reaction: spec.reaction ?? SPEC_DEFAULTS.reaction,
    transitionSeconds: spec.transitionSeconds ?? SPEC_DEFAULTS.transitionSeconds,
    gpu: sandbox.gpu,
  });
  const mounts: Mount[] = [
    { host: files.wav, container: '/in/audio.wav' },
    { host: files.presets, container: '/in/presets' },
    { host: dir, container: '/out', writable: true },
  ];
  const timeoutMs = renderTimeoutMs(spec, files.durationSeconds, sandbox.gpu);
  const result = await sandbox.run({ argv, mounts, timeoutMs, gpu: true });
  if (result.exitCode !== 0) {
    throw new RenderError('render_failed', `Renderer exited with ${result.exitCode}`, {
      cause: result.stderr,
    });
  }
  const video = join(dir, 'video.mp4');
  if (!(await isPlainFile(video))) throw new RenderError('render_failed', 'There is no video');
  return video;
}

/**
 * A tool taken over by a hostile upload could leave a link to a file of ours,
 * which we would then open, or hand to the person who sent it.
 */
async function isPlainFile(path: string): Promise<boolean> {
  return lstat(path).then(
    (stats) => stats.isFile(),
    () => false,
  );
}

/**
 * Around four times what eight CPU threads need, so only a hang gets here. A GPU is much faster at the
 * long ones. The most is for a song of 20 minutes in 4K, which would otherwise get most of a day.
 */
export function renderTimeoutMs(
  { quality, fps }: RenderSpec,
  durationSeconds: number,
  gpu = false,
): number {
  const perSecond = { '720p': 4, '1080p': 8, '4k': 32 }[quality] * (fps / 30);
  const most = (gpu ? 3 : 8) * 60 * 60;
  return Math.round(Math.min(120 + durationSeconds * perSecond, most) * 1000);
}

async function verify(sandbox: Sandbox, spec: RenderSpec, video: string, durationSeconds: number) {
  const problems = checkStreams(await probe(sandbox, video), {
    format: videoFormat(spec),
    durationSeconds,
  });
  if (problems.length > 0) throw new RenderError('render_failed', problems.join('; '));

  const thumbnails = await sandbox.run({
    argv: thumbnailArgv('/in/file'),
    mounts: [{ host: video, container: '/in/file' }],
    timeoutMs: PREPARE_TIMEOUT_MS,
  });
  const defects = checkPicture(thumbnails.stdout);
  if (defects.length > 0) throw new RenderError('bad_picture', defects.join('; '));
}

async function probe(sandbox: Sandbox, file: string) {
  const { exitCode, stdout, stderr } = await sandbox.run({
    argv: probeArgv('/in/file'),
    mounts: [{ host: file, container: '/in/file' }],
    timeoutMs: PREPARE_TIMEOUT_MS,
  });
  if (exitCode !== 0) {
    throw new RenderError('render_failed', 'Could not read the file', { cause: stderr });
  }
  return parseProbe(stdout.toString());
}
