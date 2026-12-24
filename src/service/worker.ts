import { randomUUID } from 'node:crypto';
import { mkdir, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PresetCatalog } from '../presets/catalog.ts';
import { removeTree } from '../render/remove.ts';
import { RenderError, type RenderInput, type RenderResult } from '../render/render.ts';
import { SandboxBrokenError, type SandboxJob } from '../render/sandbox.ts';
import { presetCount } from '../render/spec.ts';
import { type Storage, uploadKey, videoKey } from '../storage/storage.ts';
import { RenderBudget } from './budget.ts';
import { replacePresets, resolveSelection } from './selection.ts';
import type { Render, RenderFailure, Store } from './store.ts';
import { tierFor } from './tiers.ts';

/** How often a video that came out black or frozen is tried with other presets. */
const PICTURE_TRIES = 3;
/** How often a render is started when the process dies halfway, or Docker fails. */
const MAX_ATTEMPTS = 2;
/** A worker that hasn't renewed its lease for this long is taken to be dead. */
const LEASE_MS = 60_000;
/** Time for everything between two sandbox commands, or between two looks at the queue. */
const SLACK_MS = 2 * 60_000;
/**
 * Nothing is rendered below this. Uploads stop at 5 GB, so that what is left is for videos and the
 * database.
 */
const KEEP_FREE_BYTES = 1e9;
/** How often to try writing down a result while the database is locked. */
const RECORD_TRIES = 5;

export interface WorkerOptions {
  store: Store;
  storage: Storage;
  catalog: PresetCatalog;
  render: (input: RenderInput, job: SandboxJob) => Promise<RenderResult>;
  presetPath: (relative: string) => string;
  /** Has a folder for each worker that is rendering. */
  workDir: string;
  /** Throws if rendering can't work at the moment. */
  checkSandbox?: () => Promise<void>;
  /** Stops containers that a dead worker left behind. */
  killOwned?: (owner: string) => Promise<void>;
  budget?: RenderBudget;
  /** Room on the disk that has `workDir`. */
  freeBytes?: () => Promise<number>;
  leaseMs?: number;
  slackMs?: number;
  log: (message: string, details: Record<string, unknown>) => void;
  now?: () => number;
}

class DiskFullError extends Error {
  override name = 'DiskFullError';
}

/** Our limit was reached before this could be rendered. The message is for people. */
class LimitReachedError extends Error {
  override name = 'LimitReachedError';
  readonly isRetry: boolean;

