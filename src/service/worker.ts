import { randomUUID } from 'node:crypto';
import { constants, mkdir, open, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Log } from '../log.ts';
import type { PresetCatalog } from '../presets/catalog.ts';
import { removeTree } from '../render/remove.ts';
import {
  CrashedError,
  RenderError,
  type RenderInput,
  type RenderProgress,
  type RenderResult,
} from '../render/render.ts';
import { SandboxBrokenError, type SandboxJob } from '../render/sandbox.ts';
import { maxVideoBytes, presetCount } from '../render/spec.ts';
import { VIDEOS_KEEP_FREE_BYTES } from '../storage/storage.ts';
import { MAX_FRAME_CHARS } from './progress.ts';
import {
  type FailureCode,
  type Job,
  LEASE_MS,
  LimitReachedError,
  MAX_ATTEMPTS,
  NoRoomError,
  type Queue,
  RefusedError,
  UnreachableError,
} from './queue.ts';
import { replacePresets, resolveSelection } from './selection.ts';
import { tierFor } from './tiers.ts';

/** How often a video is tried in all, if it came out black or frozen, or once if the renderer crashed. */
const TRIES = 3;
/** Time for everything between two sandbox commands, or between two looks at the queue. */
const SLACK_MS = 2 * 60_000;
/** An idle worker wouldn't notice that Docker has stopped. */
const CHECK_AGAIN_MS = 5 * 60_000;
/** How often to try writing something down while the queue doesn't answer, waiting longer each time. */
const RECORD_TRIES = 5;
/** How often to say how far it is. */
const REPORT_MS = 5000;
const MAX_FRAME_BYTES = MAX_FRAME_CHARS * 0.75;

export interface WorkerOptions {
  queue: Queue;
  catalog: PresetCatalog;
  render: (input: RenderInput, job: SandboxJob) => Promise<RenderResult>;
  presetPath: (relative: string) => string;
  /** Has a folder for each worker that is rendering. */
  workDir: string;
  /** Throws if rendering can't work at the moment. */
  checkSandbox?: () => Promise<void>;
  /** Stops containers that a dead worker left behind. */
  killOwned?: (owner: string) => Promise<void>;
  /** Room on the disk that has `workDir`. */
  freeBytes?: () => Promise<number>;
  leaseMs?: number;
  slackMs?: number;
  reportMs?: number;
  recordTries?: number;
  log: Log;
  now?: () => number;
}

/** It came out badly, and our limits don't allow another try. */
class NoMoreTriesError extends Error {
  override name = 'NoMoreTriesError';
}

class DiskFullError extends Error {
  override name = 'DiskFullError';
}

interface StepTimes {
  fetchSeconds: number;
  workSeconds: number;
  storeSeconds: number;
}
const seconds = (from: number, to: number) => Math.round((to - from) / 100) / 10;

/**
 * Takes renders off the queue one at a time. While it has one, it keeps renewing a
 * lease on it. Another worker takes over once the lease has run out, and from then
 * on this one can't change the render anymore.
 */
