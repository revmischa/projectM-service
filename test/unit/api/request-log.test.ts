import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { fileRoutes } from '../../../src/api/files.ts';
import { RequestLog } from '../../../src/api/request-log.ts';
import { createLog } from '../../../src/log.ts';
import { FakePayments } from '../../../src/payments/fake.ts';
import { authenticator } from '../service/authenticator.ts';
import { harness, id } from '../service/harness.ts';
import { fakeProvider } from '../service/provider.ts';

const ORIGIN = 'https://videos.example';
const IP = '192.0.2.77';
let h: Awaited<ReturnType<typeof harness>>;
let provider: Awaited<ReturnType<typeof fakeProvider>>;
let app: ReturnType<typeof createApp>;
let requestLog: RequestLog;
let lines: string[];
const logged = () => lines.map((line) => JSON.parse(line));
const messages = () => logged().map(({ message }) => message);

beforeEach(async () => {
  lines = [];
  const log = createLog((line) => lines.push(line));
  provider = await fakeProvider(`${ORIGIN}/v1/session/google/callback`);
  h = await harness({ log, baseUrl: ORIGIN, google: provider.google, startingCredits: 1 });
  const now = () => h.clock.now;
  requestLog = new RequestLog(log, now);
  const payments = new FakePayments(ORIGIN);
  const { service, signIn, storage } = h;
  app = createApp({ service, signIn, payments, clientIp: () => IP, log, requestLog, now });
  app.route(
    '/',
    fileRoutes(storage, {
      ...{ now, samples: h.dir },
      isKnown: (key) => h.store.isFileKnown(key),
      ownerOf: (key) => h.store.ownerOf(key),
    }),
  );
  lines.length = 0;
});
afterEach(async () => {
  await h.close();
  await provider.close();
});

const read = async (answer: Response | Promise<Response>) =>
  JSON.parse(await (await answer).text());
const newKey = async (): Promise<string> =>
  (await read(app.request('/v1/accounts', { method: 'POST' }))).apiKey;
const withKey = (key: string) => ({
  authorization: `Bearer ${key}`,
  'content-type': 'application/json',
});

