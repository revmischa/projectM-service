import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Log } from '../log.ts';
import { folderSize } from '../render/size.ts';
import { maxVideoBytes } from '../render/spec.ts';
import type { Storage } from '../storage/storage.ts';
import { uploadKey, videoKey } from '../storage/storage.ts';
import { RenderBudget } from './budget.ts';
import type { Progress } from './progress.ts';
import { lockOf, type Render, type RenderFailure, type Store } from './store.ts';
import { TROUBLES } from './troubles.ts';

/** How often a render is started when the process dies halfway, or Docker fails. */
export const MAX_ATTEMPTS = 2;
/** A worker that hasn't renewed its lease for this long is taken to be dead. */
export const LEASE_MS = 60_000;

/** How long the disk gets to say how much is free, which takes a working one no time. */
const DISK_MS = 10_000;
const HOUR_MS = 60 * 60_000;

/** What a worker needs to know about a render. Not whose it is. */
export type Job = Pick<Render, 'id' | 'uploadId' | 'spec' | 'selection' | 'credits' | 'attempts'>;

/**
 * A worker's side of the service. `owner` is the worker's own random name. What returns a
 * boolean says whether the render still belonged to that worker, and does nothing if not.
 */
export interface Queue {
  /**
   * The next render, if there is one. `tookOver` means that another worker is gone, and may
   * have left files and containers. Then there is no job yet, so that those can go first.
   */
  claim(owner: string): Promise<{ job?: Job | undefined; tookOver?: boolean }>;
  /** Has to be called more often than once per lease. Can say how far it is. */
  renew(id: string, owner: string, progress?: Progress): Promise<boolean>;
  /** Copies the song to a local file. */
  fetchUpload(job: Job, owner: string, path: string, signal: AbortSignal): Promise<void>;
  /**
   * Called before each time it is rendered. Throws a LimitReachedError if that is too often, and a
   * NoRoomError if the video might not fit where it has to go.
   */
  startTry(
    id: string,
    owner: string,
    chosen: { presets: string[]; durationSeconds: number },
  ): Promise<boolean>;
  /** Hands over the video. May take the file away, but only once it worked. */
  storeVideo(id: string, owner: string, path: string, signal: AbortSignal): Promise<void>;
  finish(id: string, owner: string): Promise<boolean>;
  /** Puts it back. An attempt that was only interrupted doesn't count. */
  requeue(id: string, owner: string, options: { countAttempt: boolean }): Promise<boolean>;
  /** Gives the credits back. What people get to read is up to the service. */
  fail(id: string, owner: string, code: FailureCode): Promise<boolean>;
  activeOwners(): Promise<string[]>;
}

/** The service said no. Asking again gets the same answer. */
export class RefusedError extends Error {
  override name = 'RefusedError';
}

/** No answer, or one that may be different in a moment. */
export class UnreachableError extends Error {
  override name = 'UnreachableError';
}

/** Our limit was reached before this could be rendered. The message is for people. */
export class LimitReachedError extends Error {
  override name = 'LimitReachedError';
}

/** The disk of the worker or of the service has no room for this video. */
export class NoRoomError extends Error {
  override name = 'NoRoomError';
}

/**
 * How often a video is written to the service's disk. Rendering writes it once, and then again with its
 * index at the start. From another machine, it arrives once.
 */
export type Copies = 1 | 2;

/** More than one render has, with a preset every few seconds. */
const MAX_WORK_FILES = 5000;

/** How much there is of a video that is made here. With its song, which is small next to a video. */
export const writtenIn = (workDir: string, owner: string): Promise<number> =>
  folderSize(join(workDir, owner), MAX_WORK_FILES).then(({ bytes }) => bytes);

/** What the videos that are being made may still take. `written` is how much of one there is. */
export async function reservedBytes(
  store: Store,
  now: number,
  copies: Copies,
  written: (render: { owner: string; video: string }) => Promise<number>,
): Promise<number> {
  const left = (await store.rendering(now)).map(async (render) => {
    const most = maxVideoBytes(render.spec, render.seconds) * copies;
    return Math.max(0, most - (await written(render)));
  });
  return (await Promise.all(left)).reduce((sum, bytes) => sum + bytes, 0);
}

