import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { type Log, logLineSchema, withoutDetails } from '../log.ts';
import type { PresetCatalog } from '../presets/catalog.ts';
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
import { NO_ROOM, PROTOCOL } from '../service/remote-queue.ts';
import type { Store } from '../service/store.ts';
import type { LocalStorage } from '../storage/local.ts';
import { pendingVideoKey, uploadKey, videoKey } from '../storage/storage.ts';

/** The longest video in the best quality is about 9 GB. */
const MAX_VIDEO_BYTES = 12 * 1024 ** 3;
/** More than the longest render may take, with its uploads. */
const MAX_RENDER_MS = 24 * 60 * 60 * 1000;

const ownerSchema = z.string().regex(/^[\w-]{8,64}$/);
export const claimSchema = z.strictObject({
  owner: ownerSchema,
  presets: z.string(),
  protocol: z.number(),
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
  storage: LocalStorage;
  catalog: PresetCatalog;
  /** Shared with the worker. */
  token: string;
  log: Log;
  now?: () => number;
}

const LOG_PATH = '/worker/log';
/** It may call many times a second. */
const SAVE_SEEN_MS = 5000;
const GONE_SECONDS = 120;

/** Knows when the worker on another machine was last heard of, by any copy of the service. */
export class RemoteWorker {
  readonly #store: Store;
  #savedAt = Number.NEGATIVE_INFINITY;

  constructor(store: Store) {
    this.#store = store;
  }

  async seen(now: number): Promise<void> {
    if (now - this.#savedAt < SAVE_SEEN_MS) return;
    await this.#store.saveWorkerSeen('remote', now);
    this.#savedAt = now;
  }

  /** It asks for work every few seconds, and says that it still works while it renders. */
  async isGone(now: number): Promise<boolean> {
    const seconds = await this.silentSeconds(now);
    return seconds === null || seconds > GONE_SECONDS;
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
 * token is good for the queue, one render at a time, and for the files of that render.
 */
export function workerRoutes(
  options: WorkerRoutesOptions,
  worker = new RemoteWorker(options.store),
) {
  const { queue, store, storage, catalog, token, log, now = Date.now } = options;
  const isWorker = hasToken(token);
  const app = new Hono();

  app.use('/worker/*', async (c, next) => {
    if (!isWorker(c)) throw new ServiceError('unauthorized', 'Wrong worker token');
    // One that can't render still says so in its log, and that is no sign of life.
    if (c.req.path !== LOG_PATH) await worker.seen(now());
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
  const owned = async (c: Context) => {
    const render = await store.renderOf(id(c), c.req.query('owner') ?? '');
    if (!render) throw new ServiceError('conflict', 'This render belongs to another worker now');
    return render;
  };

  app.post('/worker/claim', limit, async (c) => {
    const { owner, presets, protocol } = await read(c, claimSchema);
    if (protocol !== PROTOCOL) {
      throw new ServiceError('conflict', 'The worker runs another version than the service');
    }
    if (presets !== catalog.version) {
      throw new ServiceError('conflict', 'The worker has other presets than the service');
    }
    return inTurn(async () => {
      if ((await queue.activeOwners()).length > 0) return c.json({ job: null, tookOver: false });
      const { job, tookOver = false } = await queue.claim(owner, { alone: true });
      return c.json({ job: job ? toJob(job) : null, tookOver });
    });
  });
  app.get('/worker/owners', async (c) => c.json({ owners: await queue.activeOwners() }));
  app.post('/worker/renders/:id/renew', limit, async (c) => {
    const { owner, progress } = await read(c, renewSchema);
    return c.json({ mine: await queue.renew(id(c), owner, progress, { maxMs: MAX_RENDER_MS }) });
  });
  app.post('/worker/renders/:id/tries', limit, async (c) => {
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
  app.post('/worker/renders/:id/finish', limit, async (c) => {
    const { owner } = await read(c, onlyOwner);
    const pending = pendingVideoKey(id(c), owner);
    const isPending = await isVideo(storage.path(pending));
    const render = await store.renderOf(id(c), owner);
    if (!render) return c.json({ mine: false });
    if (!render.presets) throw new ServiceError('conflict', 'This was never rendered');
    const video = videoKey(render.id);
    if (isPending) await storage.rename(pending, video);
    // Saving can fail after that. Then the worker asks again, and the video is in its place already.
    else if (!(await isVideo(storage.path(video)))) {
      throw new ServiceError('upload_missing', 'PUT the video first');
    }
    return c.json({ mine: await queue.finish(render.id, owner) });
  });
  app.post('/worker/renders/:id/requeue', limit, async (c) => {
    const { owner, countAttempt } = await read(c, requeueSchema);
    return c.json({ mine: await queue.requeue(id(c), owner, { countAttempt }) });
  });
  app.post('/worker/renders/:id/fail', limit, async (c) => {
    const { owner, code } = await read(c, failSchema);
    return c.json({ mine: await queue.fail(id(c), owner, code) });
  });
  app.post(LOG_PATH, limit, async (c) => {
    const { lines } = await read(c, logSchema);
    // They have nothing to do with this request.
    withoutDetails(() => logForWorker(log, lines));
    return c.json({});
  });
  app.get('/worker/renders/:id/upload', async (c) => {
    const path = storage.path(uploadKey((await owned(c)).uploadId));
    const { size } = await stat(path);
    const headers = { 'content-length': String(size), 'cache-control': 'no-store' };
    return c.body(
      Readable.toWeb(createReadStream(path)) as globalThis.ReadableStream,
      200,
      headers,
    );
  });
  app.put('/worker/renders/:id/video', async (c) => {
    const size = Number(c.req.header('content-length'));
    if (!(size > 0 && size <= MAX_VIDEO_BYTES) || !c.req.raw.body) {
      throw new ServiceError('invalid_request', 'Send the video, with its size');
    }
    const body = c.req.raw.body as ReadableStream<Uint8Array>;
    const key = pendingVideoKey((await owned(c)).id, c.req.query('owner') ?? '');
    try {
      await storage.receive(key, body, size);
    } catch (error) {
      const code = error instanceof ServiceError ? error.code : undefined;
      // It tries again for a while, and doesn't make the video again if that never helps.
      if (code === 'busy') return c.text('No room for this video', NO_ROOM);
      if (code !== 'conflict') throw error;
      // The connection broke, and we haven't noticed yet.
      throw new ServiceError('busy', 'Still receiving this video. Try again in a moment');
    }
    // It may have lost the render in the meantime.
    await owned(c);
    return c.body(null, 204);
  });
  return app;
}

/** A look at the start. Whether it is a good one is checked where it was made. */
async function isVideo(path: string): Promise<boolean> {
  const file = await open(path).catch(() => null);
  if (!file) return false;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(8), 0, 8, 0);
    return bytesRead === 8 && buffer.toString('latin1', 4) === 'ftyp';
  } finally {
    await file.close();
  }
}

/** Leaves out whose it is. */
function toJob({ id, uploadId, spec, selection, credits, attempts }: Job): Job {
  return { id, uploadId, spec, selection, credits, attempts };
}