describe('the log of requests', () => {
  it('counts them by route, status and refusal', async () => {
    const headers = withKey(await newKey());
    for (const name of ['a', 'b']) await app.request(`/v1/renders/${name}`, { headers });
    await app.request('/v1/account');
    await app.request('/wp-admin/secret');
    lines.length = 0;
    h.clock.now += 60_000;
    await app.request('/v1/renders', { headers });
    // Not whose request happened to be the last.
    expect(logged()).toEqual([
      {
        ...{ time: expect.any(String), level: 'info', message: 'requests', seconds: 60 },
        counts: {
          'POST /v1/accounts 201': 1,
          'GET /v1/renders/:id 404 not_found': 2,
          'GET /v1/account 401 unauthorized': 1,
          'other 404': 1,
          'GET /v1/renders 200': 1,
        },
      },
    ]);
    requestLog.flush();
    expect(lines).toHaveLength(1);
  });

  it('gives slow ones a line, and what happens in one the same id as its answer', async () => {
    const headers = withKey(await newKey());
    lines.length = 0;
    const listRenders = h.service.listRenders.bind(h.service);
    h.service.listRenders = async (...args) => {
      h.clock.now += 4000;
      return listRenders(...args);
    };
    const slow = await app.request('/v1/renders', { headers });
    h.service.listRenders = async () => {
      throw new Error('broken');
    };
    const broken = await app.request('/v1/renders', { headers });
    const route = 'GET /v1/renders';
    const accountId = expect.stringMatching(/^acc_/);
    expect(logged()).toEqual([
      {
        ...{ time: expect.any(String), level: 'info', message: 'slow request', accountId },
        ...{ requestId: slow.headers.get('x-request-id'), route, status: 200, ms: 4000 },
      },
      {
        ...{ time: expect.any(String), level: 'error', message: 'request failed', accountId },
        ...{ requestId: broken.headers.get('x-request-id'), route },
        error: expect.stringContaining('Error: broken'),
      },
    ]);
    expect(slow.headers.get('x-request-id')).not.toBe(broken.headers.get('x-request-id'));
  });

  it('has our mistakes in tools for agents, which are only an answer to them', async () => {
    const headers = {
      ...withKey(await newKey()),
      accept: 'application/json, text/event-stream',
    };
    lines.length = 0;
    h.service.createUpload = async () => {
      throw new Error('broken');
    };
    const call = (name: string, args = {}) =>
      app.request('/mcp', {
        ...{ method: 'POST', headers },
        body: JSON.stringify({
          ...{ jsonrpc: '2.0', id: 1, method: 'tools/call' },
          params: { name, arguments: args },
        }),
      });
    const broken = await call('create_upload', { bytes: 4 });
    expect(await broken.text()).toContain('Something went wrong on our side');
    await call('get_render', { id: 'missing' });
    expect(logged()).toMatchObject([
      {
        ...{ level: 'error', message: 'request failed', route: 'POST /mcp', tool: 'create_upload' },
        ...{ requestId: broken.headers.get('x-request-id') },
        error: expect.stringContaining('Error: broken'),
      },
    ]);
  });

  it('only has accounts that were really made', async () => {
    const addSession = h.store.addSession.bind(h.store);
    h.store.addSession = async () => {
      throw new Error('broken');
    };
    await expect(h.signIn.start(undefined, IP)).rejects.toThrow('broken');
    expect(messages()).toEqual([]);
    h.store.addSession = addSession;
    await h.signIn.start(undefined, IP);
    expect(messages()).toEqual(['account made']);
  });

  it('says what happens, but no secrets, addresses or names', async () => {
    const secrets = new Map<string, string>([
      ['address', IP],
      ['address of the first account', '192.0.2.1'],
      ['name of a preset', 'p3'],
    ]);
    const key = await newKey();
    secrets.set('key', key);
    const post = async (path: string, body?: unknown, headers: Record<string, string> = {}) =>
      app.request(path, {
        method: 'POST',
        headers: { ...withKey(key), ...headers },
        body: JSON.stringify(body ?? {}),
      });
    const upload = await read(post('/v1/uploads', { bytes: 8 }));
    secrets.set('upload link', new URL(upload.url).search);
    await app.request(upload.url, { method: 'PUT', body: 'the song' });
    const presets = { mode: 'list', ids: [id(3)] };
    const asked = { uploadId: upload.id, presets };
    const repeat = { 'idempotency-key': 'my-secret-project' };
    secrets.set('idempotency key', 'my-secret-project');
    const { id: renderId } = await read(post('/v1/renders', asked, repeat));
    await post('/v1/renders', asked, repeat);
    await h.worker.runOnce();
    const path = `/v1/renders/${renderId}`;
    const { videoUrl } = await read(app.request(path, { headers: withKey(key) }));
    secrets.set('video link', new URL(videoUrl).search);
    await (await app.request(videoUrl)).text();
    await app.request(path, { method: 'DELETE', headers: withKey(key) });

    // On the website, with a passkey and then with Google.
    let cookie = '';
    const visit = async (method: string, path: string, body?: unknown) => {
      const account = await h.signIn.account(cookie.split('=')[1]);
      const headers = { origin: ORIGIN, cookie, 'content-type': 'application/json' };
      const response = await app.request(path, {
        ...{ method, headers: { ...headers, 'x-account': account?.id ?? '' } },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const set = response.headers.get('set-cookie')?.split(';')[0];
      if (set) {
        cookie = set;
        secrets.set(`cookie ${secrets.size}`, set.split('=')[1] ?? '');
      }
      return response;
    };
    await visit('POST', '/v1/session');
    const device = authenticator(ORIGIN);
    const options = await read(visit('POST', '/v1/session/passkeys/options'));
    secrets.set('challenge', options.challenge);
    await visit('POST', '/v1/session/passkeys', device.create(options));
    const { apiKey } = await read(visit('POST', '/v1/session/key'));
    secrets.set('second key', apiKey);
    const replaced = await read(visit('POST', '/v1/session/key?replace=true'));
    secrets.set('third key', replaced.apiKey);
    await visit('DELETE', '/v1/session/key');
    // An answer to another challenge.
    const signIn = await read(visit('POST', '/v1/session/sign-in/options'));
    secrets.set('expected challenge', signIn.challenge);
    const chosen = 'anything-that-someone-sent';
    secrets.set('sent challenge', chosen);
    const wrong = await visit('POST', '/v1/session/sign-in', device.get({ challenge: chosen }));
    expect(wrong.status).toBe(401);
    expect((await visit('DELETE', '/v1/account')).status).toBe(204);
    // The second one is refused.
    provider.subject = 'someone-at-google';
    secrets.set('Google id', provider.subject);
    for (const wrongKey of [false, true]) {
      provider.wrongKey = wrongKey;
      cookie = '';
      const { url } = await read(visit('POST', '/v1/session/google'));
      const back = await fetch(url, { redirect: 'manual' });
      const { pathname, search, searchParams } = new URL(back.headers.get('location') ?? '');
      await visit('GET', `${pathname}${search}`);
      secrets.set(`code ${wrongKey}`, searchParams.get('code') ?? '');
      secrets.set(`state ${wrongKey}`, searchParams.get('state') ?? '');
    }
    requestLog.flush();

    expect(messages()).toEqual([
      'account made',
      'upload made',
      'render queued',
      'render started',
      'render done',
      'render finished',
      'video deleted',
      'account made',
      'sign-in added',
      'key made',
      'key made',
      'key deleted',
      'sign-in failed',
      'account deleted',
      'account made',
      'sign-in added',
      'sign-in failed',
      'requests',
    ]);
    // Our ids are random, and can have the short name of a preset in them.
    const all = lines.join('').replace(/(acc|upl|ren)_[\w-]{24}/g, '');
    expect(all).not.toMatch(/(acc|upl|ren)_/);
    for (const [name, secret] of secrets) {
      expect(secret.length, name).toBeGreaterThan(1);
      expect(all.includes(secret), name).toBe(false);
    }
  });
});
