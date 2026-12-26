import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { fileRoutes } from '../../../src/api/files.ts';
import { listen } from '../../../src/api/listen.ts';
import { RemoteWorker, workerRoutes } from '../../../src/api/worker.ts';
import { createLog } from '../../../src/log.ts';
import { RenderError } from '../../../src/render/render.ts';
import { maxVideoBytes } from '../../../src/render/spec.ts';
import { RenderBudget, type RenderLimits } from '../../../src/service/budget.ts';
import { LogSender } from '../../../src/service/log-sender.ts';
import { type Job, LEASE_MS, LocalQueue, RefusedError } from '../../../src/service/queue.ts';
import { PROTOCOL, RemoteQueue } from '../../../src/service/remote-queue.ts';
import { Worker } from '../../../src/service/worker.ts';
import { DAY, FREE_SPEC, harness, PAID_SPEC, SONG_BYTES } from '../service/harness.ts';

const token = 'a-token-for-the-worker-of-40-characters!';
let h: Awaited<ReturnType<typeof harness>>;
let server: Server;
let url: string;
let worker: Worker;
let workerDisk: { free: number };
let remote: RemoteWorker;
/** Stands in for a proxy or a bad connection. */
let answer: (
  request: Request,
  next: () => Promise<unknown>,
) => Response | undefined | Promise<Response | undefined>;
const logged: string[] = [];
/** To listen for new work. */
const login = {
  url: 'https://sqs.us-east-1.amazonaws.com/123456789012/work',
  credentials: { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c' },
  expiresAt: 1,
};
const atService: unknown[] = [];

async function start(
  limits: RenderLimits = {},
  { diskMs, publicUrl, ...disk }: { realDisk?: boolean; diskMs?: number; publicUrl?: string } = {},
) {
  // First, since the links to files have its address in them.
  let app: Pick<ReturnType<typeof createApp>, 'fetch'>;
  answer = () => undefined;
  const between = async (request: Request, env: object) =>
    (await answer(request, async () => app.fetch(request, env))) ?? app.fetch(request, env);
  server = await listen(between as Parameters<typeof listen>[0], { port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  h = await harness({ startingCredits: 100, remote: true, baseUrl: url, ...disk });
  const now = () => h.clock.now;
  const budget = new RenderBudget(h.store, limits);
  const { store, storage } = h;
  const queue = new LocalQueue({
    store,
    storage,
    copies: 1,
    budget,
    now,
    ...(diskMs && { diskMs }),
  });
  const service = createApp({
    service: h.service,
    signIn: h.signIn,
    clientIp: () => 'x',
    log: () => {},
  });
  remote = new RemoteWorker(h.store);
  const log = createLog((line) => atService.push(JSON.parse(line)), now);
  const options = {
    queue,
    store: h.store,
    storage: h.storage,
    catalog: h.catalog,
    token,
    log,
    now,
    filesUrl: publicUrl ?? url,
    doorbell: async () => login,
  };
  service.route('/', workerRoutes(options, remote));
  const { isFileKnown, ownerOf } = store;
  const known = { isKnown: isFileKnown.bind(store), ownerOf: ownerOf.bind(store), now };
  service.route('/', fileRoutes(storage, known));
  app = service;
  workerDisk = { free: 1e12 };
  worker = workerWith({ url, token, presets: h.catalog.version });
}

/** The start of a real one. */
const MP4 = '\0\0\0 ftypisom';
const renderMp4: typeof h.render = async (input) => {
  const result = await h.render(input);
  await writeFile(input.outputPath, MP4);
  return result;
};

function workerWith(
  options: { url: string; token: string; presets: string },
  recordTries = 1,
  render = renderMp4,
) {
  return new Worker({
    ...{ queue: new RemoteQueue(options), catalog: h.catalog, render, recordTries },
    ...{ presetPath: (path) => path, workDir: join(h.dir, 'far-away') },
    freeBytes: async () => workerDisk.free,
    log: (message, details) => logged.push(`${message} ${JSON.stringify(details)}`),
  });
}

beforeEach(async () => {
  logged.length = 0;
  atService.length = 0;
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
const status = async (id: string) => h.service.getRender(h.account, id);
const send = (path: string, init: RequestInit = {}) =>
  fetch(`${url}/v1/back/worker/${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
  });
const post = (path: string, body: object) =>
  send(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

/** Sends a video like a worker does, and returns the first status that isn't fine. */
async function sendVideo(id: string, owner: string, video: string) {
  const asked = await post(`renders/${id}/video`, { owner, bytes: video.length });
  if (!asked.ok) return asked.status;
  const transfer = (await asked.json()) as { id: string; urls: string[] };
  const put = await fetch(transfer.urls[0] ?? '', { method: 'PUT', body: video });
  if (!put.ok) return put.status;
  return (await post(`renders/${id}/video/sent`, { owner, id: transfer.id, etags: [''] })).status;
}

describe('a worker on another machine', () => {
  it('has its log at the service', async () => {
    const queue = new RemoteQueue({ url, token, presets: h.catalog.version });
    const failed: unknown[] = [];
    const sender = new LogSender(
      (lines) => queue.sendLog(lines),
      (error) => failed.push(error),
    );
    const log = createLog(
      (line) => sender.add(line),
      () => h.clock.now,
    );
    const loggedAt = new Date(h.clock.now).toISOString();
    log('render done', { id: 'ren_1', from: 'the service', loggedAt: 'yesterday' });
    answer = () => new Response('', { status: 503 });
    await sender.flush();
    h.clock.now += 60_000;
    answer = () => undefined;
    await sender.flush();
    await sender.flush();
    expect(failed).toHaveLength(1);
    const time = new Date(h.clock.now).toISOString();
    const line = { level: 'info', message: 'render done', id: 'ren_1', from: 'worker' };
    expect(atService).toEqual([{ time, ...line, loggedAt }]);
  });

  it('is gone if all it does is to log that it fails', async () => {
    const lines = [{ time: '2026-01-01T00:00:00Z', level: 'error', message: 'worker failed' }];
    await worker.runOnce();
    for (let i = 0; i < 4; i++) {
      expect(await remote.isGone(h.clock.now)).toBe(i === 3);
      h.clock.now += 50_000;
      expect((await post('log', { lines })).status).toBe(200);
    }
    await worker.runOnce();
    expect(await remote.isGone(h.clock.now)).toBe(false);
  });

  it('is only gone while it listens if a video has waited for it, or after a long silence', async () => {
    const listening = new RemoteWorker(h.store, { listens: true });
    const minutes = 60_000;
    expect(await listening.isGone(h.clock.now)).toBe(true);
    await worker.runOnce();
    h.clock.now += 59 * minutes;
    await ask();
    expect(await remote.isGone(h.clock.now)).toBe(true);
    expect(await listening.isGone(h.clock.now)).toBe(false);
    expect(await listening.isGone(h.clock.now + 2 * minutes)).toBe(false);
    expect(await listening.isGone(h.clock.now + 2 * minutes + 1)).toBe(true);
    // It is late for that one as well, however new.
    h.clock.now += 3 * minutes + 1000;
    expect(await listening.isGone(h.clock.now)).toBe(true);
    await worker.runOnce();
    expect(await listening.isGone(h.clock.now)).toBe(false);
  });

  it('is not gone if it takes the only video while we look', async () => {
    const listening = new RemoteWorker(h.store, { listens: true });
    await worker.runOnce();
    h.clock.now += 5 * 60_000;
    await ask();
    const oldestQueued = h.store.oldestQueued.bind(h.store);
    vi.spyOn(h.store, 'oldestQueued').mockImplementationOnce(async () => {
      await worker.runOnce();
      return oldestQueued();
    });
    expect(await listening.isGone(h.clock.now)).toBe(false);
  });

  it.each([
    { lines: [{ time: 'now', level: 'info', message: 'a' }] },
    { lines: [{ time: '2026-01-01T00:00:00Z', level: 'loud', message: 'a' }] },
    { lines: Array(100).fill({ time: '2026-01-01T00:00:00Z', level: 'info', message: 'a' }) },
  ])('only takes lines that a worker writes', async (body) => {
    expect((await post('log', body)).status).toBe(400);
    expect(atService).toEqual([]);
  });

  it('says how far it is, with a picture', async () => {
    const id = await ask();
    const jpeg = Buffer.from('ffd8ff00ffd9', 'hex');
    let during: unknown;
    h.renderer.during = async ({ onProgress }) => {
      h.clock.now += 10_000;
      const framePath = join(h.dir, 'frame.jpg');
      await writeFile(framePath, jpeg);
      await onProgress?.({ seconds: 45, durationSeconds: 90, framePath });
      const progress = await h.service.progress(await status(id));
      during = [progress?.made, (await h.service.frame(h.account, id)).jpeg];
    };
    await worker.runOnce();
    expect(during).toEqual([0.5, jpeg]);
  });

  it('renders like one next to the database', async () => {
    const id = await ask();
    expect(await worker.runOnce()).toBe(true);
    expect(await status(id)).toMatchObject({ status: 'done', durationSeconds: 90 });
    expect((await status(id)).presets).toHaveLength(3);
    expect(await h.storage.exists(await h.videoOf(id))).toBe(true);
    expect(await h.store.storedBytes()).toBe(MP4.length);
    expect(await worker.runOnce()).toBe(false);
    expect(await remote.silentSeconds(h.clock.now + 5000)).toBe(5);
    expect(await new RemoteWorker(h.store).silentSeconds(h.clock.now + 5000)).toBe(5);
    expect(await remote.isGone(h.clock.now + 60_000)).toBe(false);
    expect(await remote.isGone(h.clock.now + 180_000)).toBe(true);
  });

  it('reports failures, which gives the credits back', async () => {
    const id = await ask(PAID_SPEC);
    h.renderer.beforeDecoding = () => {
      throw new RenderError('bad_audio', 'no audio');
    };
    await worker.runOnce();
    expect(await status(id)).toMatchObject({ status: 'failed', error: { code: 'bad_audio' } });
    expect((await h.store.account(h.account.id))?.credits).toBe(100);
  });

  it('puts back what it was doing when it is stopped', async () => {
    const id = await ask();
    const stopping = new AbortController();
    h.renderer.before = () => {
      stopping.abort();
      throw new Error('stopped');
    };
    await worker.runOnce(stopping.signal);
    expect(await status(id)).toMatchObject({ status: 'queued', attempts: 0 });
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
    expect(await status(id)).toMatchObject({ status: 'failed', error: { code: 'busy' } });
  });

  it('takes over from a worker that is gone', async () => {
    const id = await ask();
    await new RemoteQueue({ url, token, presets: h.catalog.version }).claim('worker-that-dies');
    expect(await worker.runOnce()).toBe(false);
    h.clock.now += DAY;
    expect(await worker.runOnce()).toBe(true);
    expect(await status(id)).toMatchObject({ status: 'done', attempts: 2 });
  });

  it('tries a transfer again, and puts the render back if that never works', async () => {
    const id = await ask();
    const broken = { get: 1, put: 2 };
    answer = (request) => {
      if (request.url.includes('/files/uploads/') && broken.get-- > 0)
        return new Response('', { status: 502 });
      if (request.url.includes('/files/videos/') && broken.put-- > 0)
        return new Response('', { status: 503 });
      return undefined;
    };
    worker = workerWith({ url, token, presets: h.catalog.version }, 3);
    await worker.runOnce();
    expect((await status(id)).status).toBe('done');
    expect(h.rendered).toHaveLength(1);

    const second = await ask();
    broken.put = 100;
    await worker.runOnce();
    expect(await status(second)).toMatchObject({ status: 'queued', attempts: 1 });
    await worker.runOnce();
    expect(await status(second)).toMatchObject({ status: 'failed', error: { code: 'internal' } });
  }, 20_000);

  describe('when the disk of the service has little room', () => {
    const needed = maxVideoBytes(PAID_SPEC, 90) + 1e9;
    const refunded = async (id: string) => {
      expect(await status(id)).toMatchObject({ status: 'failed', error: { code: 'no_room' } });
      expect((await h.store.account(h.account.id))?.credits).toBe(100);
      expect(await worker.runOnce()).toBe(false);
    };

    it('turns down a video that might not fit before rendering it, and asks once', async () => {
      worker = workerWith({ url, token, presets: h.catalog.version }, 3);
      const id = await ask(PAID_SPEC);
      h.disk.free = needed - 1;
      await worker.runOnce();
      expect(h.rendered).toEqual([]);
      expect(logged.some((line) => line.startsWith('could not write'))).toBe(false);
      await refunded(id);
      h.disk.free = 1e12;
      const fits = await ask(PAID_SPEC);
      h.disk.free = needed;
      await worker.runOnce();
      expect((await status(fits)).status).toBe('done');
    });

    it('keeps the room for the video while it is made', async () => {
      await ask(PAID_SPEC);
      let duringRender: unknown;
      h.disk.free = 5e9 + maxVideoBytes(PAID_SPEC, 90);
      worker = workerWith({ url, token, presets: h.catalog.version }, 1, async (input) => {
        const result = await renderMp4(input);
        duringRender = await h.upload().catch((error: unknown) => error);
        return result;
      });
      await worker.runOnce();
      expect(duringRender).toMatchObject({ code: 'busy' });
      await h.upload();
    });

    it('counts the part of the video that is here only once', async () => {
      const id = await ask(PAID_SPEC);
      const owner = 'worker-a';
      const upload = () => h.upload().then(() => 'ok', String);
      const chosen = { tryId: randomUUID(), presets: ['x'], durationSeconds: 90 };
      await post('claim', { owner, presets: h.catalog.version, protocol: PROTOCOL, service: url });
      await post(`renders/${id}/tries`, { owner, ...chosen });
      const MiB = 1024 ** 2;
      const video = maxVideoBytes(PAID_SPEC, 90);
      h.disk.free = 5e9 + SONG_BYTES + video - MiB;
      expect(await upload()).toContain('no room');

      let more: ReadableStreamDefaultController | undefined;
      const body = new ReadableStream({
        start: (controller) => {
          more = controller;
        },
      });
      const receiving = h.storage.receive(await h.videoOf(id), body, 4 * MiB);
      more?.enqueue(Buffer.alloc(2 * MiB));
      await expect.poll(upload).toBe('ok');
      more?.enqueue(Buffer.alloc(2 * MiB));
      more?.close();
      await receiving;
      expect(await upload()).toBe('ok');
      h.disk.free -= 4 * MiB;
      expect(await upload()).toContain('no room');
    });

    it('keeps no room for a worker that is gone', async () => {
      await ask(PAID_SPEC);
      h.disk.free = 5e9 + maxVideoBytes(PAID_SPEC, 90);
      let whileGone: unknown;
      worker = workerWith({ url, token, presets: h.catalog.version }, 1, async (input) => {
        const result = await renderMp4(input);
        await expect(h.upload()).rejects.toThrow('no room');
        h.clock.now += LEASE_MS + 1;
        whileGone = await h.upload().catch(String);
        return result;
      });
      await worker.runOnce();
      expect(whileGone).toMatch(/^upl_/);
    });

    it('waits with a finished video, and does not make it again if that never helps', async () => {
      worker = workerWith({ url, token, presets: h.catalog.version }, 2);
      h.renderer.before = () => {
        h.disk.free = 0;
      };
      const id = await ask(PAID_SPEC);
      answer = (request) => {
        if (request.url.includes('/files/videos/') && logged.length > 0) h.disk.free = 1e12;
        return undefined;
      };
      await worker.runOnce();
      expect((await status(id)).status).toBe('done');

      answer = () => undefined;
      const second = await ask(PAID_SPEC);
      await h.store.addCredits(h.account.id, 3, 'the first', 1);
      await worker.runOnce();
      expect(h.rendered).toHaveLength(2);
      await refunded(second);
    }, 20_000);

    it('hands out nothing while it is full, and goes on by itself', async () => {
      const id = await ask();
      h.disk.free = 0.9e9;
      expect(await worker.runOnce()).toBe(false);
      expect(await status(id)).toMatchObject({ status: 'queued', attempts: 0 });
      h.disk.free = 1e12;
      await worker.runOnce();
      expect((await status(id)).status).toBe('done');
    });
  });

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
    expect(await h.store.triesSince(0)).toBe(1);
  });

  it('gets no work if links to files lead where it does not go', async () => {
    server.close();
    await h.close();
    await start({}, { publicUrl: 'http://192.0.2.1' });
    const id = await ask();
    const lost = workerWith({ url, token, presets: h.catalog.version });
    await expect(lost.runOnce()).rejects.toThrow('FILES_URL');
    expect((await h.store.render(id, h.account.id))?.status).toBe('queued');

    server.close();
    await h.close();
    await start({}, { publicUrl: 'https://bucket.example' });
    await ask();
    const claim = (filesOrigin: string) =>
      new RemoteQueue({ url, token, presets: h.catalog.version, filesOrigin }).claim('worker-a');
    await expect(claim('https://other.example')).rejects.toThrow('FILES_URL');
    expect((await claim('https://bucket.example')).job).toBeDefined();
  });

  it('asks for another link when one no longer works', async () => {
    const id = await ask();
    const refused = new Set<string>();
    answer = (request) => {
      const folder = /files\/(\w+)/.exec(request.url)?.[1];
      if (!folder || refused.has(folder)) return undefined;
      refused.add(folder);
      return new Response('', { status: 401 });
    };
    await workerWith({ url, token, presets: h.catalog.version }, 3).runOnce();
    expect([...refused]).toEqual(['uploads', 'videos']);
    expect((await h.store.render(id, h.account.id))?.status).toBe('done');
  });

  it('needs the token, and the same presets', async () => {
    const presets = h.catalog.version;
    await expect(workerWith({ url, token: 'wrong', presets }).runOnce()).rejects.toThrow('401');
    await expect(workerWith({ url, token, presets: 'others' }).runOnce()).rejects.toThrow(
      'other presets',
    );
    expect((await fetch(`${url}/v1/back/worker/owners`)).status).toBe(401);
  });
});

describe('workerRoutes', () => {
  it('hands out only the files of the render a worker has', async () => {
    const id = await ask();
    const upload = (owner: string) => send(`renders/${id}/upload?owner=${owner}`);
    expect((await upload('')).status).toBe(409);
    const { job } = (await (
      await post('claim', {
        owner: 'worker-a',
        presets: h.catalog.version,
        protocol: PROTOCOL,
        service: url,
      })
    ).json()) as { job: object };
    expect(job).not.toHaveProperty('accountId');
    const { url: song } = (await (await upload('worker-a')).json()) as { url: string };
    expect(await (await fetch(song)).text()).toBe('song');
    expect((await upload('worker-b')).status).toBe(409);

    const video = (owner: string) => sendVideo(id, owner, MP4);
    expect(await video('worker-b')).toBe(409);
    expect((await post(`renders/${id}/finish`, { owner: 'worker-a' })).status).toBe(409);
    expect(await video('worker-a')).toBe(200);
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
    await post('claim', {
      owner: 'worker-a',
      presets: h.catalog.version,
      protocol: PROTOCOL,
      service: url,
    });
    expect(await sendVideo(id, 'worker-a', '')).toBe(400);
  });

  it('gives out one render at a time', async () => {
    await ask(PAID_SPEC);
    await ask(PAID_SPEC);
    const claim = async (owner: string) =>
      (
        await post('claim', { owner, presets: h.catalog.version, protocol: PROTOCOL, service: url })
      ).json();
    expect(await claim('worker-a')).toMatchObject({ job: { attempts: 1 } });
    expect(await claim('worker-b')).toEqual({ job: null, tookOver: false, isBusy: true });
  });

  it('does so when two ask at the same moment, and counts a try that is sent twice once', async () => {
    server.close();
    await h.close();
    await start({}, { realDisk: true });
    await ask(PAID_SPEC);
    await ask(PAID_SPEC);
    const owners = ['worker-a', 'worker-b'];
    for (let round = 1; round <= 30; round++) {
      const claims = await Promise.all(
        owners.map(async (owner) => {
          const claim = { owner, presets: h.catalog.version, protocol: PROTOCOL, service: url };
          const { job } = (await (await post('claim', claim)).json()) as { job: Job | null };
          return job ? [{ owner, id: job.id }] : [];
        }),
      );
      const jobs = claims.flat();
      expect(jobs).toHaveLength(1);
      for (const { owner, id } of jobs) {
        const chosen = { owner, tryId: randomUUID(), presets: ['x'], durationSeconds: 1 };
        await Promise.all([1, 2].map(() => post(`renders/${id}/tries`, chosen)));
        expect(await h.store.triesSince(0)).toBe(round);
        await post(`renders/${id}/requeue`, { owner, countAttempt: false });
      }
    }
  }, 20_000);

  it('goes on when the disk does not answer, and ignores what it says later', async () => {
    server.close();
    await h.close();
    await start({}, { diskMs: 100 });
    await ask(PAID_SPEC);
    let answerLate = (_hasRoom: boolean) => {};
    const never = new Promise<boolean>((resolve) => {
      answerLate = resolve;
    });
    vi.spyOn(h.storage, 'hasRoom').mockReturnValueOnce(never);
    const claims = await Promise.all(
      ['worker-a', 'worker-b'].map((owner) =>
        post('claim', { owner, presets: h.catalog.version, protocol: PROTOCOL, service: url }),
      ),
    );
    expect(claims.map(({ status }) => status).sort()).toEqual([200, 500]);
    const owners = await h.store.activeOwners(h.clock.now);
    expect(owners).toHaveLength(1);
    await ask(PAID_SPEC);
    answerLate(true);
    await post('claim', {
      owner: 'worker-c',
      presets: h.catalog.version,
      protocol: PROTOCOL,
      service: url,
    });
    expect(await h.store.activeOwners(h.clock.now)).toEqual(owners);
    expect(await h.store.queuedRenders()).toBe(1);
  });

  it('keeps the video of a worker that still has the render', async () => {
    const id = await ask();
    const chosen = { presets: ['x'], durationSeconds: 1 };
    const claim = (owner: string) =>
      post('claim', { owner, presets: h.catalog.version, protocol: PROTOCOL, service: url });
    const video = (owner: string, body: string) => sendVideo(id, owner, body);
    await claim('worker-a');
    await video('worker-a', `${MP4} from a`);
    h.clock.now += DAY;
    await claim('worker-b');
    await claim('worker-b');
    expect(await video('worker-a', `${MP4} late`)).toBe(409);
    await video('worker-b', 'junk');
    expect((await post(`renders/${id}/finish`, { owner: 'worker-b' })).status).toBe(409);
    await video('worker-b', `${MP4} from b`);
    // Never rendered.
    expect((await post(`renders/${id}/finish`, { owner: 'worker-b' })).status).toBe(409);
    await post(`renders/${id}/tries`, { owner: 'worker-b', tryId: randomUUID(), ...chosen });
    const finish = async (owner: string) => (await post(`renders/${id}/finish`, { owner })).json();
    expect(await finish('worker-a')).toEqual({ mine: false });
    expect(await finish('worker-b')).toEqual({ mine: true });
    expect(await readFile(h.storage.path(await h.videoOf(id)), 'utf8')).toBe(`${MP4} from b`);
  });

  it('takes only so much from a service', async () => {
    const queue = new RemoteQueue({ url, token, presets: '', maxUploadBytes: 5 });
    const job = { id: 'ren_1' } as Job;
    const path = join(h.dir, 'song');
    const { signal } = new AbortController();
    const fetching = async () => queue.fetchUpload(job, 'worker-a', path, signal);
    let link = `${url}/files/uploads/a`;
    const file = (body: string | Uint8Array<ArrayBuffer>, headers = {}) => {
      answer = (request) =>
        request.url.includes('/v1/back/worker/')
          ? Response.json({ url: link })
          : new Response(body, { headers });
    };
    file('12345');
    await fetching();
    file('123456');
    await expect(fetching()).rejects.toThrow('more than 5 bytes');
    file(gzipSync('1'), { 'content-encoding': 'gzip' });
    await expect(fetching()).rejects.toThrow('compressed');
    link = 'http://192.0.2.1/files/uploads/a';
    await expect(fetching()).rejects.toThrow('FILES_URL');
    const strict = new RemoteQueue({
      ...{ url, token, presets: '', filesOrigin: 'https://files.example' },
    });
    link = 'https://192.0.2.1/files/uploads/a';
    await expect(strict.fetchUpload(job, 'worker-a', path, signal)).rejects.toThrow('FILES_URL');
    answer = () => new Response('x'.repeat(2 ** 20 + 1));
    await expect(queue.activeOwners()).rejects.toThrow('more than');
    answer = () => new Response('{}');
    await expect(queue.activeOwners()).rejects.toThrow('do not know');
  });

  it('keeps the finished video when the database is locked for a moment', async () => {
    const id = await ask();
    await post('claim', {
      owner: 'worker-a',
      presets: h.catalog.version,
      protocol: PROTOCOL,
      service: url,
    });
    const chosen = { tryId: randomUUID(), presets: ['x'], durationSeconds: 1 };
    await post(`renders/${id}/tries`, { owner: 'worker-a', ...chosen });
    await sendVideo(id, 'worker-a', MP4);
    const finishRender = h.store.finishRender.bind(h.store);
    h.store.finishRender = () => {
      throw new Error('database is locked');
    };
    const finish = () => post(`renders/${id}/finish`, { owner: 'worker-a' });
    expect((await finish()).status).toBe(500);
    h.store.finishRender = finishRender;
    expect(await (await finish()).json()).toEqual({ mine: true });
    expect(await readFile(h.storage.path(await h.videoOf(id)), 'utf8')).toBe(MP4);
  });

  it('keeps the finished video when the database cannot save', async () => {
    const id = await ask();
    await post('claim', {
      owner: 'worker-a',
      presets: h.catalog.version,
      protocol: PROTOCOL,
      service: url,
    });
    const chosen = { tryId: randomUUID(), presets: ['x'], durationSeconds: 1 };
    await post(`renders/${id}/tries`, { owner: 'worker-a', ...chosen });
    await sendVideo(id, 'worker-a', MP4);
    const transaction = h.store.transaction.bind(h.store);
    // Everything in it works, and then saving it doesn't, as on a full disk.
    h.store.transaction = (work) =>
      transaction(async () => {
        await work();
        throw new Error('database or disk is full');
      });
    const finish = () => post(`renders/${id}/finish`, { owner: 'worker-a' });
    expect((await finish()).status).toBe(500);
    h.store.transaction = transaction;
    expect(await (await finish()).json()).toEqual({ mine: true });
    expect(await readFile(h.storage.path(await h.videoOf(id)), 'utf8')).toBe(MP4);
  });

  it('sends a video in parts, goes on after a break, and gives its token to nobody else', async () => {
    const got: string[] = [];
    const troubles = [503, 403];
    const bucket = await listen(
      async (request) => {
        const path = new URL(request.url).pathname;
        const status = path === '/2' ? troubles.shift() : undefined;
        if (status) return new Response('', { status });
        got.push(`${path} ${await request.text()} ${request.headers.get('authorization')}`);
        return new Response('', { headers: { etag: `"${path}"` } });
      },
      { port: 0, host: '127.0.0.1' },
    );
    // As it would be with a real bucket, but tests have no certificate.
    const at = `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`;
    const realFetch = globalThis.fetch;
    const viaHttps = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      return realFetch(String(input).replace('https://bucket', at), init);
    });
    const id = await ask();
    await post('claim', {
      owner: 'worker-a',
      presets: h.catalog.version,
      protocol: PROTOCOL,
      service: url,
    });
    const urls = ['https://bucket/1', 'https://bucket/2', 'https://bucket/3'];
    const starting = vi.fn(async (_key: string, _options: object) => ({
      ...{ id: 'transfer', partBytes: 4, urls },
    }));
    h.storage.startTransfer = starting;
    const finishing = vi.fn(async () => true);
    h.storage.finishTransfer = finishing;

    const path = join(h.dir, 'video.mp4');
    await writeFile(path, '0123456789');
    const queue = new RemoteQueue({ url, token, presets: '', filesOrigin: 'https://bucket' });
    const { signal } = new AbortController();
    const store = () => queue.storeVideo(id, 'worker-a', path, signal);
    await expect(store()).rejects.toThrow('503');
    await expect(store()).rejects.toThrow('403');
    expect(starting).toHaveBeenCalledTimes(1);
    await store();
    expect(got).toEqual(['/1 0123 null', '/2 4567 null', '/3 89 null']);
    // New links for the same transfer, and only what was missing is sent.
    expect(starting).toHaveBeenCalledTimes(2);
    expect(starting.mock.lastCall?.[1]).toMatchObject({ bytes: 10, id: 'transfer' });
    const etags = ['"/1"', '"/2"', '"/3"'];
    expect(finishing.mock.calls).toEqual([[await h.videoOf(id), 'transfer', etags]]);

    // A bucket can forget a transfer, on the way or at the end. Then all of it is sent again.
    troubles.push(404);
    await expect(store()).rejects.toThrow('are gone');
    finishing.mockResolvedValueOnce(false);
    await expect(store()).rejects.toThrow('are gone');
    got.length = 0;
    await store();
    expect(got).toEqual(['/1 0123 null', '/2 4567 null', '/3 89 null']);
    expect(starting.mock.lastCall?.[1]).not.toHaveProperty('id');
    // But not again and again, if that never helps.
    finishing.mockResolvedValue(false);
    got.length = 0;
    await expect(store()).rejects.toThrow(RefusedError);
    expect(got).toHaveLength(3);

    // Not in parts that would leave something out.
    urls.pop();
    await expect(store()).rejects.toThrow('do not fit');
    viaHttps.mockRestore();
    bucket.close();
  });

  it('says when another worker is busy, since nothing tells when that one is gone', async () => {
    await ask();
    const queue = new RemoteQueue({ url, token, presets: h.catalog.version });
    expect((await queue.claim('worker-a')).job).toBeDefined();
    expect(queue.isBusy).toBe(false);
    expect((await queue.claim('worker-b')).job).toBeUndefined();
    expect(queue.isBusy).toBe(true);
  });

  it('gives a login to listen, and only for a queue', async () => {
    const queue = new RemoteQueue({ url, token, presets: '' });
    expect(await queue.doorbell()).toEqual(login);
    expect((await fetch(`${url}/v1/back/worker/doorbell`, { method: 'POST' })).status).toBe(401);
    answer = () => Response.json({ login: null });
    expect(await queue.doorbell()).toBeNull();
    for (const elsewhere of [
      'http://192.0.2.1/1/work',
      'https://sqs.x.amazonaws.com.example/1/a',
    ]) {
      answer = () => Response.json({ login: { ...login, url: elsewhere } });
      await expect(queue.doorbell()).rejects.toThrow('do not know');
    }
  });

  it('is not misled by a redirect', async () => {
    const elsewhere = await listen(() => Response.redirect(`${url}/v1/back/worker/owners`), {
      ...{ port: 0, host: '127.0.0.1' },
    });
    const from = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
    const queue = new RemoteQueue({ url: from, token, presets: '' });
    await expect(queue.activeOwners()).rejects.toThrow();
    elsewhere.close();
  });
});
