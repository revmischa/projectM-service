import { copyFile, lstat, mkdir, mkdtemp, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  coverArgv,
  FRAME_SECONDS,
  normalizeArgv,
  probeArgv,
  renderArgv,
  thumbnailArgv,
} from './pipeline.ts';
import { removeTree } from './remove.ts';
import { type Mount, type Sandbox, SandboxLimitError, SandboxTimeoutError } from './sandbox.ts';
import { type RenderSpec, SPEC_DEFAULTS, videoFormat } from './spec.ts';
import { boldestFrame, checkPicture, checkStreams, parseProbe } from './verify.ts';

export type RenderErrorCode =
  /** The upload has no audio we can decode. */
  | 'bad_audio'
  /** Decoding it took too long. */
  | 'slow_audio'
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

/** A driver of the GPU sometimes takes the renderer down. The same again usually works. */
export class CrashedError extends RenderError {
  override name = 'CrashedError';
}

/** With a segfault or abort. Not with 137, which is also what too little memory or taking too long looks like. */
const CRASHED = [134, 139];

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
  /** Called about once a second when there is something new, and when all frames are there. */
  onProgress?: (progress: RenderProgress) => void;
}

export interface RenderProgress {
  /** How much of the video there is. */
  seconds: number;
  durationSeconds: number;
  /**
   * A JPEG of about how far it is. Gone a few seconds later. It isn't checked in any way. Left out
   * when all frames are there.
   */
  framePath?: string;
}

export interface RenderResult {
  durationSeconds: number;
  renderSeconds: number;
  /** What the tools say is a JPEG of a good moment. Left out if that didn't work. */
  cover?: Buffer;
}

const PREPARE_TIMEOUT_MS = 120_000;
const PROGRESS_MS = 1000;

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
      onProgress: input.onProgress,
    });
    const renderSeconds = (performance.now() - started) / 1000;
    input.onProgress?.({ seconds: durationSeconds, durationSeconds });

    const best = await verify(sandbox, input.spec, video, durationSeconds);
    const cover = await takeCover(sandbox, video, best);
    await rename(video, input.outputPath);
    return { durationSeconds, renderSeconds, ...(cover ? { cover } : {}) };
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
      // Even a long song takes seconds.
      if (error instanceof SandboxTimeoutError) {
        throw new RenderError('slow_audio', 'Decoding took too long', { cause: error });
      }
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
  onProgress: RenderInput['onProgress'];
}

async function render(sandbox: Sandbox, spec: RenderSpec, files: Prepared) {
  const dir = join(files.work, 'video');
  const frames = join(files.work, 'frames');
  await Promise.all([mkdir(dir), mkdir(frames)]);
  const argv = renderArgv({
    audio: '/in/audio.wav',
    presetDir: '/in/presets',
    output: '/out/video.mp4',
    frameDir: '/frames',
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
    { host: frames, container: '/frames', writable: true },
  ];
  const timeoutMs = renderTimeoutMs(spec, files.durationSeconds, sandbox.gpu);
  const stopWatching = watchFrames(frames, files);
  const result = await sandbox.run({ argv, mounts, timeoutMs, gpu: true }).finally(stopWatching);
  if (result.exitCode !== 0) {
    const isCrash = sandbox.gpu && CRASHED.includes(result.exitCode);
    const Kind = isCrash ? CrashedError : RenderError;
    throw new Kind('render_failed', `Renderer exited with ${result.exitCode}`, {
      cause: result.stderr,
    });
  }
  const video = join(dir, 'video.mp4');
  if (!(await isPlainFile(video))) throw new RenderError('render_failed', 'There is no video');
  return video;
}

/** Reports each new frame. Returns what stops it. */
function watchFrames(dir: string, { durationSeconds, onProgress }: Prepared): () => void {
  if (!onProgress) return () => {};
  let last = 0;
  let isStopped = false;
  const timer = setInterval(async () => {
    const names = await readdir(dir).catch(() => []);
    const numbers = names
      .filter((name) => /^\d{5}\.jpg$/.test(name))
      .map((name) => parseInt(name, 10));
    // The latest may not be written to the end yet.
    const number = numbers.sort((a, b) => a - b).at(-2) ?? 0;
    const framePath = join(dir, `${String(number).padStart(5, '0')}.jpg`);
    const seconds = Math.min(number * FRAME_SECONDS, durationSeconds);
    if (seconds <= last || !(await isPlainFile(framePath)) || isStopped) return;
    last = seconds;
    onProgress({ seconds, durationSeconds, framePath });
  }, PROGRESS_MS);
  return () => {
    isStopped = true;
    clearInterval(timer);
  };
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
 * long ones. The most is for a song of 15 minutes in 4K60, which would otherwise get most of a day.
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

/** Returns the number of the frame for the cover. */
async function verify(
  sandbox: Sandbox,
  spec: RenderSpec,
  video: string,
  durationSeconds: number,
): Promise<number> {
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
  return boldestFrame(thumbnails.stdout);
}

/** A good video without a cover is still a good video. */
async function takeCover(sandbox: Sandbox, video: string, frame: number) {
  const command = {
    argv: coverArgv('/in/file', frame),
    mounts: [{ host: video, container: '/in/file' }],
    timeoutMs: PREPARE_TIMEOUT_MS,
  };
  const taken = await sandbox.run(command).catch((error: unknown) => {
    if (error instanceof SandboxLimitError || error instanceof SandboxTimeoutError) return null;
    throw error;
  });
  return taken?.exitCode === 0 && taken.stdout.length > 0 ? taken.stdout : undefined;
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
