import type { Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import type { Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { type DownloadLimits, Downloads } from '../../../src/api/downloads.ts';
import { pageRoutes } from '../../../src/api/files.ts';
import { listen } from '../../../src/api/listen.ts';
import { operatorRoutes } from '../../../src/api/operator.ts';
import { HEALTH_CHECKS_PER_MINUTE, REQUESTS_PER_MINUTE } from '../../../src/api/requests.ts';
import { hasToken, workerRoutes } from '../../../src/api/worker.ts';
import { healthRoutes } from '../../../src/health.ts';
import { FakePayments } from '../../../src/payments/fake.ts';
import { RenderBudget } from '../../../src/service/budget.ts';
import { LocalQueue } from '../../../src/service/queue.ts';
import { DAY, harness } from '../service/harness.ts';

const MB = 1e6;
const MINUTE = 60_000;
const token = 'a-token-for-the-worker-of-40-characters!';
const operatorToken = 'a-token-for-schedules-of-32-or-more';
const asOperator = { method: 'POST', headers: { authorization: `Bearer ${operatorToken}` } };
const asWorker = { headers: { authorization: `Bearer ${token}` } };
let h: Awaited<ReturnType<typeof harness>>;
let payments: FakePayments;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  h = await harness();
  start({ total: 5 * MB, perNetwork: 1 * MB });
});
afterEach(() => h.close());

/** The header `from` says who a request is from. */
function start(limits: Partial<DownloadLimits> = {}) {
  const { service, signIn, store, storage, catalog } = h;
  const now = () => h.clock.now;
  payments = new FakePayments('http://x');
  app = createApp({
    ...{ service, signIn, payments, now, log: () => {} },
    clientIp: (c: Context) => c.req.header('from') ?? 'someone',
    isWorker: hasToken(token),
    isOperator: hasToken(operatorToken),
    downloads: new Downloads(limits, now),
  });
  const budget = new RenderBudget(store);
  const queue = new LocalQueue({ store, storage, copies: 1, budget, now });
  const options = {
    queue,
    store,
    storage,
    catalog,
    token,
    now,
    filesUrl: 'https://x',
    log: () => {},
  };
  app.route('/', workerRoutes(options));
  app.route('/', operatorRoutes({ service, now, token: operatorToken, log: () => {} }));
  app.route('/', healthRoutes({ commit: 'c', store, now }));
  app.route('/', pageRoutes());
}

/** The status, or that there was no answer. */
async function get(path: string, from: string, init: RequestInit = {}) {
  const response = await app.request(path, { ...init, headers: { from, ...init.headers } });
  await response.arrayBuffer();
  return response.headers.has('x-hono-already-sent') ? 'closed' : response.status;
}

/** How often each status came back. */
async function askMany(path: string, from: string, times: number, init?: RequestInit) {
  const counts: Record<string, number> = {};
  for (let i = 0; i < times; i++) {
    const status = await get(path, from, init);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

/** What the payment provider sends after somebody has paid. */
async function payment(): Promise<RequestInit> {
  const { url } = await payments.createCheckout(h.account.id);
  const { body = '', signature = '' } = Object.fromEntries(new URL(url).searchParams);
  return { method: 'POST', body, headers: { 'stripe-signature': signature } };
}

/** Asks for /v1/back/health so many times, one after the other, until the connection is closed. */
async function overConnection(server: Server, times: number) {
  const { port } = server.address() as AddressInfo;
  const socket = connect(port, '127.0.0.1');
  const closed = new Promise((done) => socket.on('close', done));
  const ask = () => socket.write('GET /v1/back/health HTTP/1.1\r\nHost: x\r\n\r\n');
  let [answers, bytes] = [0, 0];
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    bytes += chunk.byteLength;
    if (!chunk.includes('waitingSeconds')) return;
    if (++answers < times) ask();
    else socket.destroy();
  });
  ask();
  await closed;
  return { answers, bytes };
}

