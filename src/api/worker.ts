import { createHash, timingSafeEqual } from 'node:crypto';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { type Log, logLineSchema, withoutDetails } from '../log.ts';
import type { PresetCatalog } from '../presets/catalog.ts';
import { type DoorbellLogin, LOOK_ANYWAY_MS } from '../service/doorbell.ts';
import { ServiceError } from '../service/errors.ts';
import { logForWorker, MOST_AT_ONCE } from '../service/log-sender.ts';
import { MAX_FRAME_CHARS } from '../service/progress.ts';
import {
  FAILURES,
  type FailureCode,
  type Job,
  LimitReachedError,
  type LocalQueue,
  NoRoomError,
} from '../service/queue.ts';
import { PROTOCOL, STORE_MS } from '../service/remote-queue.ts';
import type { Store } from '../service/store.ts';
import { type Storage, uploadKey, videoKey } from '../storage/storage.ts';

/** The longest video in the best quality is about 9 GB. */
const MAX_VIDEO_BYTES = 12 * 1024 ** 3;
/** More than the longest render may take, with its uploads. */
const MAX_RENDER_MS = 24 * 60 * 60 * 1000;

const ownerSchema = z.string().regex(/^[\w-]{8,64}$/);
export const claimSchema = z.strictObject({
  owner: ownerSchema,
  presets: z.string(),
  protocol: z.number(),
  /** Where this worker calls. One of another version may not say. */
  service: z.string().max(1000).optional(),
  /** The one other host that it takes links to. */
  files: z.string().max(1000).optional(),
});
export const trySchema = z.strictObject({
  owner: ownerSchema,
  tryId: z.uuid(),
  presets: z.array(z.string()).min(1).max(1000),
  durationSeconds: z.number().positive(),
});
export const requeueSchema = z.strictObject({ owner: ownerSchema, countAttempt: z.boolean() });
export const failSchema = z.strictObject({
  owner: ownerSchema,
  code: z.enum(Object.keys(FAILURES) as [FailureCode, ...FailureCode[]]),
});
const onlyOwner = z.strictObject({ owner: ownerSchema });
/** A video that is about to be sent. */
export const transferSchema = z.strictObject({
  owner: ownerSchema,
  /** Of the same transfer, if its links no longer work. */
  id: z.string().max(1000).optional(),
  bytes: z.number().int().min(1).max(MAX_VIDEO_BYTES),
});
/** One that was sent. */
export const sentSchema = z.strictObject({
  owner: ownerSchema,
  id: z.string().max(1000),
  etags: z.array(z.string().max(100)).min(1).max(10_000),
});
export const renewSchema = z.strictObject({
  owner: ownerSchema,
  progress: z
    .strictObject({
      seconds: z.number().nonnegative(),
      frame: z.base64().max(MAX_FRAME_CHARS).optional(),
    })
    .optional(),
});

/** One more for what was lost. */
export const logSchema = z.strictObject({ lines: z.array(logLineSchema).max(MOST_AT_ONCE + 1) });

export interface WorkerRoutesOptions {
  queue: LocalQueue;
  store: Store;
  storage: Storage;
  catalog: PresetCatalog;
  /** Shared with the worker. */
  token: string;
  log: Log;
  /** Where the links to files lead. */
  filesUrl: string;
  /** For the worker to listen for new work. */
  doorbell?: () => Promise<DoorbellLogin>;
  now?: () => number;
}

const LOG_PATH = '/v1/back/worker/log';
const DOORBELL_PATH = '/v1/back/worker/doorbell';
/** It may call many times a second. */
const SAVE_SEEN_MS = 5000;
const GONE_SECONDS = 120;
/** For one that listens, and has nothing to do. */
const GONE_IDLE_SECONDS = LOOK_ANYWAY_MS / 1000 + GONE_SECONDS;

/** Knows when the worker on another machine was last heard of, by any copy of the service. */
export class RemoteWorker {
  readonly #store: Store;
  readonly #listens: boolean;
  #savedAt = Number.NEGATIVE_INFINITY;

