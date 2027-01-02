import { mkdir, readdir, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { type DownloadLimits, Downloads } from '../../../src/api/downloads.ts';
import { fileRoutes, presetFileRoutes } from '../../../src/api/files.ts';
import { FakePayments } from '../../../src/payments/fake.ts';
import { MAX_UPLOAD_BYTES } from '../../../src/service/tiers.ts';
import { uploadKey } from '../../../src/storage/storage.ts';
import { DAY, harness, id } from '../service/harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
let app: ReturnType<typeof createApp>;
let key: string;
const logged: string[] = [];

beforeEach(async () => {
  h = await harness({ startingCredits: 1 });
  start();
  key = '';
  key = (await call('POST', '/v1/accounts')).body.apiKey;
});
afterEach(async () => h.close());

function start(limits: Partial<DownloadLimits> = {}) {
  const payments = new FakePayments('http://x');
  app = createApp({
    service: h.service,
    signIn: h.signIn,
    payments,
    clientIp: () => '192.0.2.5',
    log: (message) => logged.push(message),
    downloads: new Downloads(limits, () => h.clock.now),
  });
  const isKnown = async (key: string) => h.store.isFileKnown(key);
  app.route(
    '/',
    fileRoutes(h.storage, {
      isKnown,
      ownerOf: async (key) => h.store.ownerOf(key),
      now: () => h.clock.now,
      samples: join(h.dir, 'samples'),
    }),
  );
  app.route(
    '/',
    payments.routes(async (purchase) => h.service.addPurchase(purchase)),
  );
  app.route('/', presetFileRoutes(h.catalog, { thumbnails: h.dir, pack: h.dir }));
}

async function call(method: string, path: string, body?: unknown, headers = {}) {
  const response = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function upload() {
  const { body } = await call('POST', '/v1/uploads', { bytes: 4 });
  const put = await app.request(body.url, { method: 'PUT', body: 'song' });
  expect(put.status).toBe(204);
  return body.id as string;
}

describe('API', () => {
  it('goes from upload to video, retry and delete', async () => {
    const uploadId = await upload();
    const created = await call('POST', '/v1/renders', { uploadId });
    expect(created).toMatchObject({
      status: 202,
      body: { status: 'queued', queuePosition: 0, quality: '720p', presets: null, videoUrl: null },
    });
    const path = `/v1/renders/${created.body.id}`;
    await h.worker.runOnce();

    const { body: done } = await call('GET', path);
    expect(done).toMatchObject({ status: 'done', durationSeconds: 90, queuePosition: null });
    expect(done.presets.map((p: { startSeconds: number }) => p.startSeconds)).toEqual([
      0, 20, 40, 60, 80,
    ]);
    const video = await app.request(done.videoUrl);
    expect(video.headers.get('content-type')).toBe('video/mp4');
    expect(await video.text()).toBe('video of song');

    const retried = await call('POST', `${path}/retry`, { drop: [done.presets[0].id] });
    expect(retried.status).toBe(202);
    const { body: list } = await call('GET', '/v1/renders');
    expect(list.renders).toHaveLength(2);

    expect((await call('DELETE', path)).status).toBe(204);
    expect((await call('GET', path)).body.videoUrl).toBeNull();
    expect((await app.request(done.videoUrl)).status).toBe(404);
  });

  it('refuses a null character, which the database can not take, as a mistake of the caller', async () => {
    const answers = [
      await call('GET', '/v1/renders/%00'),
      await call('POST', '/v1/renders', { uploadId: 'a\0' }),
      await call('DELETE', '/v1/uploads/%00'),
    ];
    for (const { status, body } of answers) {
      expect([status, body.error.code]).toEqual([400, 'invalid_request']);
    }
  });

  it('shows the part of a video that is being made and then its cover, but only to its owner', async () => {
    const created = await call('POST', '/v1/renders', { uploadId: await upload() });
    const path = `/v1/renders/${created.body.id}`;
    expect(created.body).toMatchObject({ progress: 0, frameUrl: null });
    expect(created.body.secondsLeft).toBeGreaterThan(0);
    expect((await call('GET', `${path}/frame.jpg`)).status).toBe(404);

    const jpeg = Buffer.from('ffd8ff00ffd9', 'hex');
    const { apiKey } = await h.service.createAccount('192.0.2.2');
    h.renderer.during = async ({ onProgress }) => {
      const framePath = join(h.dir, 'frame.jpg');
      await writeFile(framePath, jpeg);
      await onProgress?.({ seconds: 45, durationSeconds: 90, framePath });
      const { body } = await call('GET', path);
      expect(body).toMatchObject({ progress: 0.5, frameUrl: `${path}/frame.jpg?at=500` });
      const frame = await app.request(body.frameUrl, {
        headers: { authorization: `Bearer ${key}` },
      });
      expect(frame.headers.get('content-type')).toBe('image/jpeg');
      expect(frame.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(await frame.arrayBuffer())).toEqual(jpeg);
      const others = { authorization: `Bearer ${apiKey}` };
      expect((await app.request(body.frameUrl, { headers: others })).status).toBe(404);
      expect((await app.request(body.frameUrl)).status).toBe(401);
    };
    await h.worker.runOnce();
    const { body: done } = await call('GET', path);
    expect(done).toMatchObject({ status: 'done', progress: null, secondsLeft: null });
    expect(done.frameUrl).toBe(`${path}/frame.jpg`);
    expect((await app.request(done.frameUrl)).status).toBe(401);
    const headers = { authorization: `Bearer ${key}` };
    const cover = await app.request(done.frameUrl, { headers });
    expect(cover.headers.get('cache-control')).toBe('private, max-age=3600');
    await call('DELETE', path);
    expect((await call('GET', path)).body.frameUrl).toBeNull();
  });

  it('charges once per idempotency key', async () => {
    const request = { uploadId: await upload(), quality: '1080p' };
    const headers = { 'idempotency-key': 'k' };
    const first = await call('POST', '/v1/renders', request, headers);
    const second = await call('POST', '/v1/renders', request, headers);
    expect(second.body.id).toBe(first.body.id);
    expect((await call('GET', '/v1/account')).body).toMatchObject({ credits: 0 });
    expect(await call('POST', '/v1/renders', request)).toMatchObject({
      status: 402,
      body: { error: { code: 'insufficient_credits', details: { cost: 1, available: 0 } } },
    });
  });

  it('refuses an idempotency key that was used for something else', async () => {
    const uploadId = await upload();
    const headers = { 'idempotency-key': 'k' };
    const first = await call('POST', '/v1/renders', { uploadId }, headers);
    // The defaults, written out, ask for the same thing.
    const same = { uploadId, quality: '720p', presets: { mode: 'random', filter: {} } };
    expect((await call('POST', '/v1/renders', same, headers)).body.id).toBe(first.body.id);
    const reused = { status: 409, body: { error: { code: 'idempotency_key_reused' } } };
    const other = { uploadId, quality: '1080p' };
    expect(await call('POST', '/v1/renders', other, headers)).toMatchObject(reused);

    await h.worker.runOnce();
    const path = `/v1/renders/${first.body.id}/retry`;
    expect(await call('POST', path, {}, headers)).toMatchObject(reused);
    const [{ id }] = (await call('GET', `/v1/renders/${first.body.id}`)).body.presets;
    const retry = { 'idempotency-key': 'r' };
    const retried = await call('POST', path, { drop: [id] }, retry);
    expect((await call('POST', path, { drop: [id] }, retry)).body.id).toBe(retried.body.id);
    expect(await call('POST', path, { keep: [id] }, retry)).toMatchObject(reused);
  });

  it('refuses options it does not know instead of using the defaults', async () => {
    const uploadId = await upload();
    const refused = { status: 400, body: { error: { code: 'invalid_request' } } };
    for (const wrong of [
      { qualty: '4k' },
      { presets: { mode: 'random', filter: { category: 'A' } } },
      { presets: { mode: 'random', ids: [id(1)] } },
      { presets: { mode: 'list', ids: [id(1)], seed: 1 } },
    ]) {
      expect(await call('POST', '/v1/renders', { uploadId, ...wrong })).toMatchObject(refused);
    }
    expect(await call('GET', '/v1/presets?categories=A')).toMatchObject(refused);
    const untyped = { 'content-type': 'text/plain' };
    expect(await call('POST', '/v1/renders', { uploadId }, untyped)).toMatchObject(refused);

    const { body } = await call('POST', '/v1/renders', { uploadId });
    await h.worker.runOnce();
    const path = `/v1/renders/${body.id}/retry`;
    expect(await call('POST', path, { kep: [id(1)] })).toMatchObject(refused);
    expect(await call('POST', path, {}, untyped)).toMatchObject(refused);
    for (const wrong of [{ keep: [id(99)] }, { drop: [id(99)] }]) {
      expect(await call('POST', path, wrong)).toMatchObject({
        status: 400,
        body: { error: { code: 'invalid_request', details: { unknown: [id(99)] } } },
      });
    }
    expect((await call('GET', '/v1/renders')).body.renders).toHaveLength(1);
  });

  it('says what a new account gets, without making one', async () => {
    const offer = async () => (await app.request('/v1/offer')).json();
    // This address already has an account, and only the first gets credits.
    expect(await offer()).toEqual({
      creditsForSale: false,
      newAccount: { credits: 0, freeRendersLeft: 3 },
      prices: [
        ...[{ quality: '720p', fps: 30, credits: 0, maxSeconds: 360, keptDays: 3 }],
        ...[{ quality: '720p', fps: 60, credits: 1, maxSeconds: 900, keptDays: 30 }],
        ...[{ quality: '1080p', fps: 30, credits: 1, maxSeconds: 900, keptDays: 30 }],
        ...[{ quality: '1080p', fps: 60, credits: 1, maxSeconds: 900, keptDays: 30 }],
        ...[{ quality: '4k', fps: 30, credits: 3, maxSeconds: 900, keptDays: 30 }],
        ...[{ quality: '4k', fps: 60, credits: 3, maxSeconds: 900, keptDays: 30 }],
      ],
      freeRendersPerDay: 3,
      maxSeconds: { free: 360, paid: 900 },
      maxUploadBytes: 200 * 1024 * 1024,
    });
    h.clock.now += DAY + 1;
    expect(await offer()).toMatchObject({ newAccount: { credits: 1 } });
  });

  it('sells credits, once per payment', async () => {
    const { status, body } = await call('POST', '/v1/checkout');
    expect({ status, body }).toMatchObject({ status: 201, body: { credits: 5, usdCents: 500 } });
    expect(await (await app.request(body.url)).text()).toContain('5 credits for $5.00');
    for (let i = 0; i < 2; i++) {
      expect((await app.request(body.url, { method: 'POST' })).status).toBe(303);
    }
    expect((await call('GET', '/v1/account')).body.credits).toBe(6);

    const forged = body.url.replace('%22credits%22%3A5', '%22credits%22%3A500');
    expect(forged).not.toBe(body.url);
    expect((await app.request(forged, { method: 'POST' })).status).toBe(400);
    expect(await call('POST', '/v1/back/webhooks/payments', { credits: 9 })).toMatchObject({
      status: 400,
    });
    expect((await call('GET', '/v1/account')).body.credits).toBe(6);
  });

  it('says so when nothing is for sale', async () => {
    app = createApp({ service: h.service, signIn: h.signIn, clientIp: () => '', log: () => {} });
    // Stripe sends a webhook again after that.
    for (const path of ['/v1/checkout', '/v1/back/webhooks/payments']) {
      expect(await call('POST', path, {})).toMatchObject({
        status: 503,
        body: { error: { code: 'payments_unavailable' } },
      });
    }
  });

  it('serves parts of a video', async () => {
    const { body } = await call('POST', '/v1/renders', { uploadId: await upload() });
    await h.worker.runOnce();
    const { videoUrl } = (await call('GET', `/v1/renders/${body.id}`)).body;
    const part = async (range: string) => {
      const response = await app.request(videoUrl, { headers: { range } });
      return [response.status, response.headers.get('content-range'), await response.text()];
    };
    expect(await part('bytes=0-4')).toEqual([206, 'bytes 0-4/13', 'video']);
    expect(await part('bytes=9-')).toEqual([206, 'bytes 9-12/13', 'song']);
    expect(await part('bytes=-4')).toEqual([206, 'bytes 9-12/13', 'song']);
    expect(await part('bytes=9-999')).toEqual([206, 'bytes 9-12/13', 'song']);
    expect(await part('bytes=13-')).toEqual([416, 'bytes */13', '']);
    expect((await part('lines=1-2'))[0]).toBe(200);
  });

  it('limits downloads per video and for everyone, a day at a time', async () => {
    start({ total: 2_000_000 });
    const make = async () => {
      const { body } = await call('POST', '/v1/renders', { uploadId: await upload() });
      await h.worker.runOnce();
      await writeFile(h.storage.path(await h.videoOf(body.id)), Buffer.alloc(150_000));
      const { videoUrl } = (await call('GET', `/v1/renders/${body.id}`)).body;
      return async () => {
        const response = await app.request(videoUrl);
        const { byteLength } = await response.clone().arrayBuffer();
        return response.ok
          ? byteLength
          : ((await response.json()) as { error: { code: string } }).error.code;
      };
    };
    const [first, second] = [await make(), await make()];
    for (let i = 0; i < 10; i++) expect(await first()).toBe(150_000);
    expect(await first()).toBe('rate_limited');
    expect(await second()).toBe(150_000);
    // Halfway through the next one, everything but the page's share is gone.
    await expect(second()).rejects.toThrow('all we can today');
    expect(await second()).toBe('busy');
    h.clock.now += DAY;
    const { renders } = (await call('GET', '/v1/renders')).body;
    expect((await app.request(renders[0].videoUrl)).status).toBe(200);
  });

  it('closes files after HEAD requests and downloads that stop halfway', async () => {
    const openFiles = async () => {
      const links = await readdir('/proc/self/fd');
      const paths = await Promise.all(
        links.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => '')),
      );
      return paths.filter((path) => path.startsWith(h.dir)).length;
    };
    const { body } = await call('POST', '/v1/renders', { uploadId: await upload() });
    await h.worker.runOnce();
    await writeFile(h.storage.path(await h.videoOf(body.id)), Buffer.alloc(1_000_000));
    await mkdir(join(h.dir, 'A'));
    await writeFile(join(h.dir, 'A/p3.milk'), 'x'.repeat(200_000));
    const { videoUrl } = (await call('GET', `/v1/renders/${body.id}`)).body;

    for (const url of [videoUrl, `/presets/${id(3)}/source.milk`]) {
      const head = await app.request(url, { method: 'HEAD' });
      expect([head.status, head.body]).toEqual([200, null]);
      expect(Number(head.headers.get('content-length'))).toBeGreaterThan(100_000);
      const reader = (await app.request(url)).body?.getReader();
      await reader?.read();
      await reader?.cancel();
    }
    await expect.poll(openFiles).toBe(0);
  });

  it('deletes an upload, then everything', async () => {
    const [first, second] = [await upload(), await upload()];
    await call('POST', '/v1/renders', { uploadId: second });
    expect((await call('DELETE', `/v1/uploads/${first}`)).status).toBe(204);
    expect((await call('DELETE', `/v1/uploads/${first}`)).status).toBe(404);
    expect((await call('DELETE', '/v1/account')).status).toBe(204);
    expect((await call('GET', '/v1/account')).status).toBe(401);
  });

  it('does not keep a file whose upload has been deleted, before or while it arrives', async () => {
    const send = async (deleted: 'before' | 'during') => {
      const { id, url } = (await call('POST', '/v1/uploads', { bytes: 4 })).body;
      const remove = async () => call('DELETE', `/v1/uploads/${id}`);
      if (deleted === 'before') await remove();
      const body = new ReadableStream({
        async pull(controller) {
          controller.enqueue(new TextEncoder().encode('song'));
          if (deleted === 'during') await remove();
          controller.close();
        },
      });
      const put = await app.request(url, { method: 'PUT', body, duplex: 'half' } as RequestInit);
      expect(put.status).toBe(404);
      expect(await put.json()).toMatchObject({ error: { code: 'not_found' } });
      expect(await h.storage.exists(uploadKey(id))).toBe(false);
    };
    await send('before');
    await send('during');
  });

  it('serves the samples, if there are any', async () => {
    expect((await call('GET', '/samples/index.json')).body).toEqual({ samples: [] });
    expect((await app.request('/samples/a.mp4')).status).toBe(404);
    await mkdir(join(h.dir, 'samples'));
    await writeFile(join(h.dir, 'samples/a.mp4'), '0123456789');
    await writeFile(join(h.dir, 'secret.mp4'), 'no');
    const part = await app.request('/samples/a.mp4', { headers: { range: 'bytes=2-4' } });
    expect([part.status, part.headers.get('content-type'), await part.text()]).toEqual([
      ...[206, 'video/mp4', '234'],
    ]);
    for (const path of ['..%2Fsecret.mp4', 'a.txt', '.mp4']) {
      expect((await app.request(`/samples/${path}`)).status).toBe(404);
    }
  });

  it('keeps most of the daily downloads for videos', async () => {
    start({ total: 1_000_000 });
    const { body } = await call('POST', '/v1/renders', { uploadId: await upload() });
    await h.worker.runOnce();
    const { videoUrl } = (await call('GET', `/v1/renders/${body.id}`)).body;
    await mkdir(join(h.dir, 'samples'));
    const files = ['a.mp4', 'a.m3u8'];
    for (const name of files) await writeFile(join(h.dir, 'samples', name), Buffer.alloc(100_000));
    await writeFile(join(h.dir, 'samples/index.json'), '{"samples":["a"]}');
    const each = async <T>(get: (file: Response) => T, method = 'GET') =>
      Promise.all(
        files.map(async (name) => get(await app.request(`/samples/${name}`, { method }))),
      );
    const type = (file: Response) => file.headers.get('content-type');
    const size = async (file: Response) => (await file.arrayBuffer()).byteLength;
    const status = (file: Response) => file.status;
    expect(await each(type, 'HEAD')).toEqual(['video/mp4', 'application/vnd.apple.mpegurl']);
    // Both formats count together.
    expect(await each(size)).toEqual([100_000, 100_000]);
    expect(await each(status)).toEqual([503, 503]);
    expect((await call('GET', '/samples/index.json')).body).toEqual({ samples: ['a'] });
    expect(await (await app.request(videoUrl)).text()).toBe('video of song');
    h.clock.now += DAY;
    expect(await each(status)).toEqual([200, 200]);
  });

  it('searches presets', async () => {
    const { body } = await call('GET', '/v1/presets?category=A,B&search=p1&limit=2&offset=1');
    expect(body.total).toBe(11);
    expect(body.presets[0]).toEqual({
      ...{ id: id(10), name: 'p10', category: 'B' },
      thumbnailUrl: `/presets/${id(10)}/thumbnail.jpg`,
    });
    expect(body.presets).toHaveLength(2);
    const names = async (page: string) =>
      (await call('GET', `/v1/presets?${page}`)).body.presets.map(
        ({ name }: { name: string }) => name,
      );
    const shuffled = await names('seed=5');
    expect(shuffled).not.toEqual(await names(''));
    expect(shuffled.toSorted()).toEqual((await names('')).toSorted());
    expect([...(await names('seed=5&limit=12')), ...(await names('seed=5&offset=12'))]).toEqual(
      shuffled,
    );
    expect(await names('seed=6')).not.toEqual(shuffled);
    const total = async (query: string) =>
      (await call('GET', `/v1/presets?category=${query}`)).body.total;
    expect([await total('%20a,'), await total('a%20,%20B'), await total('C')]).toEqual([10, 20, 0]);
    expect((await call('GET', '/v1/preset-categories')).body.categories).toHaveLength(2);
    expect((await app.request(`/presets/${id(99)}/thumbnail.jpg`)).status).toBe(404);
    await mkdir(join(h.dir, 'A'));
    await writeFile(join(h.dir, 'A/p3.milk'), 'per_frame_1=zoom = 1;');
    const source = await app.request(`/presets/${id(3)}/source.milk`);
    expect(source.headers.get('content-type')).toBe('text/plain');
    expect(await source.text()).toBe('per_frame_1=zoom = 1;');
    expect((await app.request(`/presets/${id(99)}/source.milk`)).status).toBe(404);
  });

  it.each([
    ['GET', '/v1/account', undefined, { authorization: '' }, 401, 'unauthorized'],
    ['GET', '/v1/renders/x', undefined, { authorization: 'Bearer no' }, 401, 'unauthorized'],
    ['GET', '/v1/renders/x', undefined, {}, 404, 'not_found'],
    ['GET', '/nope', undefined, {}, 404, 'not_found'],
    ['POST', '/v1/uploads', undefined, {}, 400, 'invalid_request'],
    ['POST', '/v1/uploads', { bytes: 0 }, {}, 400, 'invalid_request'],
    ['POST', '/v1/uploads', { bytes: MAX_UPLOAD_BYTES + 1 }, {}, 413, 'upload_too_large'],
    ['POST', '/v1/renders', {}, {}, 400, 'invalid_request'],
    ['POST', '/v1/renders', { uploadId: 'x', quality: '8k' }, {}, 400, 'invalid_request'],
    ['POST', '/v1/renders', { uploadId: 'x'.repeat(2_000_000) }, {}, 400, 'invalid_request'],
    ['PUT', '/files/uploads/x?expires=9&signature=00', {}, {}, 401, 'unauthorized'],
  ])('answers %s %s with a useful error', async (method, path, body, headers, status, code) => {
    const response = await call(method, path, body, headers);
    expect(response).toMatchObject({ status, body: { error: { code } } });
    expect(response.body.error.message).toMatch(/\w/);
  });

  it('answers broken JSON with an error', async () => {
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    const response = await app.request('/v1/renders', { method: 'POST', headers, body: '{' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('logs unexpected errors without showing them', async () => {
    h.store.close();
    const { status, body } = await call('GET', '/v1/account');
    expect([status, body.error.code]).toEqual([500, 'internal']);
    expect(logged).toContain('request failed');
    h = await harness();
  });

  it('describes every route', async () => {
    const { paths, components } = (await call('GET', '/openapi.json')).body;
    const routes = Object.entries(paths).flatMap(([path, methods]) =>
      Object.keys(methods as object).map((method) => `${method} ${path}`),
    );
    expect(routes.sort()).toEqual([
      'delete /v1/account',
      'delete /v1/renders/{id}',
      'delete /v1/uploads/{id}',
      'get /v1/account',
      'get /v1/offer',
      'get /v1/preset-categories',
      'get /v1/presets',
      'get /v1/renders',
      'get /v1/renders/{id}',
      'get /v1/renders/{id}/frame.jpg',
      'post /v1/accounts',
      'post /v1/checkout',
      'post /v1/renders',
      'post /v1/renders/{id}/retry',
      'post /v1/uploads',
    ]);
    expect(components.securitySchemes.apiKey.scheme).toBe('bearer');
    // Nothing in it is chosen at random.
    expect((await call('GET', '/openapi.json')).body).toMatchObject({ paths, components });
  });

  it('has a guide for agents that only offers what is for sale', async () => {
    const guide = async () => (await app.request('/llms.txt')).text();
    const text = await guide();
    expect(text).toContain('/openapi.json');
    expect(text).toContain('720p at 60 fps for 1 credit,');
    expect(text).toContain('The link works for 5 minutes.');
    expect(text).toContain('works for\n   60 minutes');
    expect(text).toContain('downloaded 10 times a day');
    expect(text).toContain('not for sale');
    expect(text).not.toContain('/v1/checkout');
    await h.close();
    h = await harness({ creditsForSale: true });
    start();
    expect(await guide()).toContain('POST /v1/checkout');
  });
});

describe('with a role', () => {
  const statuses = async (role: 'public' | 'back', paths: string[]) => {
    const { service, signIn } = h;
    const half = createApp({ service, signIn, role, clientIp: () => '192.0.2.5', log: () => {} });
    half.get('/v1/back/worker/owners', (c) => c.text('owners'));
    half.get('/index.html', (c) => c.text('the page'));
    return Promise.all(paths.map(async (path) => (await half.request(path)).status));
  };
  const back = ['/v1/back/worker/owners', '/v1/%62ack/worker/owners'];

  it('answers only what is for visitors', async () => {
    expect(await statuses('public', ['/v1/offer', '/v1/presets'])).toEqual([200, 200]);
    expect(await statuses('public', [...back, '/index.html', '/mcp/x'])).toEqual(
      Array(4).fill(404),
    );
  });

  it('answers only what is for the back', async () => {
    expect(await statuses('back', back)).toEqual([200, 200]);
    const others = ['/v1/offer', '/v1/back/../offer', '/v1/account', '/mcp', '/v1/back', '/'];
    expect(await statuses('back', others)).toEqual(Array(6).fill(404));
  });
});
