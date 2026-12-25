import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { listen } from '../../../src/api/listen.ts';
import { RemoteWorker, workerRoutes } from '../../../src/api/worker.ts';
import { RenderError } from '../../../src/render/render.ts';
import { RenderBudget, type RenderLimits } from '../../../src/service/budget.ts';
import { type Job, LocalQueue } from '../../../src/service/queue.ts';
import { RemoteQueue } from '../../../src/service/remote-queue.ts';
import { Worker } from '../../../src/service/worker.ts';
import { videoKey } from '../../../src/storage/storage.ts';
import { DAY, FREE_SPEC, harness, PAID_SPEC } from '../service/harness.ts';

const token = 'a-token-for-the-worker-of-40-characters!';
let h: Awaited<ReturnType<typeof harness>>;
let server: Server;
let url: string;
let worker: Worker;
let remote: RemoteWorker;
/** Stands in for a proxy or a bad connection. */
let answer: (
  request: Request,
  next: () => Promise<unknown>,
) => Response | undefined | Promise<Response | undefined>;
const logged: string[] = [];

async function start(limits: RenderLimits = {}) {
  h = await harness({ startingCredits: 100 });
  const now = () => h.clock.now;
  const budget = new RenderBudget(h.store, limits);
  const queue = new LocalQueue({ store: h.store, storage: h.storage, budget, now });
  const app = createApp({
    service: h.service,
    signIn: h.signIn,
    clientIp: () => 'x',
    log: () => {},
  });
  remote = new RemoteWorker();
  const options = { queue, store: h.store, storage: h.storage, catalog: h.catalog, token, now };
  app.route('/', workerRoutes(options, remote));
  answer = () => undefined;
  const between = async (request: Request, env: object) =>
    (await answer(request, async () => app.fetch(request, env))) ?? app.fetch(request, env);
  server = await listen(between as typeof app.fetch, { port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  worker = workerWith({ url, token, presets: h.catalog.version });
}

/** The start of a real one. */
const MP4 = '\0\0\0 ftypisom';
const renderMp4: typeof h.render = async (input) => {
  const result = await h.render(input);
  await writeFile(input.outputPath, MP4);
  return result;
};

function workerWith(options: { url: string; token: string; presets: string }, recordTries = 1) {
  return new Worker({
    ...{ queue: new RemoteQueue(options), catalog: h.catalog, render: renderMp4, recordTries },
    ...{ presetPath: (path) => path, workDir: join(h.dir, 'far-away') },
    log: (message, details) => logged.push(`${message} ${JSON.stringify(details)}`),
  });
}

beforeEach(() => {
  logged.length = 0;
  return start();
});
afterEach(async () => {
  server.closeAllConnections();
  server.close();
  await h.close();
});

async function ask(spec = FREE_SPEC) {
  const selection = { mode: 'random' as const, filter: {}, seed: 1 };
  const uploadId = await h.upload();
  return (await h.service.createRender(h.caller, { uploadId, spec, selection })).id;
}
const status = (id: string) => h.service.getRender(h.account, id);
const send = (path: string, init: RequestInit = {}) =>
  fetch(`${url}/worker/${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
  });
const post = (path: string, body: object) =>
  send(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

describe('a worker on another machine', () => {
  it('renders like one next to the database', async () => {
    const id = await ask();
    expect(await worker.runOnce()).toBe(true);
    expect(status(id)).toMatchObject({ status: 'done', durationSeconds: 90 });
    expect(status(id).presets).toHaveLength(3);
    expect(await h.storage.exists(videoKey(id))).toBe(true);
    expect(h.store.storedBytes()).toBe(MP4.length);
    expect(await worker.runOnce()).toBe(false);
    expect(remote.silentSeconds(h.clock.now + 5000)).toBe(5);
  });

  it('reports failures, which gives the credits back', async () => {
    const id = await ask(PAID_SPEC);
    h.renderer.beforeDecoding = () => {
      throw new RenderError('bad_audio', 'no audio');
    };
    await worker.runOnce();
    expect(status(id)).toMatchObject({ status: 'failed', error: { code: 'bad_audio' } });
    expect(h.store.account(h.account.id)?.credits).toBe(100);
  });

  it('puts back what it was doing when it is stopped', async () => {
    const id = await ask();
    const stopping = new AbortController();
    h.renderer.before = () => {
      stopping.abort();
      throw new Error('stopped');
    };
    await worker.runOnce(stopping.signal);
    expect(status(id)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('keeps to the limits of the service', async () => {
    server.close();
    await h.close();
    await start({ perDay: 1 });
    const id = await ask();
    h.renderer.before = () => {
      throw new RenderError('bad_picture', 'black');
    };
    await worker.runOnce();
    expect(h.rendered).toHaveLength(1);
    expect(status(id)).toMatchObject({ status: 'failed', error: { code: 'busy' } });
  });

  it('takes over from a worker that is gone', async () => {
    const id = await ask();
    await new RemoteQueue({ url, token, presets: h.catalog.version }).claim('worker-that-dies');
    expect(await worker.runOnce()).toBe(false);
    h.clock.now += DAY;
    expect(await worker.runOnce()).toBe(true);
    expect(status(id)).toMatchObject({ status: 'done', attempts: 2 });
  });

  it('tries a transfer again, and puts the render back if that never works', async () => {
    const id = await ask();
    const broken = { get: 1, put: 2 };
    answer = (request) => {
      if (request.url.includes('/upload') && broken.get-- > 0)
        return new Response('', { status: 502 });
      if (request.url.includes('/video') && broken.put-- > 0)
        return new Response('', { status: 503 });
      return undefined;
    };
    worker = workerWith({ url, token, presets: h.catalog.version }, 3);
    await worker.runOnce();
    expect(status(id).status).toBe('done');
    expect(h.rendered).toHaveLength(1);

    const second = await ask();
    broken.put = 100;
    await worker.runOnce();
    expect(status(second)).toMatchObject({ status: 'queued', attempts: 1 });
    await worker.runOnce();
    expect(status(second)).toMatchObject({ status: 'failed', error: { code: 'internal' } });
  }, 20_000);

  it('counts a try once when the answer to it got lost', async () => {
    await ask();
    let lost = 1;
    answer = async (request, next) => {
      if (!request.url.endsWith('/tries') || lost-- <= 0) return undefined;
      await next();
      return new Response('', { status: 502 });
    };
    worker = workerWith({ url, token, presets: h.catalog.version }, 3);
    await worker.runOnce();
    expect(h.store.triesSince(0)).toBe(1);
  });

  it('needs the token, and the same presets', async () => {
    const presets = h.catalog.version;
    await expect(workerWith({ url, token: 'wrong', presets }).runOnce()).rejects.toThrow('401');
    await expect(workerWith({ url, token, presets: 'others' }).runOnce()).rejects.toThrow(
      'other presets',
    );
    expect((await fetch(`${url}/worker/owners`)).status).toBe(401);
  });
});

describe('workerRoutes', () => {
  it('hands out only the files of the render a worker has', async () => {
    const id = await ask();
    const upload = (owner: string) => send(`renders/${id}/upload?owner=${owner}`);
    expect((await upload('')).status).toBe(409);
    const { job } = (await (
      await post('claim', { owner: 'worker-a', presets: h.catalog.version, protocol: 1 })
    ).json()) as { job: object };
    expect(job).not.toHaveProperty('accountId');
    expect(await (await upload('worker-a')).text()).toBe('song');
    expect((await upload('worker-b')).status).toBe(409);

    const video = (owner: string) =>
      send(`renders/${id}/video?owner=${owner}`, { method: 'PUT', body: MP4 });
    expect((await video('worker-b')).status).toBe(409);
    expect((await post(`renders/${id}/finish`, { owner: 'worker-a' })).status).toBe(409);
    expect((await video('worker-a')).status).toBe(204);
    const chosen = { tryId: randomUUID(), presets: ['x'], durationSeconds: 1 };
    await post(`renders/${id}/tries`, { owner: 'worker-a', ...chosen });
    expect(await (await post(`renders/${id}/finish`, { owner: 'worker-b' })).json()).toEqual({
      mine: false,
    });
    expect(await (await post(`renders/${id}/finish`, { owner: 'worker-a' })).json()).toEqual({
      mine: true,
    });
    expect((await upload('worker-a')).status).toBe(409);
  });

  it('refuses what makes no sense', async () => {
    expect((await post('claim', { owner: 'x' })).status).toBe(400);
    expect((await send('claim', { method: 'POST', body: 'nonsense' })).status).toBe(400);
    const id = await ask();
    await post('claim', { owner: 'worker-a', presets: h.catalog.version, protocol: 1 });
    const empty = await send(`renders/${id}/video?owner=worker-a`, { method: 'PUT' });
    expect(empty.status).toBe(400);
  });

  it('gives out one render at a time', async () => {
    await ask(PAID_SPEC);
    await ask(PAID_SPEC);
    const claim = async (owner: string) =>
      (await post('claim', { owner, presets: h.catalog.version, protocol: 1 })).json();
    expect(await claim('worker-a')).toMatchObject({ job: { attempts: 1 } });
    expect(await claim('worker-b')).toEqual({ job: null, tookOver: false });
  });

  it('keeps the video of a worker that still has the render', async () => {
    const id = await ask();
    const chosen = { presets: ['x'], durationSeconds: 1 };
    const claim = (owner: string) =>
      post('claim', { owner, presets: h.catalog.version, protocol: 1 });
    const video = (owner: string, body: string) =>
      send(`renders/${id}/video?owner=${owner}`, { method: 'PUT', body });
    await claim('worker-a');
    await video('worker-a', `${MP4} from a`);
    h.clock.now += DAY;
    await claim('worker-b');
    await claim('worker-b');
    expect((await video('worker-a', `${MP4} late`)).status).toBe(409);
    await video('worker-b', 'junk');
    expect((await post(`renders/${id}/finish`, { owner: 'worker-b' })).status).toBe(409);
    await video('worker-b', `${MP4} from b`);
    // Never rendered.
    expect((await post(`renders/${id}/finish`, { owner: 'worker-b' })).status).toBe(409);
    await post(`renders/${id}/tries`, { owner: 'worker-b', tryId: randomUUID(), ...chosen });
    const finish = async (owner: string) => (await post(`renders/${id}/finish`, { owner })).json();
    expect(await finish('worker-a')).toEqual({ mine: false });
    expect(await finish('worker-b')).toEqual({ mine: true });
    expect(await readFile(h.storage.path(videoKey(id)), 'utf8')).toBe(`${MP4} from b`);
  });

  it('takes only so much from a service', async () => {
    const queue = new RemoteQueue({ url, token, presets: '', maxUploadBytes: 5 });
    const job = { id: 'ren_1' } as Job;
    const path = join(h.dir, 'song');
    const { signal } = new AbortController();
    const fetching = () => queue.fetchUpload(job, 'worker-a', path, signal);
    answer = () => new Response('12345');
    await fetching();
    answer = () => new Response('123456');
    await expect(fetching()).rejects.toThrow('more than 5 bytes');
    answer = () => new Response(gzipSync('1'), { headers: { 'content-encoding': 'gzip' } });
    await expect(fetching()).rejects.toThrow('compressed');
    answer = () => new Response('x'.repeat(2 ** 20 + 1));
    await expect(queue.activeOwners()).rejects.toThrow('more than');
    answer = () => new Response('{}');
    await expect(queue.activeOwners()).rejects.toThrow('do not know');
  });

  it('keeps the finished video when the database is locked for a moment', async () => {
    const id = await ask();
    await post('claim', { owner: 'worker-a', presets: h.catalog.version, protocol: 1 });
    const chosen = { tryId: randomUUID(), presets: ['x'], durationSeconds: 1 };
    await post(`renders/${id}/tries`, { owner: 'worker-a', ...chosen });
    await send(`renders/${id}/video?owner=worker-a`, { method: 'PUT', body: MP4 });
    const finishRender = h.store.finishRender.bind(h.store);
    h.store.finishRender = () => {
      throw new Error('database is locked');
    };
    const finish = () => post(`renders/${id}/finish`, { owner: 'worker-a' });
    expect((await finish()).status).toBe(500);
    h.store.finishRender = finishRender;
    expect(await (await finish()).json()).toEqual({ mine: true });
    expect(await readFile(h.storage.path(videoKey(id)), 'utf8')).toBe(MP4);
  });

  it('keeps the finished video when the database cannot save', async () => {
    const id = await ask();
    await post('claim', { owner: 'worker-a', presets: h.catalog.version, protocol: 1 });
    const chosen = { tryId: randomUUID(), presets: ['x'], durationSeconds: 1 };
    await post(`renders/${id}/tries`, { owner: 'worker-a', ...chosen });
    await send(`renders/${id}/video?owner=worker-a`, { method: 'PUT', body: MP4 });
    const transaction = h.store.transaction.bind(h.store);
    // Everything in it works, and then saving it doesn't, as on a full disk.
    h.store.transaction = (work) =>
      transaction(() => {
        work();
        throw new Error('database or disk is full');
      });
    const finish = () => post(`renders/${id}/finish`, { owner: 'worker-a' });
    expect((await finish()).status).toBe(500);
    h.store.transaction = transaction;
    expect(await (await finish()).json()).toEqual({ mine: true });
    expect(await readFile(h.storage.path(videoKey(id)), 'utf8')).toBe(MP4);
  });

  it('is not misled by a redirect', async () => {
    const elsewhere = await listen(() => Response.redirect(`${url}/worker/owners`), {
      ...{ port: 0, host: '127.0.0.1' },
    });
    const from = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
    const queue = new RemoteQueue({ url: from, token, presets: '' });
    await expect(queue.activeOwners()).rejects.toThrow();
    elsewhere.close();
  });
});