describe('many requests from one address', { timeout: 20_000 }, () => {
  it.each([
    ['/v1/back/health', {}],
    ['/v1/back/worker/owners', {}],
    ['/v1/back/worker/none', { headers: { authorization: 'Bearer wrong' } }],
    ['/v1/back/webhooks/none', {}],
    ['/v1/back/webhooks/payments', { method: 'POST', body: '{}' }],
    ['/index.html', {}],
  ])('to %s leave the others theirs', async (path, init) => {
    await askMany(path, 'first', 6000, init);
    expect([await get('/', 'second'), await get('/v1/offer', 'second')]).toEqual([200, 200]);
    // Our own go on, also from the same address.
    expect(await get('/v1/back/worker/owners', 'first', asWorker)).toBe(200);
    expect(await get('/v1/back/webhooks/payments', 'stripe', await payment())).toBe(204);
  });

  it('are first refused, and then not answered for the rest of the day', async () => {
    const answers = await askMany('/index.html', 'first', 2000);
    expect(answers[200]).toBeLessThan(120);
    expect(answers[429]).toBe(1000);
    h.clock.now += MINUTE;
    expect(await askMany('/index.html', 'first', 100)).toEqual({ closed: 100 });
    h.clock.now += DAY;
    expect(await get('/index.html', 'first')).toBe(200);
  });

  it('have a limit a minute, whatever they are for', async () => {
    start();
    const all = await askMany('/none', 'first', REQUESTS_PER_MINUTE);
    expect(all).toEqual({ 404: REQUESTS_PER_MINUTE });
    expect(await get('/', 'first')).toBe('closed');
    expect(await get('/v1/back/worker/owners', 'first')).toBe('closed');
    expect(await get('/v1/back/health', 'first')).toBe(200);
    expect(await get('/', 'second')).toBe(200);
    h.clock.now += MINUTE;
    expect(await get('/', 'first')).toBe(200);
  });

  it('are closed without a word', async () => {
    const server = await listen(app.fetch, { port: 0, host: '127.0.0.1' });
    try {
      const got = await overConnection(server, HEALTH_CHECKS_PER_MINUTE + 1);
      expect(got.answers).toBe(HEALTH_CHECKS_PER_MINUTE);
      expect(await overConnection(server, 1)).toEqual({ answers: 0, bytes: 0 });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('at the limit of the day', { timeout: 20_000 }, () => {
  beforeEach(async () => {
    for (const from of ['a', 'b', 'c', 'd', 'e']) await askMany('/app.js', from, 60);
    expect([await get('/', 'someone'), await get('/v1/offer', 'someone')]).toEqual([503, 503]);
  });

  it('a schedule can still clean up and pause', async () => {
    const pause = {
      ...asOperator,
      body: JSON.stringify({ until: new Date(h.clock.now + MINUTE) }),
    };
    expect(await get('/v1/back/pause', 'someone', pause)).toBe(200);
    await expect(h.service.createAccount('192.0.2.8')).rejects.toMatchObject({ code: 'busy' });
    expect(await askMany('/v1/back/clean-up', 'someone', 700, asOperator)).toEqual({ 200: 700 });

    const wrong = { method: 'POST', headers: { authorization: `Bearer ${token}` } };
    expect(await get('/v1/back/clean-up', 'someone', wrong)).toBe(503);
    expect(await get('/v1/offer', 'someone', { headers: asOperator.headers })).toBe(503);
  });

  it('payments and the worker go on, once they have shown that it is them', async () => {
    const credits = async () => (await h.store.account(h.account.id))?.credits ?? 0;
    const before = await credits();
    expect(await get('/v1/back/webhooks/payments', 'stripe', await payment())).toBe(204);
    expect(await credits()).toBeGreaterThan(before);
    expect(await askMany('/v1/back/worker/owners', 'worker', 7000, asWorker)).toEqual({
      200: 7000,
    });

    const signed = await payment();
    const wrong = { ...signed, headers: { 'stripe-signature': '00' } };
    expect(await get('/v1/back/webhooks/payments', 'someone', wrong)).toBe(503);
    expect(await get('/v1/back/webhooks/none', 'someone')).toBe(503);
    expect(await get('/v1/back/worker/owners', 'someone')).toBe(503);
    // There are no files here, so it gets as far as a 404.
    expect(await get('/files/uploads/x', 'worker', asWorker)).toBe(404);
    expect(await get('/files/uploads/x', 'someone')).toBe(503);
    expect(await get('/v1/back/worker/../../offer', 'someone', asWorker)).toBe(503);
  });

  it('health checks go on, for ten monitors that share an address', async () => {
    for (let minute = 0; minute < 3; minute++) {
      expect(await askMany('/v1/back/health', 'monitors', 120)).toEqual({ 200: 120 });
      expect(await get('/v1/back/health', 'monitors')).toBe('closed');
      expect(await get('/v1/back/health', 'another')).toBe(200);
      h.clock.now += MINUTE;
    }
  });
});
