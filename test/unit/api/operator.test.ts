import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../src/api/app.ts';
import { operatorRoutes } from '../../../src/api/operator.ts';
import { FREE_SPEC, harness, inOrder, PAID_SPEC } from '../service/harness.ts';

const TOKEN = 'operator-token-0123456789-0123456789';
const random = { mode: 'random', filter: {} } as const;
let h: Awaited<ReturnType<typeof harness>>;
let app: ReturnType<typeof createApp>;
const setUp = async (options: Parameters<typeof harness>[0]) => {
  h = await harness(options);
  const log = () => {};
  app = createApp({ service: h.service, signIn: h.signIn, clientIp: () => '192.0.2.9', log });
  app.route('/', operatorRoutes({ service: h.service, token: TOKEN, log, now: () => h.clock.now }));
};
beforeEach(() => setUp({ startingCredits: 5 }));
afterEach(() => h.close());

const post = async (path: string, body?: unknown, token = TOKEN) =>
  app.request(`/v1/back/${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const pause = async (ms: number) =>
  (await post('pause', { until: new Date(h.clock.now + ms).toISOString() })).status;
const order = async (spec = FREE_SPEC, uploadId?: string) =>
  h.service.createRender(h.caller, {
    ...{ uploadId: uploadId ?? (await h.upload()), spec, selection: random },
  });

it.each(['clean-up', 'pause', 'take-down'])('lets nobody else call %s', async (path) => {
  expect((await post(path, {}, 'wrong')).status).toBe(401);
});

describe('clean-up', () => {
  it('deletes what is past its time, also when it runs twice at once', async () => {
    const { id } = await order();
    await h.worker.runOnce();
    const video = await h.videoOf(id);
    h.clock.now += 31 * 24 * 60 * 60 * 1000;
    const answers = await Promise.all([post('clean-up'), post('clean-up')]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(await h.storage.exists(video)).toBe(false);
  });

  it('says so if something is left', async () => {
    await order();
    await h.worker.runOnce();
    h.clock.now += 31 * 24 * 60 * 60 * 1000;
    vi.spyOn(h.storage, 'delete').mockRejectedValue(new Error('no right to'));
    expect((await post('clean-up')).status).toBe(500);
  });
});

describe('pause', () => {
  const refused = { code: 'busy' };

  it('takes nothing new until it ends, and finishes the rest', async () => {
    const uploadId = await h.upload();
    const waiting = await order();
    expect(await pause(60_000)).toBe(200);
    await expect(h.service.createAccount('192.0.2.7')).rejects.toMatchObject(refused);
    // Without a sale, credits were given away too.
    for (const spec of [FREE_SPEC, PAID_SPEC]) {
      await expect(order(spec, uploadId)).rejects.toMatchObject(refused);
    }
    await expect(h.upload()).rejects.toMatchObject(refused);
    await h.worker.runOnce();
    expect((await h.service.getRender(h.account, waiting.id)).status).toBe('done');
    h.clock.now += 60_000;
    await h.service.createAccount('192.0.2.7');
    await order(FREE_SPEC, uploadId);
  });

  it('still answers an order that was sent before', async () => {
    const caller = { ...h.caller, idempotencyKey: 'mine' };
    const request = { uploadId: await h.upload(), spec: FREE_SPEC, selection: random };
    const { id } = await h.service.createRender(caller, request);
    await pause(60_000);
    expect((await h.service.createRender(caller, request)).id).toBe(id);
  });

  it('can be ended early', async () => {
    await pause(60_000);
    await pause(-1000);
    await h.service.createAccount('192.0.2.7');
  });

  it('goes on with videos for credits that were bought', async () => {
    await h.close();
    await setUp({ startingCredits: 5, creditsForSale: true });
    await pause(60_000);
    await expect(order()).rejects.toMatchObject(refused);
    // Its song can be sent, too.
    expect((await order(PAID_SPEC)).status).toBe('queued');
  });

  it('refuses one that is too long, or no time', async () => {
    expect(await pause(3 * 24 * 60 * 60 * 1000)).toBe(400);
    const wrong = [undefined, {}, { until: 'tomorrow' }, { until: 5 }];
    expect(await inOrder(wrong, async (body) => (await post('pause', body)).status)).toEqual(
      Array(4).fill(400),
    );
    await h.service.createAccount('192.0.2.7');
  });
});

describe('take-down', () => {
  const FILE = { status: 200 };

  it('deletes a song and all its videos by a link to one of them, and nothing else', async () => {
    const uploadId = await h.upload();
    const [first, second, other] = await inOrder([uploadId, uploadId, undefined], async (song) => {
      const { id } = await order(FREE_SPEC, song);
      await h.worker.runOnce();
      return { id, key: await h.videoOf(id) };
    });
    if (!first || !second || !other) throw new Error('Not made');
    const link = h.service.videoUrl(await h.service.getRender(h.account, first.id));
    h.clock.now += 60 * 60 * 1000;
    // Twice, as if the answer got lost.
    for (const _ of [1, 2]) {
      const response = await post('take-down', { video: link });
      expect(response).toMatchObject(FILE);
      expect(await response.json()).toEqual({ accountId: h.account.id, uploadId, videos: 2 });
    }
    const keys = [first.key, second.key, other.key, `uploads/${uploadId}`];
    const left = await inOrder(keys, (key) => h.storage.exists(key));
    expect(left).toEqual([false, false, true, false]);
    expect(h.service.videoUrl(await h.service.getRender(h.account, second.id))).toBeNull();
    // The rest of the account goes on.
    expect((await order(PAID_SPEC)).status).toBe('queued');
  });

  // Ids are random and can look like these.
  describe.each(['ren_a--b', 'ren_--ab', 'ren_ab--'])('of %s', (id) => {
    it.each<[string, (key: string) => Promise<string> | string]>([
      ['its id', () => id],
      ['the name of its file', (key) => key.replace('videos/', '')],
      [
        'a link',
        async () => h.service.videoUrl(await h.service.getRender(h.account, id)) ?? 'no link',
      ],
    ])('works by %s', async (_, nameOf) => {
      await h.store.createRender({
        ...{ id, accountId: h.account.id, uploadId: await h.upload(), ip: 'x' },
        ...{ spec: FREE_SPEC, selection: { ...random, seed: 1 }, credits: 0 },
        ...{ idempotencyKey: null, requestHash: '', createdAt: h.clock.now },
      });
      await h.worker.runOnce();
      const key = await h.videoOf(id);
      expect(await h.storage.exists(key)).toBe(true);
      expect([await h.store.isFileKnown(key), await h.store.ownerOf(key)]).toEqual([
        true,
        h.account.id,
      ]);
      expect(await post('take-down', { video: await nameOf(key) })).toMatchObject(FILE);
      expect(await h.storage.exists(key)).toBe(false);
    });
  });

  it('closes the account as well, also one that is closed already', async () => {
    const { id } = await order();
    await h.worker.runOnce();
    const video = await h.videoOf(id);
    const waiting = await order();
    for (const _ of [1, 2]) {
      expect(await post('take-down', { video: id, closeAccount: true })).toMatchObject(FILE);
    }
    expect(await h.storage.exists(video)).toBe(false);
    expect((await h.store.render(waiting.id, h.account.id))?.error?.code).toBe('canceled');
    await expect(order()).rejects.toMatchObject({ code: 'conflict' });
  });

  it('says why a waiting video is not made', async () => {
    const { id } = await order();
    await post('take-down', { video: id });
    const { error } = await h.service.getRender(h.account, id);
    expect(error).toEqual({ code: 'canceled', message: 'We took this down' });
  });

  it('says when there is no such video, or no name of one', async () => {
    expect((await post('take-down', { video: 'ren_nothing' })).status).toBe(404);
    for (const body of [undefined, {}, { video: '' }, { video: 'https://example.com/?a=1' }]) {
      expect((await post('take-down', body)).status).toBe(400);
    }
  });
});