export const FAILURES = {
  bad_audio: 'We could not find any audio in that file',
  slow_audio: 'We could not read that file in time. Try another one',
  audio_too_long: 'The audio is too long for this kind of video',
  bad_picture: 'These presets came out black, white or frozen. Try others',
  timeout: 'This took too long. Try another file, other presets or a lower quality',
  render_failed: 'Rendering failed. Bought credits were returned, please try again',
  no_room:
    'We have no room for a video of this size right now. Bought credits were returned. Try again later, or a lower quality',
  /** It came out badly, and our limits don't allow another try. */
  busy: "This came out black, white or frozen, and we can't try other presets now.",
  internal: 'Something went wrong on our side. Bought credits were returned, please try again',
} as const;
export type FailureCode = keyof typeof FAILURES;
const internalError: RenderFailure = { code: 'internal', message: FAILURES.internal };

export interface LocalQueueOptions {
  store: Store;
  storage: Storage;
  copies: Copies;
  budget?: RenderBudget;
  leaseMs?: number;
  diskMs?: number;
  log?: Log;
  now?: () => number;
}

/** The queue in our own database, with our own clock and limits. */
export class LocalQueue implements Queue {
  readonly #store: Store;
  readonly #storage: Storage;
  readonly #copies: Copies;
  readonly #budget: RenderBudget;
  readonly #leaseMs: number;
  readonly #diskMs: number;
  readonly #log: NonNullable<LocalQueueOptions['log']>;
  readonly #now: () => number;

  constructor(options: LocalQueueOptions) {
    this.#store = options.store;
    this.#storage = options.storage;
    this.#copies = options.copies;
    this.#budget = options.budget ?? new RenderBudget(options.store);
    this.#leaseMs = options.leaseMs ?? LEASE_MS;
    this.#diskMs = options.diskMs ?? DISK_MS;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
  }