export class Worker {
  readonly #owner = randomUUID();
  readonly #options: WorkerOptions;
  readonly #now: () => number;
  readonly #leaseMs: number;
  /** When it should have made progress by. In the past until the first look at the queue. */
  #deadline = Number.NEGATIVE_INFINITY;
  /** Whether it got as far as asking for work the last time. */
  #canWork = false;
  #checkedAt = Number.NEGATIVE_INFINITY;
  /** Whether the current render was started. That takes long, so a full disk is no reason to do it again. */
  #started = false;
  /** Files or containers of a dead worker may be around, or of this one after Docker failed. */
  #leftovers = true;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#leaseMs = options.leaseMs ?? LEASE_MS;
  }

  /** False if it is stuck, or if nothing has worked for a while, or yet. */
  healthy(): boolean {
    return this.#now() <= this.#deadline;
  }

  /**
   * False from when something goes wrong here, until it is ready for work again. Unlike `healthy`, it doesn't
   * mind how long something takes, such as sending a large video.
   */
  canWork(): boolean {
    return this.#canWork;
  }

  #allow(ms: number): void {
    this.#deadline = this.#now() + ms + (this.#options.slackMs ?? SLACK_MS);
  }

  /** Works until the signal fires, and then puts back what it was doing. */
  async run(
    stopping: AbortSignal,
    pollMs = 1000,
    /** Until it is time to look for work again, or this signal. That can be long. */
    idle = async (over: AbortSignal) => {
      await sleep(pollMs, undefined, { signal: over }).catch(() => {});
    },
    checkAgainMs = CHECK_AGAIN_MS,
  ): Promise<void> {
    // Starts with the check, so that a copy without a working Docker never looks healthy.
    let failed = true;
    while (!stopping.aborted) {
      let worked = false;
      try {
        if (failed || this.#now() - this.#checkedAt >= CHECK_AGAIN_MS) {
          await this.#options.checkSandbox?.();
          this.#checkedAt = this.#now();
        }
        worked = await this.runOnce(stopping);
        failed = false;
        this.#allow(0);
      } catch (error) {
        failed = true;
        // Rendering still works while the service doesn't answer.
        if (!(error instanceof UnreachableError)) this.#canWork = false;
        this.#options.log('worker failed, trying again', { level: 'error', ...describe(error) });
      }
      if (worked) continue;
      if (failed) await sleep(pollMs * 10, undefined, { signal: stopping }).catch(() => {});
      else failed = !(await this.#rest(stopping, idle, checkAgainMs));
    }
  }

  /**
   * Looks at Docker and the disk now and then, which asks nothing of the service. False if one of them
   * stopped working. The next round then finds out what it is.
   */
  async #rest(
    stopping: AbortSignal,
    idle: (over: AbortSignal) => Promise<void>,
    checkAgainMs: number,
  ): Promise<boolean> {
    const broken = new AbortController();
    const checking = setInterval(async () => {
      try {
        await this.#options.checkSandbox?.();
        if ((await this.#freeBytes()) >= VIDEOS_KEEP_FREE_BYTES) return;
      } catch {}
      broken.abort();
    }, checkAgainMs);
    try {
      await idle(AbortSignal.any([stopping, broken.signal]));
    } finally {
      clearInterval(checking);
    }
    return !broken.signal.aborted;
  }

  /**
   * Returns false if there was nothing to do. Throws if something is wrong that
   * would hit the next render as well.
   */
  async runOnce(stopping: AbortSignal = new AbortController().signal): Promise<boolean> {
    const { queue, log } = this.#options;
    if (this.#leftovers) await this.#removeLeftovers();
    if ((await this.#freeBytes()) < VIDEOS_KEEP_FREE_BYTES)
      throw new DiskFullError('The disk is full');
    if (stopping.aborted) return false;

    let { job: render, tookOver } = await queue.claim(this.#owner);
    if (tookOver) {
      await this.#removeLeftovers();
      // If that says the same again, it can wait until the next look.
      ({ job: render, tookOver } = await queue.claim(this.#owner));
      if (tookOver) this.#leftovers = true;
    }
    this.#canWork = true;
    if (!render) return false;
    const lost = new AbortController();
    const renewing = setInterval(async () => {
      try {
        if (!(await queue.renew(render.id, this.#owner))) lost.abort();
      } catch (error) {
        log('could not renew a lease', { id: render.id, ...describe(error) });
      }
    }, this.#leaseMs / 6);
    try {
      await this.#work(render, stopping, AbortSignal.any([stopping, lost.signal]));
    } finally {
      clearInterval(renewing);
    }
    return true;
  }

  #freeBytes(): Promise<number> {
    const { freeBytes, workDir } = this.#options;
    return freeBytes ? freeBytes() : statfs(workDir).then(({ bavail, bsize }) => bavail * bsize);
  }

  /** The tools only say that they failed, so look at the disk as well. */
  async #isDiskFull(error: unknown): Promise<boolean> {
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') return true;
    const free = await this.#freeBytes().catch(() => Number.POSITIVE_INFINITY);
    return free < VIDEOS_KEEP_FREE_BYTES;
  }

  async #work(render: Job, stopping: AbortSignal, signal: AbortSignal): Promise<void> {
    const { queue, log } = this.#options;
    const { id } = render;
    /** Something that would hit the next render as well. */
    let trouble: unknown;
    let record: () => Promise<boolean>;
    this.#started = false;
    try {
      const result = await this.#render(render, signal);
      record = () => queue.finish(id, this.#owner);
      log('render done', { id, ...result });
    } catch (error) {
      const broken = error instanceof SandboxBrokenError;
      const isFull = await this.#isDiskFull(error);
      const noRoom =
        error instanceof NoRoomError || (this.#started && (isFull || saysDiskIsFull(error)));
      if (broken || isFull) trouble = error;
      const waits = error instanceof LimitReachedError;
      if (stopping.aborted) {
        log('render put back', { id });
        record = () => queue.requeue(id, this.#owner, { countAttempt: false });
      } else if (noRoom) {
        log('render failed', { level: 'error', id, code: 'no_room', ...describe(error) });
        record = () => queue.fail(id, this.#owner, 'no_room');
      } else if (isFull || waits) {
        log('render put back', { id, ...describe(error) });
        record = () => queue.requeue(id, this.#owner, { countAttempt: false });
      } else if ((broken || error instanceof UnreachableError) && render.attempts < MAX_ATTEMPTS) {
        log('render put back', { id, ...describe(error) });
        record = () => queue.requeue(id, this.#owner, { countAttempt: true });
      } else {
        const code = failureCode(error);
        const level = OURS.has(code) ? 'error' : 'info';
        log('render failed', { level, id, code, ...describe(error) });
        record = () => queue.fail(id, this.#owner, code);
      }
    }
    if (!(await this.#record(record))) log('render belongs to another worker now', { id });
    if (trouble && !stopping.aborted) throw trouble;
  }

  /**
   * Minutes of work shouldn't be lost because the database was locked for a few
   * seconds. If it stays locked, the lease runs out and the render is started over.
   */
  async #record<T>(
    write: () => Promise<T>,
    options: { signal?: AbortSignal; waitForRoom?: boolean } = {},
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await write();
      } catch (error) {
        const { recordTries = RECORD_TRIES } = this.#options;
        const final =
          error instanceof LimitReachedError ||
          error instanceof RefusedError ||
          (error instanceof NoRoomError && !options.waitForRoom);
        if (final || attempt >= recordTries || options.signal?.aborted) throw error;
        this.#options.log('could not write to the queue', describe(error));
        await sleep(Math.min(attempt, 15) * 1000);
      }
    }
  }

  /**
   * A worker that is gone leaves its folder, and maybe a container that still
   * writes to it. The folder goes last, so a failure is tried again.
   */
  async #removeLeftovers(): Promise<void> {
    const { queue, workDir, killOwned } = this.#options;
    await mkdir(workDir, { recursive: true });
    // In this order: a worker has its render before it makes a folder.
    const owners = await readdir(workDir);
    const active = new Set(await queue.activeOwners());
    for (const owner of owners) {
      if (active.has(owner)) continue;
      await killOwned?.(owner);
      // Nothing writes to it anymore. If it still can't be removed, that is no reason to stop rendering.
      await removeTree(join(workDir, owner)).catch((error: unknown) =>
        this.#options.log('could not remove a work folder', { owner, ...describe(error) }),
      );
    }
    this.#leftovers = false;
  }

  async #render(
    render: Job,
    signal: AbortSignal,
  ): Promise<Omit<RenderResult, 'cover'> & StepTimes> {
    const { queue, workDir } = this.#options;
    const work = join(workDir, this.#owner);
    await mkdir(work, { recursive: true });
    try {
      const audioPath = join(work, 'upload');
      const outputPath = join(work, 'video.mp4');
      const started = performance.now();
      await this.#record(() => queue.fetchUpload(render, this.#owner, audioPath, signal), {
        signal,
      });
      const fetched = performance.now();
      const job = { owner: this.#owner, signal, allow: (ms: number) => this.#allow(ms) };
      const { cover, ...result } = await this.#renderWithRetries(
        render,
        { audioPath, outputPath },
        job,
      );
      const rendered = performance.now();
      const frame = cover && toFrame(cover);
      const last = frame ? { seconds: result.durationSeconds, frame } : undefined;
      if (!(await this.#record(() => queue.renew(render.id, this.#owner, last), { signal })))
        throw new Error('Lost the lease');
      await this.#record(() => queue.storeVideo(render.id, this.#owner, outputPath, signal), {
        signal,
        waitForRoom: true,
      });
      const stored = performance.now();
      return {
        ...result,
        fetchSeconds: seconds(started, fetched),
        // With all tries, and the checks before and after.
        workSeconds: seconds(fetched, rendered),
        storeSeconds: seconds(rendered, stored),
      };
    } catch (error) {
      // A container may still be running. Then the folder stays, for `#removeLeftovers`.
      this.#leftovers = error instanceof SandboxBrokenError;
      throw error;
    } finally {
      if (!this.#leftovers) await removeTree(work);
    }
  }

  /**
   * Passes on how far it is, but not all the time, except for the end. It's no problem if that fails.
   * One at a time, so that an earlier one never replaces a later one. Of those that come meanwhile, only
   * the newest waits. `settled` waits for both.
   */
  #reporter(id: string) {
    const { queue, log, reportMs = REPORT_MS } = this.#options;
    let next = Number.NEGATIVE_INFINITY;
    let waiting: RenderProgress | undefined;
    let sending: Promise<void> | undefined;
    const send = async ({ seconds, framePath }: RenderProgress) => {
      try {
        const frame = framePath && (await readFrame(framePath));
        await queue.renew(id, this.#owner, { seconds, ...(frame ? { frame } : {}) });
      } catch (error) {
        log('could not say how far a render is', { id, ...describe(error) });
      }
    };
    const sendAll = async () => {
      while (waiting) {
        const progress = waiting;
        waiting = undefined;
        await send(progress);
      }
      sending = undefined;
    };
    const report = async (progress: RenderProgress): Promise<void> => {
      if (this.#now() < next && progress.seconds < progress.durationSeconds) return;
      next = this.#now() + reportMs;
      waiting = progress;
      sending ??= sendAll();
      await sending;
    };
    return { report, settled: async () => sending };
  }

  async #renderWithRetries(
    render: Job,
    files: { audioPath: string; outputPath: string },
    job: SandboxJob,
  ): Promise<RenderResult> {
    const { catalog, queue, log } = this.#options;
    const { spec, selection } = render;
    const { report: onProgress, settled } = this.#reporter(render.id);
    let previous: string[] | null = null;
    let hasCrashed = false;
    let keeps = false;

    for (let attempt = 1; ; attempt++) {
      const choosePresets = async (durationSeconds: number) => {
        const presets: string[] | null = previous
          ? replacePresets(catalog, previous, () => keeps, selection.filter)
          : resolveSelection(catalog, selection, presetCount(durationSeconds, spec.presetSeconds));
        if (!presets) throw new RenderError('render_failed', 'No presets left to use');
        previous = presets;
        // It is written once, and then again with its index at the start.
        const needed = maxVideoBytes(spec, durationSeconds) * 2 + VIDEOS_KEEP_FREE_BYTES;
        if ((await this.#freeBytes()) < needed) throw new NoRoomError('No room to render this');
        const chosen = { presets, durationSeconds };
        // Or the end of the try before could count for this one.
        await settled();
        const mine = await this.#record(() => queue.startTry(render.id, this.#owner, chosen)).catch(
          (error: unknown) => {
            // Before the first try it can wait for its turn. After that, this is a failure.
            if (!(error instanceof LimitReachedError) || attempt === 1) throw error;
            throw new NoMoreTriesError(error.message);
          },
        );
        if (!mine) throw new Error('Lost the lease');
        this.#started = true;
        return presets.map((id) => this.#options.presetPath(catalog.get(id)?.path ?? ''));
      };
      try {
        const { maxDurationSeconds } = tierFor(render.credits);
        const input = { ...files, spec, choosePresets, maxDurationSeconds, onProgress };
        const result = await this.#options.render(input, job);
        // Or a picture that is still on its way could replace the cover.
        await settled();
        return result;
      } catch (error) {
        if (!(error instanceof RenderError) || attempt >= TRIES) throw error;
        const { id } = render;
        const reason = error.message;
        // The picture wasn't the problem.
        keeps = error instanceof CrashedError;
        if (keeps && !hasCrashed) {
          hasCrashed = true;
          // Also if it works then, or nobody would see that it happens more and more.
          log('the renderer crashed, trying again', { level: 'error', id, ...describe(error) });
          continue;
        }
        // Someone who asked for exact presets gets those or nothing.
        if (error.code !== 'bad_picture' || selection.mode === 'list') throw error;
        log('retrying with other presets', { id, reason });
      }
    }
  }
}

/** The picture for people to look at, unless it is gone already or isn't one. */
async function readFrame(path: string): Promise<string | undefined> {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  // The renderer can still change what is there, so everything goes by what was opened.
  const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > MAX_FRAME_BYTES) return undefined;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(stats.size), 0, stats.size, 0);
    return toFrame(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

/** In base64, if it can be a small JPEG. The renderer can write anything. */
function toFrame(bytes: Buffer): string | undefined {
  const isJpeg = bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
  return isJpeg && bytes.length <= MAX_FRAME_BYTES ? bytes.toString('base64') : undefined;
}

/** What a song or preset can't be blamed for. */
const OURS = new Set<FailureCode>(['internal', 'render_failed', 'timeout']);

function describe(error: unknown): Record<string, unknown> {
  return { error: String(error), cause: String((error as Error).cause ?? '') };
}

/**
 * There is room again once the files of a failed render are gone. Don't rely on this for more than what
 * to tell someone, since a tool's messages can come from the file it reads.
 */
function saysDiskIsFull(error: unknown): boolean {
  // GStreamer has words of its own for it.
  return /no space left on (the )?(device|resource)/i.test(String((error as Error).cause ?? ''));
}

function failureCode(error: unknown): FailureCode {
  if (error instanceof RenderError) return error.code;
  return error instanceof NoMoreTriesError ? 'busy' : 'internal';
}