  /** With `listens`, it is told about new videos and rarely asks. */
  constructor(store: Store, { listens = false } = {}) {
    this.#store = store;
    this.#listens = listens;
  }

  async seen(now: number): Promise<void> {
    if (now - this.#savedAt < SAVE_SEEN_MS) return;
    await this.#store.saveWorkerSeen('remote', now);
    this.#savedAt = now;
  }

  /**
   * Whether nobody works on what there is to do. The worker asks for work every few seconds, and says that it
   * still works while it renders. One that listens is only late once a video has waited for it.
   */
  async isGone(now: number): Promise<boolean> {
    const seconds = await this.silentSeconds(now);
    if (seconds === null) return true;
    if (seconds <= GONE_SECONDS) return false;
    if (!this.#listens || seconds > GONE_IDLE_SECONDS) return true;
    const queuedAt = await this.#store.oldestQueued();
    if (queuedAt !== null) return now - queuedAt > GONE_SECONDS * 1000;
    // It may have taken the last one just now.
    return ((await this.silentSeconds(now)) ?? 0) > GONE_SECONDS;
  }

  /** Null if never. */
  async silentSeconds(now: number): Promise<number | null> {
    const seenAt = await this.#store.workerSeenAt('remote');
    return seenAt === null ? null : Math.max(0, Math.round((now - seenAt) / 1000));
  }
}

/** Whether a request comes with this token. */
export function hasToken(token: string) {
  const hash = (text: string) => createHash('sha256').update(text).digest();
  const expected = hash(`Bearer ${token}`);
  return (c: Context) => timingSafeEqual(hash(c.req.header('authorization') ?? ''), expected);
}

/**
 * For one worker on another machine. It only calls us, so that machine needs no open port. Its
 * token is good for the queue, one render at a time, and for links to the files of that render.
 */
export function workerRoutes(
  options: WorkerRoutesOptions,
  worker = new RemoteWorker(options.store),
) {
  const {
    queue,
    store,
    storage,
    catalog,
    token,
    log,
    filesUrl,
    doorbell,
    now = Date.now,
  } = options;
  const isWorker = hasToken(token);
  const app = new Hono();

  app.use('/v1/back/worker/*', async (c, next) => {
    if (!isWorker(c)) throw new ServiceError('unauthorized', 'Wrong worker token');
    // One that can't render still says so in its log and listens, and that is no sign of life.
    if (![LOG_PATH, DOORBELL_PATH].includes(c.req.path)) await worker.seen(now());
    await next();
  });

  /**
   * One at a time, since claims and tries look at something, wait for the disk, and then change it.
   * The queue only waits so long for the disk, so each turn ends.
   */
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(work);
    last = done.catch(() => {});
    return done;
  };

  const limit = bodyLimit({ maxSize: 1024 * 1024 });
  const read = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> => {
    const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw new ServiceError('invalid_request', z.prettifyError(parsed.error));
    return parsed.data;
  };
  const id = (c: Context) => c.req.param('id') ?? '';
  /** The render, if this worker has it. */
  const owned = async (c: Context, owner: string) => {
    const render = await store.renderOf(id(c), owner);
    if (!render) throw new ServiceError('conflict', 'This render belongs to another worker now');
    return render;
  };

  app.post('/v1/back/worker/claim', limit, async (c) => {
    const { owner, presets, protocol, service, files } = await read(c, claimSchema);
    if (protocol !== PROTOCOL) {
      throw new ServiceError('conflict', 'The worker runs another version than the service');
    }
    if (presets !== catalog.version) {
      throw new ServiceError('conflict', 'The worker has other presets than the service');
    }
    // It would refuse the links to files, and every video would fail.
    const { origin } = new URL(filesUrl);
    if (origin !== service && origin !== files) {
      const message = `Links to files lead to ${origin}, so set FILES_URL of the worker to that`;
      throw new ServiceError('conflict', message);
    }
    return inTurn(async () => {
      if ((await queue.activeOwners()).length > 0) {
        return c.json({ job: null, tookOver: false, isBusy: true });
      }
      const { job, tookOver = false } = await queue.claim(owner, { alone: true });
      return c.json({ job: job ? toJob(job) : null, tookOver });
    });
  });
  app.post(DOORBELL_PATH, async (c) => c.json({ login: (await doorbell?.()) ?? null }));
  app.get('/v1/back/worker/owners', async (c) => c.json({ owners: await queue.activeOwners() }));
  app.post('/v1/back/worker/renders/:id/renew', limit, async (c) => {
    const { owner, progress } = await read(c, renewSchema);
    return c.json({ mine: await queue.renew(id(c), owner, progress, { maxMs: MAX_RENDER_MS }) });
  });
  app.post('/v1/back/worker/renders/:id/tries', limit, async (c) => {
    const { owner, tryId, ...chosen } = await read(c, trySchema);
    return inTurn(async () => {
      try {
        return c.json({ mine: await queue.startTry(id(c), owner, chosen, tryId) });
      } catch (error) {
        if (error instanceof NoRoomError) return c.json({ noRoom: true });
        if (!(error instanceof LimitReachedError)) throw error;
        return c.json({ limit: error.message });
      }
    });
  });
  app.post('/v1/back/worker/renders/:id/finish', limit, async (c) => {
    const { owner } = await read(c, onlyOwner);
    const render = await store.renderOf(id(c), owner);
    if (!render?.video) return c.json({ mine: false });
    if (!render.presets) throw new ServiceError('conflict', 'This was never rendered');
    if (!isVideo(await storage.start(videoKey(render.video), 8))) {
      throw new ServiceError('upload_missing', 'Send the video first');
    }
    return c.json({ mine: await queue.finish(render.id, owner, render.video) });
  });
  app.post('/v1/back/worker/renders/:id/requeue', limit, async (c) => {
    const { owner, countAttempt } = await read(c, requeueSchema);
    return c.json({ mine: await queue.requeue(id(c), owner, { countAttempt }) });
  });
  app.post('/v1/back/worker/renders/:id/fail', limit, async (c) => {
    const { owner, code } = await read(c, failSchema);
    return c.json({ mine: await queue.fail(id(c), owner, code) });
  });
  app.post(LOG_PATH, limit, async (c) => {
    const { lines } = await read(c, logSchema);
    // They have nothing to do with this request.
    withoutDetails(() => logForWorker(log, lines));
    return c.json({});
  });
  app.get('/v1/back/worker/renders/:id/upload', async (c) => {
    const { uploadId } = await owned(c, c.req.query('owner') ?? '');
    const expiresAt = now() + STORE_MS;
    return c.json({ url: await storage.sourceUrl(uploadKey(uploadId), { expiresAt }) });
  });
  /** Where the video of the render that this worker has goes. */
  const videoOf = async (c: Context, owner: string) => {
    const { video } = await owned(c, owner);
    if (!video) throw new ServiceError('conflict', 'This render has no place for a video');
    return videoKey(video);
  };
  app.post('/v1/back/worker/renders/:id/video', limit, async (c) => {
    const { owner, bytes, id } = await read(c, transferSchema);
    const key = await videoOf(c, owner);
    return c.json(
      await storage.startTransfer(key, { bytes, expiresAt: now() + STORE_MS, ...(id && { id }) }),
    );
  });
  app.post('/v1/back/worker/renders/:id/video/sent', limit, async (c) => {
    const { owner, id, etags } = await read(c, sentSchema);
    // Lost if the storage has forgotten the parts, and wants all of them again.
    const isLost = !(await storage.finishTransfer(await videoOf(c, owner), id, etags));
    return c.json({ isLost });
  });
  return app;
}

/** A look at the start. Whether it is a good one is checked where it was made. */
const isVideo = (start: Buffer) => start.toString('latin1', 4, 8) === 'ftyp';

/** Leaves out whose it is. */
function toJob({ id, uploadId, spec, selection, credits, attempts }: Job): Job {
  return { id, uploadId, spec, selection, credits, attempts };
}