  constructor(message: string, { isRetry }: { isRetry: boolean }) {
    super(message);
    this.isRetry = isRetry;
  }
}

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
  readonly #budget: RenderBudget;
  /** When it should have made progress by. In the past until the first look at the queue. */
  #deadline = Number.NEGATIVE_INFINITY;
  /** Files or containers of a dead worker may be around, or of this one after Docker failed. */
  #leftovers = true;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#leaseMs = options.leaseMs ?? LEASE_MS;
    this.#budget = options.budget ?? new RenderBudget(options.store);
  }

  /** False if it is stuck, or if nothing has worked for a while, or yet. */
  healthy(): boolean {
    return this.#now() <= this.#deadline;
  }

  #allow(ms: number): void {
    this.#deadline = this.#now() + ms + (this.#options.slackMs ?? SLACK_MS);
  }

  /** Works until the signal fires, and then puts back what it was doing. */
  async run(stopping: AbortSignal, pollMs = 1000): Promise<void> {
    // Starts with the check, so that a copy without a working Docker never looks healthy.
    let failed = true;
    while (!stopping.aborted) {
      let worked = false;
      try {
        if (failed) await this.#options.checkSandbox?.();
        worked = await this.runOnce(stopping);
        failed = false;
        this.#allow(0);
      } catch (error) {
        failed = true;
        this.#options.log('worker failed, trying again', describe(error));
      }
      if (worked) continue;
      await sleep(failed ? pollMs * 10 : pollMs, undefined, { signal: stopping }).catch(() => {});
    }
  }

  /**
   * Returns false if there was nothing to do. Throws if something is wrong that
   * would hit the next render as well.
   */
  async runOnce(stopping: AbortSignal = new AbortController().signal): Promise<boolean> {
    const { store, log } = this.#options;
    for (const { id } of store.releaseAbandoned(this.#now(), MAX_ATTEMPTS, internalError)) {
      log('took over a render', { id });
      this.#leftovers = true;
    }
    if (this.#leftovers) await this.#removeLeftovers();
    if ((await this.#freeBytes()) < KEEP_FREE_BYTES) throw new DiskFullError('The disk is full');
    if (stopping.aborted) return false;
    // What waits stays in the queue until there is room for it again.
    if (this.#budget.refusal(this.#now())) return false;

    const render = store.claimRender(this.#owner, this.#now() + this.#leaseMs);
    if (!render) return false;
    const lost = new AbortController();
    const renewing = setInterval(() => {
      try {
        if (!this.#renew(render)) lost.abort();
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
    return (await this.#freeBytes().catch(() => Number.POSITIVE_INFINITY)) < KEEP_FREE_BYTES;
  }

  #renew({ id }: Render): boolean {
    return this.#options.store.renewLease(id, this.#owner, this.#now() + this.#leaseMs);
  }

  async #work(render: Render, stopping: AbortSignal, signal: AbortSignal): Promise<void> {
    const { store, log } = this.#options;
    const { id } = render;
    /** Something that would hit the next render as well. */
    let trouble: unknown;
    let record: () => boolean;
    try {
      const result = await this.#render(render, signal);
      const now = this.#now();
      const expiresAt = now + tierFor(render.credits).keepVideoMs;
      record = () => store.finishRender(id, this.#owner, now, expiresAt);
      log('render done', { id, ...result });
    } catch (error) {
      const broken = error instanceof SandboxBrokenError;
      const full = await this.#isDiskFull(error);
      if (broken || full) trouble = error;
      const waits = error instanceof LimitReachedError && !error.isRetry;
      if (stopping.aborted) {
        log('render put back', { id });
        record = () => store.requeueRender(id, this.#owner, { countAttempt: false });
      } else if (full || waits) {
        log('render put back', { id, ...describe(error) });
        record = () => store.requeueRender(id, this.#owner, { countAttempt: false });
      } else if (broken && render.attempts < MAX_ATTEMPTS) {
        log('render put back', { id, ...describe(error) });
        record = () => store.requeueRender(id, this.#owner, { countAttempt: true });
      } else {
        const failure = failureFor(error);
        log('render failed', { id, code: failure.code, ...describe(error) });
        record = () => store.failRender(render, this.#owner, failure, this.#now());
      }
    }
    if (!(await this.#record(record))) log('render belongs to another worker now', { id });
    if (trouble && !stopping.aborted) throw trouble;
  }

  /**
   * Minutes of work shouldn't be lost because the database was locked for a few
   * seconds. If it stays locked, the lease runs out and the render is started over.
   */
  async #record<T>(write: () => T): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return write();
      } catch (error) {
        if (attempt >= RECORD_TRIES || error instanceof LimitReachedError) throw error;
        this.#options.log('could not write to the database', describe(error));
        await sleep(1000);
      }
    }
  }

  /**
   * A worker that is gone leaves its folder, and maybe a container that still
   * writes to it. The folder goes last, so a failure is tried again.
   */
  async #removeLeftovers(): Promise<void> {
    const { store, workDir, killOwned } = this.#options;
    await mkdir(workDir, { recursive: true });
    // In this order: a worker has its render before it makes a folder.
    const owners = await readdir(workDir);
    const active = new Set(store.activeOwners(this.#now()));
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

  async #render(render: Render, signal: AbortSignal): Promise<RenderResult> {
    const { storage, workDir } = this.#options;
    const work = join(workDir, this.#owner);
    await mkdir(work, { recursive: true });
    try {
      const audioPath = join(work, 'upload');
      const outputPath = join(work, 'video.mp4');
      await storage.fetch(uploadKey(render.uploadId), audioPath);
      const job = { owner: this.#owner, signal, allow: (ms: number) => this.#allow(ms) };
      const result = await this.#renderWithRetries(render, { audioPath, outputPath }, job);
      if (!(await this.#record(() => this.#renew(render)))) throw new Error('Lost the lease');
      await storage.store(videoKey(render.id), outputPath);
      return result;
    } catch (error) {
      // A container may still be running. Then the folder stays, for `#removeLeftovers`.
      this.#leftovers = error instanceof SandboxBrokenError;
      throw error;
    } finally {
      if (!this.#leftovers) await removeTree(work);
    }
  }

  async #renderWithRetries(
    render: Render,
    files: { audioPath: string; outputPath: string },
    job: SandboxJob,
  ): Promise<RenderResult> {
    const { catalog, store } = this.#options;
    const { spec, selection } = render;
    let previous: string[] | null = null;

    for (let attempt = 1; ; attempt++) {
      const choosePresets = async (durationSeconds: number) => {
        const presets: string[] | null = previous
          ? replacePresets(catalog, previous, () => false, selection.filter)
          : resolveSelection(catalog, selection, presetCount(durationSeconds, spec.presetSeconds));
        if (!presets) throw new RenderError('render_failed', 'No presets left to use');
        previous = presets;
        const chosen = { presets, durationSeconds };
        const mine = await this.#record(() =>
          store.transaction(() => {
            const now = this.#now();
            const refusal = this.#budget.refusal(now);
            if (refusal) throw new LimitReachedError(refusal, { isRetry: attempt > 1 });
            return store.startTry(render.id, this.#owner, chosen, now);
          }),
        );
        if (!mine) throw new Error('Lost the lease');
        return presets.map((id) => this.#options.presetPath(catalog.get(id)?.path ?? ''));
      };
      try {
        const { maxDurationSeconds } = tierFor(render.credits);
        return await this.#options.render(
          { ...files, spec, choosePresets, maxDurationSeconds },
          job,
        );
      } catch (error) {
        const badPicture = error instanceof RenderError && error.code === 'bad_picture';
        // Someone who asked for exact presets gets those or nothing.
        if (!badPicture || selection.mode === 'list' || attempt >= PICTURE_TRIES) throw error;
        this.#options.log('retrying with other presets', { id: render.id, reason: error.message });
      }
    }
  }
}

function describe(error: unknown): Record<string, unknown> {
  return { error: String(error), cause: String((error as Error).cause ?? '') };
}

/** What the person who asked for the video gets to know. */
function failureFor(error: unknown): RenderFailure {
  if (error instanceof RenderError) return { code: error.code, message: messages[error.code] };
  if (error instanceof LimitReachedError) {
    const message = `This came out black, white or frozen, and we can't try other presets now. ${error.message}`;
    return { code: 'busy', message };
  }
  return internalError;
}

const internalError = {
  code: 'internal',
  message: 'Something went wrong on our side. Any credits were returned, please try again',
};

const messages: Record<RenderError['code'], string> = {
  bad_audio: 'We could not find any audio in that file',
  audio_too_long: 'The audio is too long for this kind of video',
  bad_picture: 'These presets came out black, white or frozen. Try others',
  timeout: 'This took too long. Try another file, other presets or a lower quality',
  render_failed: 'Rendering failed. Any credits were returned, please try again',
};