  /**
   * Throws if the disk doesn't answer, so that others get their turn. An answer that still comes after
   * that is ignored, or it could claim something that belongs to one of them by then.
   */
  async #hasRoom(videoBytes: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The disk does not answer')), this.#diskMs);
    });
    try {
      return await Promise.race([this.#storage.hasRoom(videoBytes), tooLong]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** With `alone`, there is no job while any worker has one. */
  async claim(owner: string, { alone = false } = {}) {
    const now = this.#now();
    const abandoned = await this.#store.releaseAbandoned(now, MAX_ATTEMPTS, internalError);
    for (const { id } of abandoned) this.#log(TROUBLES.workerGone, { level: 'error', id });
    if (abandoned.length > 0) return { tookOver: true };
    // An idle worker asks all the time, and the rest is more work.
    if ((await this.#store.queuedRenders()) === 0) return {};
    // What waits stays in the queue until there is room for it again.
    if ((await this.#budget.refusal(now)) || !(await this.#hasRoom(0))) return {};
    const leaseUntil = now + this.#leaseMs;
    const job = await this.#store.claimRender(owner, leaseUntil, { now, alone });
    if (job) {
      const { id, accountId, attempts, createdAt } = job;
      const seconds = Math.round((now - createdAt) / 1000);
      this.#log('render started', { id, accountId, attempts, secondsSinceQueued: seconds });
    }
    return { job };
  }

  /** With `maxMs`, not for longer than that. */
  async renew(
    id: string,
    owner: string,
    progress?: Progress,
    { maxMs = Number.POSITIVE_INFINITY } = {},
  ) {
    const now = this.#now();
    const claimedAfter = Math.max(0, now - maxMs);
    return this.#store.renewLease(id, owner, now + this.#leaseMs, {
      claimedAfter,
      progress: progress && { ...progress, saidAt: now },
    });
  }

  async fetchUpload({ uploadId }: Job, _owner: string, path: string) {
    await this.#storage.fetch(uploadKey(uploadId), path);
  }

  #tierOf = ({ spec, credits }: Render) => this.#budget.tierFor(spec, credits);

  /** Counts once for each `tryId`, for a worker that asks again since it didn't get our answer. */
  async startTry(
    id: string,
    owner: string,
    chosen: { presets: string[]; durationSeconds: number },
    tryId: string = randomUUID(),
  ) {
    const render = await this.#store.renderOf(id, owner);
    if (!render) return false;
    if (await this.#store.hasTry(id, tryId)) return true;
    // A worker only knows the limit for the kind of account.
    if (chosen.durationSeconds > this.#tierOf(render).maxDurationSeconds) {
      await this.fail(id, owner, 'audio_too_long');
      return false;
    }
    const most = maxVideoBytes(render.spec, chosen.durationSeconds) * this.#copies;
    if (!(await this.#hasRoom(most))) {
      throw new NoRoomError('The service has no room for this video');
    }
    return this.#store.transaction(async () => {
      const now = this.#now();
      await this.#store.lock([lockOf.renders], now);
      if (await this.#store.hasTry(id, tryId)) return true;
      const refusal = await this.#budget.refusal(now, { isFetched: true });
      if (refusal) throw new LimitReachedError(refusal);
      return this.#store.startTry(id, owner, chosen, now, tryId);
    });
  }

  /** One that lost the render keeps its file. */
  async storeVideo(id: string, owner: string, path: string) {
    const video = (await this.#store.renderOf(id, owner))?.video;
    if (video) await this.#storage.store(videoKey(video), path);
  }

  /** The video has to be in its place already. `video` is the name of one that was looked at. */
  async finish(id: string, owner: string, video?: string) {
    video ??= (await this.#store.renderOf(id, owner))?.video ?? undefined;
    if (!video) return false;
    const bytes = await this.#storage.size(videoKey(video));
    const now = this.#now();
    const render = await this.#store.transaction(async () => {
      const render = await this.#store.renderOf(id, owner);
      if (!render) return undefined;
      const expiresAt = now + this.#tierOf(render).keepVideoMs;
      const isFinished = await this.#store.finishRender(id, owner, {
        video,
        now,
        expiresAt,
        bytes,
      });
      return isFinished ? render : undefined;
    });
    if (!render) return false;
    const { accountId, credits, spec, durationSeconds, attempts, createdAt } = render;
    this.#log('render finished', {
      ...{ id, accountId, credits, quality: spec.quality, fps: spec.fps, durationSeconds },
      ...{ bytes, attempts, secondsSinceQueued: Math.round((now - createdAt) / 1000) },
    });
    return true;
  }

  async requeue(id: string, owner: string, options: { countAttempt: boolean }) {
    const isDone = await this.#store.requeueRender(id, owner, options);
    if (isDone) this.#log('render put back in the queue', { id, ...options });
    return isDone;
  }

  async fail(id: string, owner: string, code: FailureCode) {
    const render = await this.#store.renderOf(id, owner);
    if (!render) return false;
    const now = this.#now();
    const refusal = code === 'busy' ? await this.#budget.refusal(now, { isFetched: true }) : null;
    const until = code === 'busy' ? ` ${refusal ?? 'Try again later'}` : '';
    const failure = { code, message: FAILURES[code] + until };
    const { accountId, credits, attempts } = render;
    const isFirstSlow =
      code === 'slow_audio' && !(await this.#store.hasSlowSong(accountId, now - HOUR_MS));
    const isDone = await this.#store.failRender(render, owner, failure, now);
    if (isDone && isFirstSlow) this.#log(TROUBLES.slowSong, { level: 'error', id, accountId });
    if (isDone) this.#log(TROUBLES.gaveUp, { id, accountId, credits, attempts, code });
    return isDone;
  }

  async activeOwners() {
    return this.#store.activeOwners(this.#now());
  }
}
