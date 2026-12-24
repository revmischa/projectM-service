import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { PresetCatalog } from '../presets/catalog.ts';
import { ServiceError } from '../service/errors.ts';
import { type Job, LimitReachedError, type Queue } from '../service/queue.ts';
import type { Store } from '../service/store.ts';
import type { LocalStorage } from '../storage/local.ts';
import { uploadKey, videoKey } from '../storage/storage.ts';

/** The longest video in the best quality is about 9 GB. */
const MAX_VIDEO_BYTES = 12 * 1024 ** 3;

const ownerSchema = z.string().regex(/^[\w-]{8,64}$/);
export const claimSchema = z.strictObject({ owner: ownerSchema, presets: z.string() });
export const trySchema = z.strictObject({
  owner: ownerSchema,
  presets: z.array(z.string()).min(1).max(1000),
  durationSeconds: z.number().positive(),
});
export const requeueSchema = z.strictObject({ owner: ownerSchema, countAttempt: z.boolean() });
export const failSchema = z.strictObject({
  owner: ownerSchema,
  failure: z.strictObject({ code: z.string().max(50), message: z.string().max(500) }),
});
const onlyOwner = z.strictObject({ owner: ownerSchema });

export interface WorkerRoutesOptions {
  queue: Queue;
  store: Store;
  storage: LocalStorage;
  catalog: PresetCatalog;
  /** Shared with the worker. */
  token: string;
  now?: () => number;
}

/** Knows when the worker on another machine was last heard of. */
export class RemoteWorker {
  #seenAt: number | null = null;

  seen(now: number): void {
    this.#seenAt = now;
  }

  /** Null if never since the start. */
  silentSeconds(now: number): number | null {
    return this.#seenAt === null ? null : Math.round((now - this.#seenAt) / 1000);
  }
}

/**
 * For a worker on another machine. It only calls us, so that machine needs no open port. Its
 * token is good for the queue, and for the files of the render it has at the moment.
 */
export function workerRoutes(options: WorkerRoutesOptions, worker = new RemoteWorker()) {
  const { queue, store, storage, catalog, token, now = Date.now } = options;
  const hash = (text: string) => createHash('sha256').update(text).digest();
  const expected = hash(`Bearer ${token}`);
  const app = new Hono();

  app.use('/worker/*', async (c, next) => {
    if (!timingSafeEqual(hash(c.req.header('authorization') ?? ''), expected)) {
      throw new ServiceError('unauthorized', 'Wrong worker token');
    }
    worker.seen(now());
    await next();
  });

  const limit = bodyLimit({ maxSize: 1024 * 1024 });
  const read = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> => {
    const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw new ServiceError('invalid_request', z.prettifyError(parsed.error));
    return parsed.data;
  };
  const id = (c: Context) => c.req.param('id') ?? '';
  /** The render, if this worker has it. */
  const owned = (c: Context) => {
    const render = store.renderOf(id(c), c.req.query('owner') ?? '');
    if (!render) throw new ServiceError('conflict', 'This render belongs to another worker now');
    return render;
  };

  app.post('/worker/claim', limit, async (c) => {
    const { owner, presets } = await read(c, claimSchema);
    if (presets !== catalog.version) {
      throw new ServiceError('conflict', 'The worker has other presets than the service');
    }
    const { job, tookOver = false } = await queue.claim(owner);
    return c.json({ job: job ? toJob(job) : null, tookOver });
  });
  app.get('/worker/owners', async (c) => c.json({ owners: await queue.activeOwners() }));
  app.post('/worker/renders/:id/renew', limit, async (c) => {
    const { owner } = await read(c, onlyOwner);
    return c.json({ mine: await queue.renew(id(c), owner) });
  });
  app.post('/worker/renders/:id/tries', limit, async (c) => {
    const { owner, ...chosen } = await read(c, trySchema);
    try {
      return c.json({ mine: await queue.startTry(id(c), owner, chosen) });
    } catch (error) {
      if (!(error instanceof LimitReachedError)) throw error;
      return c.json({ limit: error.message });
    }
  });
  app.post('/worker/renders/:id/finish', limit, async (c) => {
    const { owner } = await read(c, onlyOwner);
    if (!(await storage.exists(videoKey(id(c))))) {
      throw new ServiceError('upload_missing', 'PUT the video first');
    }
    return c.json({ mine: await queue.finish(id(c), owner) });
  });
  app.post('/worker/renders/:id/requeue', limit, async (c) => {
    const { owner, countAttempt } = await read(c, requeueSchema);
    return c.json({ mine: await queue.requeue(id(c), owner, { countAttempt }) });
  });
  app.post('/worker/renders/:id/fail', limit, async (c) => {
    const { owner, failure } = await read(c, failSchema);
    return c.json({ mine: await queue.fail(id(c), owner, failure) });
  });
  app.get('/worker/renders/:id/upload', async (c) => {
    const path = storage.path(uploadKey(owned(c).uploadId));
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
    await storage.receive(videoKey(owned(c).id), body, size);
    return c.body(null, 204);
  });
  return app;
}

/** Leaves out whose it is. */
function toJob({ id, uploadId, spec, selection, credits, attempts }: Job): Job {
  return { id, uploadId, spec, selection, credits, attempts };
}
