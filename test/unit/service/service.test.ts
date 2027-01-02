import { readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toOffer } from '../../../src/api/schemas.ts';
import { RenderError } from '../../../src/render/render.ts';
import { RenderBudget, type RenderLimits } from '../../../src/service/budget.ts';
import { FAILURES, LocalQueue } from '../../../src/service/queue.ts';
import type { PresetSelection } from '../../../src/service/selection.ts';
import {
  BILLED_UPLOADS_PER_DAY,
  BILLED_UPLOADS_PER_DAY_PER_IP,
  UPLOADS_PER_DAY,
  UPLOADS_PER_DAY_PER_IP,
} from '../../../src/service/tiers.ts';
import { TROUBLES } from '../../../src/service/troubles.ts';
import { uploadKey, videoKey } from '../../../src/storage/storage.ts';
import { DAY, FREE_SPEC, harness, id, inOrder, PAID_SPEC } from './harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {
  h = await harness({ startingCredits: 5 });
});
afterEach(async () => h.close());

const random: PresetSelection = { mode: 'random', seed: 1, filter: {} };
const credits = async () => (await h.store.account(h.account.id))?.credits;
const code = (code: string) => expect.objectContaining({ code });

async function finished(spec = FREE_SPEC, selection = random) {
  const uploadId = await h.upload();
  const { id } = await h.service.createRender(h.caller, { uploadId, spec, selection });
  await h.worker.runOnce();
  return h.service.getRender(h.account, id);
}

describe('accounts', () => {
  it('authenticates with the key it handed out', async () => {
    const { account, apiKey } = await h.service.createAccount('192.0.2.7');
    expect(await h.service.authenticate(apiKey)).toEqual(account);
    await expect(h.service.authenticate(`${apiKey}x`)).rejects.toThrow(code('unauthorized'));
  });

  it('limits new accounts per IP address', async () => {
    for (let i = 0; i < 20; i++) await h.service.createAccount('192.0.2.8');
    await expect(h.service.createAccount('192.0.2.8')).rejects.toThrow(code('rate_limited'));
    await h.service.createAccount('192.0.2.7');
  });

  it('gives free credits once a day per IP address', async () => {
    const credits = async () => (await h.service.createAccount('192.0.2.6')).account.credits;
    expect([await credits(), await credits()]).toEqual([5, 0]);
    h.clock.now += DAY + 1;
    expect(await credits()).toBe(5);
  });

  it('counts requests that come in at the same moment', async () => {
    const all = Array.from({ length: 25 }, () => h.service.createAccount('192.0.2.9'));
    const made = (await Promise.allSettled(all)).filter((it) => it.status === 'fulfilled');
    expect(made).toHaveLength(20);
    expect(made.filter(({ value }) => value.account.credits > 0)).toHaveLength(1);

    const upload = () => h.service.createUpload({ account: h.account, ip: '192.0.2.9' }, 4);
    const uploads = await Promise.allSettled(Array.from({ length: 60 }, upload));
    const { length } = uploads.filter((it) => it.status === 'fulfilled');
    expect(length).toBe(UPLOADS_PER_DAY);
  });

  it("hides other people's uploads and videos", async () => {
    const { account: other } = await h.service.createAccount('192.0.2.7');
    const render = await finished();
    await expect(h.service.getRender(other, render.id)).rejects.toThrow(code('not_found'));
    await expect(h.service.deleteVideo(other, render.id)).rejects.toThrow(code('not_found'));
    const request = { uploadId: render.uploadId, spec: FREE_SPEC, selection: random };
    await expect(h.service.createRender({ ...h.caller, account: other }, request)).rejects.toThrow(
      code('not_found'),
    );
  });
});

describe('payments', () => {
  const buy = async (payment: string, accountId = h.account.id) =>
    h.service.handlePayment({
      ...{ type: 'purchase', accountId, credits: 5, amount: 500 },
      ...{ reference: `stripe:${payment}`, payment },
    });
  /** The messages of one refund have the same name before the dash. */
  const refund = async (id: string, amount: number, { failed = false, payment = 'pi_1' } = {}) => {
    const [name = ''] = id.split('-');
    return h.service.handlePayment({ type: 'refund', id, refund: name, payment, amount, failed });
  };
  const dispute = async (id: string, held: boolean, at: number, payment = 'pi_1') => {
    const [name = ''] = id.split('-');
    return h.service.handlePayment({ type: 'dispute', id, dispute: name, payment, held, at });
  };
  const balance = async () => {
    const account = await h.store.account(h.account.id);
    return [account?.credits, account?.creditsOwed];
  };

  it('takes back the refunded part, once', async () => {
    expect([await buy('pi_1'), await buy('pi_1')]).toEqual([true, false]);
    expect(await balance()).toEqual([10, 0]);
    expect(await refund('a-1', 150)).toBe(true);
    expect(await balance()).toEqual([8, 0]);
    expect([await refund('a-1', 150), await refund('a-2', 150)]).toEqual([false, false]);
    await refund('b', 350);
    expect(await balance()).toEqual([5, 0]);
    // The bank can't take what has been returned already.
    expect(await dispute('c', true, 1)).toBe(false);
    expect(await balance()).toEqual([5, 0]);
  });

  it('gives credits back when a refund fails, in any order', async () => {
    await buy('pi_1');
    await refund('a-1', 200);
    await refund('b-1', 300);
    expect(await balance()).toEqual([5, 0]);
    expect(await refund('b-2', 300, { failed: true })).toBe(true);
    expect(await balance()).toEqual([8, 0]);
    expect(await refund('b-2', 300, { failed: true })).toBe(false);
    // The message that it was made comes last.
    expect(await refund('c-2', 300, { failed: true })).toBe(false);
    expect(await refund('c-1', 300)).toBe(false);
    expect(await balance()).toEqual([8, 0]);
    await refund('d-1', 300);
    expect(await balance()).toEqual([5, 0]);
  });

  it('gives credits back when a dispute is won, even if the messages arrive in the wrong order', async () => {
    await buy('pi_1');
    await dispute('a-1', true, 1);
    // The same news, as the money leaving.
    expect(await dispute('a-2', true, 1)).toBe(false);
    expect(await balance()).toEqual([5, 0]);
    await dispute('a-4', false, 2);
    expect(await balance()).toEqual([10, 0]);
    expect(await dispute('a-5', false, 2)).toBe(false);
    expect([await dispute('a-1', true, 1), await dispute('a-3', true, 2)]).toEqual([false, false]);
    expect(await balance()).toEqual([10, 0]);
  });

  it('keeps the credits of a lost dispute when another one about the same payment is won', async () => {
    await buy('pi_1');
    await dispute('lost-1', true, 1);
    await dispute('won-1', true, 2);
    await dispute('won-2', false, 3);
    expect(await balance()).toEqual([5, 0]);
  });

  it('makes the account owe what it has spent, which the next credits pay for', async () => {
    await buy('pi_1');
    for (let i = 0; i < 2; i++) await finished(PAID_SPEC);
    await refund('a', 500);
    expect(await balance()).toEqual([0, 1]);
    await expect(finished(PAID_SPEC)).rejects.toThrow(code('insufficient_credits'));
    await buy('pi_2');
    expect(await balance()).toEqual([4, 0]);
  });

  it('remembers a refund or dispute that arrives before its purchase', async () => {
    expect(await dispute('a-1', true, 1)).toBe(false);
    expect(await refund('b-1', 100, { payment: 'pi_2' })).toBe(false);
    expect([await buy('pi_1'), await buy('pi_1')]).toEqual([true, false]);
    expect(await balance()).toEqual([5, 0]);
    expect(await dispute('a-1', true, 1)).toBe(false);
    await buy('pi_2');
    expect(await balance()).toEqual([9, 0]);
    await dispute('a-2', false, 2);
    expect(await balance()).toEqual([14, 0]);
  });

  it('forgets payments of other products after 30 days, but nothing about ours', async () => {
    const remembered = async () => {
      const sql = 'SELECT id FROM refunds UNION SELECT id FROM disputes';
      const { rows } = await h.database.query(sql);
      return rows.map(({ id }) => id);
    };
    await buy('pi_1');
    await refund('ours', 100);
    await refund('other', 100, { payment: 'pi_x' });
    await dispute('another', true, 1, 'pi_y');
    h.clock.now += 30 * DAY;
    await h.service.cleanUp();
    expect(await remembered()).toHaveLength(3);
    h.clock.now += 1;
    await h.service.cleanUp();
    expect(await remembered()).toEqual(['ours']);
  });

  it('calls the worker for a new video, and takes the order if that fails', async () => {
    await h.close();
    let rings = 0;
    const logged: string[] = [];
    h = await harness({
      ring: async () => {
        rings++;
        if (rings > 1) throw new Error('no answer');
      },
      log: (message) => logged.push(message),
    });
    const order = async (idempotencyKey: string) => {
      const { account } = await h.service.createAccount(idempotencyKey);
      const uploadId = await h.upload(account);
      const caller = { account, ip: idempotencyKey, idempotencyKey };
      const spec = { quality: '720p', fps: 30, presetSeconds: 30 } as const;
      const selection = { mode: 'random', filter: {} } as const;
      const ask = () => h.service.createRender(caller, { uploadId, spec, selection });
      await ask();
      // The same again is no new work.
      return ask();
    };
    expect((await order('a')).status).toBe('queued');
    expect([rings, logged.includes('could not call the worker')]).toEqual([1, false]);
    expect((await order('b')).status).toBe('queued');
    expect([rings, logged.includes('could not call the worker')]).toEqual([2, true]);
  });

  describe('after deleting the account', () => {
    const logged: [string, Record<string, unknown>][] = [];
    const expired: string[] = [];
    beforeEach(async () => {
      logged.length = 0;
      expired.length = 0;
      await h.close();
      h = await harness({
        log: (message, details = {}) => {
          if (details.level === 'error') logged.push([message, details]);
        },
        expireCheckout: async (id) => {
          expired.push(id);
          if (id === 'paid') throw new Error('It is not open');
        },
      });
    });

    it('closes the payment pages that may still be open', async () => {
      const { account: other } = await h.service.createAccount('192.0.2.7');
      await h.service.addCheckout(h.account.id, 'old');
      h.clock.now += DAY + 1;
      await h.service.cleanUp();
      await h.service.addCheckout(h.account.id, 'paid');
      await h.service.addCheckout(h.account.id, 'open');
      await h.service.addCheckout(other.id, "someone else's");
      await h.service.deleteAccount(h.account);
      expect(expired).toEqual(['paid', 'open']);
      expect(logged.map(([message]) => message)).toEqual(['could not close a payment page']);
      // Asked for before, and only made now.
      await h.service.addCheckout(h.account.id, 'late');
      expect(expired).toEqual(['paid', 'open', 'late']);
    });

    it('reports a payment once, adds no credits, and knows its refund', async () => {
      await h.service.deleteAccount(h.account);
      expect([await buy('pi_1'), await buy('pi_1')]).toEqual([false, false]);
      expect(await balance()).toEqual([0, 0]);
      const details = { level: 'error', accountId: h.account.id, payment: 'pi_1', amount: 500 };
      expect(logged).toEqual([['paid after deleting the account, refund this', details]]);
      expect(await refund('a', 500)).toBe(false);
      expect(await balance()).toEqual([0, 0]);
    });
  });
});

describe('createRender', () => {
  it('needs the file to be uploaded', async () => {
    const { id: uploadId } = await h.service.createUpload(h.caller, 4);
    const request = { uploadId, spec: FREE_SPEC, selection: random };
    await expect(h.service.createRender(h.caller, request)).rejects.toThrow(code('upload_missing'));
  });

  it.each<[string, PresetSelection]>([
    ['an unknown preset', { mode: 'list', ids: [id(1), id(99)], filter: {} }],
    ['a filter without matches', { mode: 'random', seed: 1, filter: { categories: ['C'] } }],
  ])('refuses %s', async (_name, selection) => {
    const request = { uploadId: await h.upload(), spec: FREE_SPEC, selection };
    await expect(h.service.createRender(h.caller, request)).rejects.toThrow(
      code('invalid_request'),
    );
  });

  it('refuses if the account or the upload is deleted while it checks the file', async () => {
    const uploadId = await h.upload();
    const request = { uploadId, spec: PAID_SPEC, selection: random };
    const making = h.service.createRender(h.caller, request);
    const deleting = h.service.deleteUpload(h.account, uploadId);
    await expect(making).rejects.toThrow(code('not_found'));
    await deleting;

    const again = { ...request, uploadId: await h.upload() };
    const late = h.service.createRender(h.caller, again);
    const closing = h.service.deleteAccount(h.account);
    await expect(late).rejects.toThrow(code('not_found'));
    await closing;
    expect(await h.service.listRenders(h.account, 9)).toEqual([]);
    expect(await credits()).toBe(5);
  });

  it('takes credits, and refuses when there are too few', async () => {
    const request = { uploadId: await h.upload(), spec: PAID_SPEC, selection: random };
    await h.service.createRender(h.caller, request);
    expect(await credits()).toBe(2);
    await expect(h.service.createRender(h.caller, request)).rejects.toThrow(
      expect.objectContaining({
        code: 'insufficient_credits',
        details: { cost: 3, available: 2 },
      }),
    );
    expect(await credits()).toBe(2);
  });

  it('charges once for a repeated idempotency key, even at the same moment', async () => {
    const request = { uploadId: await h.upload(), spec: PAID_SPEC, selection: random };
    const caller = { ...h.caller, idempotencyKey: 'abc' };
    const [a, b] = await Promise.all([
      h.service.createRender(caller, request),
      h.service.createRender(caller, request),
    ]);
    const c = await h.service.createRender(caller, request);
    expect(new Set([a.id, b.id, c.id]).size).toBe(1);
    expect(await credits()).toBe(2);
  });

  it('allows one free render at a time and three a day', async () => {
    const request = { uploadId: await h.upload(), spec: FREE_SPEC, selection: random };
    await h.service.createRender(h.caller, request);
    await expect(h.service.createRender(h.caller, request)).rejects.toThrow(code('rate_limited'));
    await h.worker.runOnce();
    await finished();
    expect(await h.service.freeRendersLeft(h.account)).toBe(1);
    const last = await finished();
    await expect(finished()).rejects.toThrow(code('rate_limited'));

    await h.service.deleteVideo(h.account, last.id);
    expect(await h.service.freeRendersLeft(h.account)).toBe(0);
    h.clock.now += DAY + 1;
    expect(await h.service.freeRendersLeft(h.account)).toBe(3);
  });

  it('limits free renders per IP address across accounts', async () => {
    const tryOne = async () => {
      const { account } = await h.service.createAccount('192.0.2.7');
      const request = { uploadId: await h.upload(account), spec: FREE_SPEC, selection: random };
      return h.service.createRender({ account, ip: '192.0.2.9' }, request);
    };
    for (let i = 0; i < 10; i++) await tryOne();
    // Someone who hasn't made any has to hear that it isn't about them.
    await expect(tryOne()).rejects.toThrow('from your network today');
  });

  it('refuses a song before it is sent if no video could be made from it', async () => {
    await h.close();
    h = await harness({ limits: { perDay: 4 } });
    for (let i = 0; i < 3; i++) await finished();
    await expect(h.upload()).rejects.toThrow('You get 3 free videos a day');
    const { account } = await h.service.createAccount('192.0.2.7');
    const request = { uploadId: await h.upload(account), spec: FREE_SPEC, selection: random };
    await h.service.createRender({ ...h.caller, account }, request);
    await expect(h.upload(account)).rejects.toThrow('our limit for today');
  });

  it('limits the links to send songs where each use of one costs something', async () => {
    await h.close();
    h = await harness({ limits: { perDay: 4 }, isUploadBilled: true });
    const people = await inOrder([1, 2, 3], (n) => h.service.createAccount(`192.0.2.${n}`));
    const ask = (n: number) =>
      h.service.createUpload({ account: people[n]?.account ?? h.account, ip: `192.0.2.${n}` }, 4);
    const together = await Promise.allSettled(Array.from({ length: 5 }, () => ask(0)));
    expect(together.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
    await expect(ask(0)).rejects.toThrow('You can upload 3 songs in 5 minutes');
    h.clock.now += 5 * 60_000;
    await ask(0);
    await ask(1);
    // Half as many again as there are videos in a day, for everybody together.
    await ask(1);
    await expect(ask(2)).rejects.toThrow('our limit for today');
    h.clock.now += DAY;
    await ask(2);
  });

  it("doesn't let a few use up what everybody together may upload there", async () => {
    await h.close();
    h = await harness({ limits: { perDay: 50 }, isUploadBilled: true });
    const sent: number[] = [];
    for (const n of [1, 2, 3]) {
      const { account } = await h.service.createAccount('192.0.2.8');
      sent[n - 1] = 0;
      for (let i = 0; i < 12; i++) {
        // Or only three links would work at once.
        h.clock.now += 2 * 60_000;
        const asked = h.service.createUpload({ account, ip: '192.0.2.8' }, 4);
        if (await asked.then(Boolean, () => false)) sent[n - 1] = (sent[n - 1] ?? 0) + 1;
      }
    }
    expect(sent).toEqual([BILLED_UPLOADS_PER_DAY, BILLED_UPLOADS_PER_DAY, 0]);
    expect(BILLED_UPLOADS_PER_DAY_PER_IP).toBe(20);
  });

  it('takes a song from someone who still has credits when the free videos are used up', async () => {
    for (let i = 0; i < 3; i++) await finished();
    expect((await finished(PAID_SPEC)).status).toBe('done');
  });

  it('stops at the daily limit for everyone, credits or not', async () => {
    await h.close();
    h = await harness({ startingCredits: 5, limits: { perDay: 1 } });
    await finished();
    await expect(finished(PAID_SPEC)).rejects.toThrow(code('busy'));
    expect(await credits()).toBe(5);
    h.clock.now += DAY + 1;
    expect((await finished(PAID_SPEC)).status).toBe('done');
  });

  it('counts every time something is rendered toward the limit for everyone', async () => {
    await h.close();
    h = await harness({ startingCredits: 5, limits: { perDay: 3 } });
    h.renderer.before = () => {
      throw new RenderError('bad_picture', 'black');
    };
    expect((await finished()).status).toBe('failed');
    expect(h.rendered).toHaveLength(3);
    await expect(finished()).rejects.toThrow(code('busy'));
  });

  it("doesn't count files without audio toward the limit for everyone", async () => {
    await h.close();
    h = await harness({ limits: { perDay: 1 } });
    h.renderer.beforeDecoding = () => {
      throw new RenderError('bad_audio', 'no audio');
    };
    expect((await finished()).error?.code).toBe('bad_audio');
    expect((await finished()).error?.code).toBe('bad_audio');
  });

  it('looks at half as many songs again as it renders, since it has to fetch each', async () => {
    await h.close();
    h = await harness({ limits: { perDay: 2 } });
    h.renderer.beforeDecoding = () => {
      throw new RenderError('bad_audio', 'no audio');
    };
    const waiting = await h.upload();
    for (let i = 0; i < 3; i++) expect((await finished()).error?.code).toBe('bad_audio');
    const order = { uploadId: waiting, spec: FREE_SPEC, selection: random };
    await expect(h.service.createRender(h.caller, order)).rejects.toThrow('our limit for today');
    await expect(h.upload()).rejects.toThrow('our limit for today');
    h.clock.now += DAY + 1;
    // The last song of a day is made as well.
    let songs = 0;
    h.renderer.beforeDecoding = () => {
      if (++songs < 3) throw new RenderError('bad_audio', 'no audio');
    };
    for (const status of ['failed', 'failed', 'done']) {
      expect((await finished()).status).toBe(status);
    }
  });

  it('makes a video that was put back, also if its song was the last of the day', async () => {
    await h.close();
    h = await harness({ limits: { perDay: 2 } });
    h.renderer.beforeDecoding = () => {
      throw new RenderError('bad_audio', 'no audio');
    };
    for (let i = 0; i < 2; i++) await finished();
    h.renderer.beforeDecoding = () => {};
    const request = { uploadId: await h.upload(), spec: FREE_SPEC, selection: random };
    const { id } = await h.service.createRender(h.caller, request);
    const queue = new LocalQueue({
      ...{ store: h.store, storage: h.storage, copies: 2, now: () => h.clock.now },
      budget: new RenderBudget(h.store, { perDay: 2 }),
    });
    expect((await queue.claim('stopping')).job?.id).toBe(id);
    await queue.requeue(id, 'stopping', { countAttempt: false });
    await h.worker.runOnce();
    expect((await h.service.getRender(h.account, id)).status).toBe('done');
    await expect(h.upload()).rejects.toThrow('our limit for today');
  });

  it('notes a song that takes too long to decode once an hour for each account', async () => {
    await h.close();
    const slow = vi.fn();
    h = await harness({ log: (message) => message === TROUBLES.slowSong && slow() });
    h.renderer.beforeDecoding = () => {
      throw new RenderError('slow_audio', 'Decoding took too long');
    };
    for (let i = 0; i < 2; i++) {
      const { error } = await finished();
      expect(error).toEqual({ code: 'slow_audio', message: FAILURES.slow_audio });
    }
    expect(slow).toHaveBeenCalledTimes(1);
    const { account } = await h.service.createAccount('192.0.2.7');
    const request = { uploadId: await h.upload(account), spec: FREE_SPEC, selection: random };
    await h.service.createRender({ ...h.caller, account }, request);
    await h.worker.runOnce();
    expect(slow).toHaveBeenCalledTimes(2);
    h.clock.now += 60 * 60 * 1000 + 1;
    await finished();
    expect(slow).toHaveBeenCalledTimes(3);
  });

  it('limits failed videos per account and address, unless it was our fault', async () => {
    const fail = (error: Error) => {
      h.renderer.before = () => {
        throw error;
      };
    };
    fail(new Error('disk full'));
    for (let i = 0; i < 6; i++) expect((await finished()).error?.code).toBe('internal');
    fail(new RenderError('timeout', 'slow'));
    for (let i = 0; i < 5; i++) await finished(PAID_SPEC);
    await expect(finished(PAID_SPEC)).rejects.toThrow(code('rate_limited'));
    expect(await credits()).toBe(5);

    const other = async () => {
      const { account } = await h.service.createAccount('192.0.2.7');
      const request = { uploadId: await h.upload(account), spec: FREE_SPEC, selection: random };
      await h.service.createRender({ ...h.caller, account }, request);
      await h.worker.runOnce();
    };
    for (let i = 0; i < 5; i++) await other();
    await expect(other()).rejects.toThrow(code('rate_limited'));
    h.clock.now += DAY + 1;
    await other();
  });

  it('takes only so many videos a day from someone that it has no room for', async () => {
    // Enough for a song, and for no video as long as this.
    h.disk.free = 6e9;
    h.renderer.durationSeconds = 900;
    for (let i = 0; i < 10; i++) {
      expect((await finished(PAID_SPEC)).error?.code).toBe('no_room');
    }
    expect(h.rendered).toEqual([]);
    expect(await credits()).toBe(5);
    await expect(finished(PAID_SPEC)).rejects.toThrow(code('busy'));
    h.clock.now += DAY + 1;
    h.disk.free = 1e12;
    expect((await finished(PAID_SPEC)).status).toBe('done');
  });

  it('limits uploads per account and per IP address', async () => {
    expect(UPLOADS_PER_DAY_PER_IP).toBe(2 * UPLOADS_PER_DAY);
    for (let i = 0; i < UPLOADS_PER_DAY; i++) await h.service.createUpload(h.caller, 4);
    await expect(h.service.createUpload(h.caller, 4)).rejects.toThrow(code('rate_limited'));
    const { account } = await h.service.createAccount('192.0.2.7');
    for (let i = 0; i < UPLOADS_PER_DAY; i++)
      await h.service.createUpload({ ...h.caller, account }, 4);
    const third = (await h.service.createAccount('192.0.2.7')).account;
    await expect(h.service.createUpload({ ...h.caller, account: third }, 4)).rejects.toThrow(
      'from your network today',
    );
    await h.service.createUpload({ account: third, ip: '192.0.2.7' }, 4);
  });
});

describe('retryRender', () => {
  const inA: PresetSelection = { mode: 'random', seed: 1, filter: { categories: ['A'] } };

  async function retry(from: string, request: { keep?: string[]; drop?: string[] }) {
    const { id } = await h.service.retryRender(h.caller, from, request);
    await h.worker.runOnce();
    return h.service.getRender(h.account, id);
  }

  it('replaces everything by default', async () => {
    const first = await finished(FREE_SPEC, inA);
    const second = await retry(first.id, {});
    expect(second.presets).toHaveLength(3);
    expect(second.presets?.some((p) => first.presets?.includes(p))).toBe(false);
  });

  it('keeps the rest in place, stays in the filter and never brings back a dropped one', async () => {
    let render = await finished(FREE_SPEC, inA);
    const dropped = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const [first, second, third] = render.presets ?? [];
      dropped.add(second ?? '');
      render = await retry(render.id, { drop: [second ?? ''] });
      expect(render.presets?.[0]).toBe(first);
      expect(render.presets?.[2]).toBe(third);
      expect(dropped).not.toContain(render.presets?.[1]);
      expect(h.catalog.get(render.presets?.[1] ?? '')?.category).toBe('A');
    }
    const kept = render.presets?.[0] ?? '';
    h.clock.now += DAY + 1;
    expect((await retry(render.id, { keep: [kept] })).presets?.[0]).toBe(kept);
  });

  it('refuses while the first is unfinished or when nothing is left', async () => {
    const uploadId = await h.upload();
    const request = { uploadId, spec: FREE_SPEC, selection: random };
    const { id: waiting } = await h.service.createRender(h.caller, request);
    await expect(h.service.retryRender(h.caller, waiting, {})).rejects.toThrow(code('conflict'));
    await h.worker.runOnce();
    const only = await finished(FREE_SPEC, {
      mode: 'random',
      seed: 1,
      filter: { search: 'p13' },
    });
    await expect(h.service.retryRender(h.caller, only.id, {})).rejects.toThrow(
      code('invalid_request'),
    );
  });
});

describe('deleting', () => {
  const request = async (spec = PAID_SPEC) => ({
    ...{ uploadId: await h.upload(), spec, selection: random },
  });

  it('cancels a waiting video and returns the credits, but not a running one', async () => {
    const { id } = await h.service.createRender(h.caller, await request());
    await h.service.deleteVideo(h.account, id);
    expect((await h.service.getRender(h.account, id)).error?.code).toBe('canceled');
    expect(await credits()).toBe(5);
    expect(await h.worker.runOnce()).toBe(false);

    const running = await h.service.createRender(h.caller, await request());
    await h.store.claimRender('worker', h.clock.now + 1000);
    await expect(h.service.deleteVideo(h.account, running.id)).rejects.toThrow(code('conflict'));
    await expect(h.service.deleteAccount(h.account)).rejects.toThrow(code('conflict'));
    expect(await credits()).toBe(2);
  });

  it('lets go of a video whose worker is gone', async () => {
    const start = async () => {
      const uploadId = await h.upload();
      const request = { uploadId, spec: PAID_SPEC, selection: random };
      const { id } = await h.service.createRender(h.caller, request);
      await h.store.claimRender('gone', h.clock.now + 60_000, { now: h.clock.now });
      return id;
    };
    const first = await start();
    await expect(h.service.deleteVideo(h.account, first)).rejects.toThrow(code('conflict'));
    h.clock.now += 60_001;
    await h.service.deleteVideo(h.account, first);
    expect((await h.service.getRender(h.account, first)).error?.code).toBe('canceled');
    expect(await credits()).toBe(5);
    // It comes back after all, and has nothing to say anymore.
    expect(await h.store.renewLease(first, 'gone', h.clock.now + 60_000)).toBe(false);

    const second = await start();
    await expect(h.service.deleteAccount(h.account)).rejects.toThrow(code('conflict'));
    h.clock.now += 60_001;
    await h.service.takeDown(second, { closeAccount: true });
    expect(await h.store.isClosed(h.account.id)).toBe(true);
  });

  it('deletes an upload unless a video still needs it', async () => {
    const waiting = await request();
    const { id } = await h.service.createRender(h.caller, waiting);
    const remove = async (account = h.account) => h.service.deleteUpload(account, waiting.uploadId);
    await expect(remove()).rejects.toThrow(code('conflict'));
    await expect(remove((await h.service.createAccount('192.0.2.7')).account)).rejects.toThrow(
      code('not_found'),
    );
    await h.service.deleteVideo(h.account, id);
    await remove();
    expect(await h.storage.exists(uploadKey(waiting.uploadId))).toBe(false);
    await expect(remove()).rejects.toThrow(code('not_found'));
  });

  it("deletes an account's files and key, and nobody else's", async () => {
    const { account, apiKey } = await h.service.createAccount('192.0.2.7');
    const others = await finished();
    const mine = { uploadId: await h.upload(account), spec: FREE_SPEC, selection: random };
    const { id } = await h.service.createRender({ account, ip: 'x' }, mine);
    await h.worker.runOnce();
    await h.service.createRender({ account, ip: 'x' }, mine);

    await h.service.deleteAccount(account);
    await expect(h.service.authenticate(apiKey)).rejects.toThrow(code('unauthorized'));
    expect(await h.storage.exists(uploadKey(mine.uploadId))).toBe(false);
    expect(await h.storage.exists(await h.videoOf(id))).toBe(false);
    expect(await h.worker.runOnce()).toBe(false);
    expect(await h.storage.exists(await h.videoOf(others.id))).toBe(true);
  });

  it('forgets addresses after a day', async () => {
    await finished();
    const known = () =>
      inOrder(['accounts', 'uploads', 'renders', 'locks'], async (table) => {
        const where = table === 'locks' ? "name LIKE 'network %'" : "ip != ''";
        const sql = `SELECT count(*) AS n FROM ${table} WHERE ${where}`;
        return (await h.database.query(sql)).rows[0]?.n;
      });
    h.clock.now += DAY;
    await h.service.cleanUp();
    expect(await known()).toEqual([1, 1, 1, 1]);
    h.clock.now += 1;
    await h.service.cleanUp();
    expect(await known()).toEqual([0, 0, 0, 0]);
  });
});

describe('videos', () => {
  it('links to the video until it is deleted', async () => {
    const render = await finished();
    expect(h.service.videoUrl(render)).toContain(await h.videoOf(render.id));
    await h.service.deleteVideo(h.account, render.id);
    expect(h.service.videoUrl(await h.service.getRender(h.account, render.id))).toBeNull();
    expect(await h.storage.exists(await h.videoOf(render.id))).toBe(false);
  });

  describe('with a limit on what is stored', () => {
    /** Each video of the harness is "video of song". */
    const VIDEO = 13;
    const limited = async (limits: RenderLimits) => {
      await h.close();
      h = await harness({ startingCredits: 100, limits });
    };

    it('refuses new ones from an account that has its share, until it makes room', async () => {
      await limited({ storedBytesPerAccount: 2 * VIDEO });
      const first = await finished(PAID_SPEC);
      await finished(PAID_SPEC);
      const full = expect.objectContaining({
        code: 'rate_limited',
        message: expect.stringContaining('Delete some'),
      });
      await expect(finished(PAID_SPEC)).rejects.toThrow(full);
      await expect(
        h.service.retryRender(h.caller, first.id, { keep: [], drop: [] }),
      ).rejects.toThrow(full);
      const { account } = await h.service.createAccount('192.0.2.9');
      const request = { uploadId: await h.upload(account), spec: FREE_SPEC, selection: random };
      await h.service.createRender({ account, ip: '192.0.2.9' }, request);
      await h.worker.runOnce();

      await h.service.deleteVideo(h.account, first.id);
      expect((await finished(PAID_SPEC)).status).toBe('done');
    });

    const GB = 1e9;
    const ask = async (from = h.caller, spec = PAID_SPEC) => {
      const request = { uploadId: await h.upload(from.account), spec, selection: random };
      return h.service.createRender(from, request);
    };
    const full = expect.objectContaining({
      code: 'busy',
      message: 'We have no room to keep more videos right now. Try again later',
    });

    it('refuses new ones from everybody when it is full, and lets waiting ones wait', async () => {
      await limited({ storedBytes: 3 * GB });
      // Larger than they were expected to be.
      h.renderer.videoBytes = 1.5 * GB;
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await ask()).id);
      for (let i = 0; i < 3; i++) await h.worker.runOnce();
      const statuses = async () =>
        (await inOrder(ids, (id) => h.service.getRender(h.account, id)))
          .map(({ status }) => status)
          .sort();
      expect(await statuses()).toEqual(['done', 'done', 'queued']);
      await expect(ask()).rejects.toThrow(full);

      // One that expired takes room until its file is gone.
      h.clock.now += 30 * DAY + 1;
      expect(await h.worker.runOnce()).toBe(false);
      await h.service.cleanUp();
      await h.worker.runOnce();
      expect(await statuses()).toEqual(['done', 'done', 'done']);
    });

    it('keeps room for waiting ones, so that nobody pays for one that has to wait for it', async () => {
      await limited({ storedBytes: 0.8 * GB });
      const people = await inOrder([1, 2, 3, 4, 5, 6], async (n) => {
        const ip = `192.0.2.${n + 10}`;
        return { account: (await h.service.createAccount(ip)).account, ip };
      });
      const asked = people.flatMap((person) => [1, 2, 3, 4, 5].map(() => ask(person)));
      const results = await Promise.allSettled(asked);
      const refused = results.filter((it) => it.status === 'rejected');
      expect(refused.map(({ reason }) => reason)).toEqual(Array(29).fill(full));
      const spent = await inOrder(
        people,
        async ({ account }) => 100 - ((await h.store.account(account.id))?.credits ?? 0),
      );
      expect(spent.sort()).toEqual([0, 0, 0, 0, 0, 3]);
    });

    it('expects less of a song that turns out to be short', async () => {
      await limited({ storedBytes: 0.5 * GB });
      const { id } = await ask();
      await expect(ask()).rejects.toThrow(full);
      await h.store.claimRender('worker', h.clock.now + 60_000);
      await h.store.startTry(id, 'worker', { presets: [], durationSeconds: 90 }, h.clock.now);
      await ask();
    });
  });

  it('cleans up expired videos and uploads, but not ones still needed', async () => {
    const old = await finished();
    const uploadId = await h.upload();
    await h.service.createRender(h.caller, { uploadId, spec: FREE_SPEC, selection: random });
    h.clock.now += 3 * DAY + 1;
    expect(h.service.videoUrl(old)).toBeNull();
    await h.service.cleanUp();
    expect(await h.storage.exists(await h.videoOf(old.id))).toBe(false);
    expect(await h.storage.exists(uploadKey(old.uploadId))).toBe(false);
    expect(await h.storage.exists(uploadKey(uploadId))).toBe(true);
    const request = { uploadId: old.uploadId, spec: FREE_SPEC, selection: random };
    await expect(h.service.createRender(h.caller, request)).rejects.toThrow(code('not_found'));
  });

  it('goes on cleaning up when a step fails, and reports that', async () => {
    const logged: unknown[] = [];
    await h.close();
    h = await harness({
      log: (message, details) => details?.level === 'error' && logged.push([message, details]),
    });
    const old = await finished();
    h.clock.now += 3 * DAY + 1;
    h.store.forgetAddresses = async () => {
      throw new Error('no');
    };
    await h.service.cleanUp();
    expect(await h.storage.exists(await h.videoOf(old.id))).toBe(false);
    expect(await h.storage.exists(uploadKey(old.uploadId))).toBe(false);
    const details = { level: 'error', step: 'addresses', error: 'Error: no' };
    expect(logged).toEqual([['clean up failed', details]]);
  });

  it('goes on with the next file when one can not be deleted', async () => {
    const logged: unknown[] = [];
    await h.close();
    h = await harness({
      log: (message, details) => details?.level === 'error' && logged.push([message, details]),
    });
    const first = await finished();
    h.clock.now += 1000;
    const second = await finished();
    h.clock.now += 3 * DAY + 1;
    const firstKey = await h.videoOf(first.id);
    const remove = h.storage.delete.bind(h.storage);
    h.storage.delete = async (key) => {
      if (key === firstKey) throw new Error('no');
      await remove(key);
    };
    await h.service.cleanUp();
    expect(await h.storage.exists(await h.videoOf(second.id))).toBe(false);
    const details = { level: 'error', id: first.id, error: 'Error: no' };
    expect(logged).toEqual([['could not delete a file', details]]);
    h.storage.delete = remove;
    await h.service.cleanUp();
    expect(await h.storage.exists(await h.videoOf(first.id))).toBe(false);
  });

  it('never deletes an upload that a new video uses', async () => {
    const uploads = [await h.upload(), await h.upload()];
    h.clock.now += 2 * 60 * 60 * 1000 + 1;
    const remove = h.storage.delete.bind(h.storage);
    const asked: unknown[] = [];
    h.storage.delete = async (key) => {
      // While the first file is deleted, someone asks for a video of the other.
      const uploadId = uploads.find((id) => uploadKey(id) !== key) ?? '';
      const request = { uploadId, spec: FREE_SPEC, selection: random };
      asked.push(await h.service.createRender(h.caller, request).catch((error) => error));
      await remove(key);
    };
    await h.service.cleanUp();
    expect(asked).toEqual([code('not_found'), code('not_found')]);
  });

  it('deletes uploads nobody used, and old files that belong to nothing', async () => {
    const used = await finished();
    const unused = await h.upload();
    const files = (key: string) => join(h.dir, 'files', key);
    const partial = (n: number) => `${uploadKey('upl_x')}.${n}.partial`;
    for (const key of [partial(1), partial(2), videoKey('ren_x')]) await writeFile(files(key), 'x');
    const changed = async (key: string, ms: number) => utimes(files(key), ms / 1000, ms / 1000);
    h.clock.now += 2 * 60 * 60 * 1000 + 1;
    await changed(partial(2), h.clock.now - 60_000);

    await h.service.cleanUp();
    expect(await readdir(files('uploads'))).toEqual([used.uploadId, `upl_x.2.partial`].sort());
    expect(await readdir(files('videos'))).toEqual([
      (await h.videoOf(used.id)).replace('videos/', ''),
    ]);
    const request = { uploadId: unused, spec: FREE_SPEC, selection: random };
    await expect(h.service.createRender(h.caller, request)).rejects.toThrow(code('not_found'));
  });
});

it('takes no orders above the best quality on offer, and charges nothing', async () => {
  await h.close();
  h = await harness({ startingCredits: 5, maxQuality: '1080p' });
  const uploadId = await h.upload();
  const ask = (quality: '1080p' | '4k') =>
    h.service.createRender(h.caller, {
      ...{ uploadId, spec: { ...PAID_SPEC, quality }, selection: random },
    });
  await expect(ask('4k')).rejects.toThrow('4k is not on offer at the moment. The best is 1080p');
  expect(await credits()).toBe(5);
  await ask('1080p');
  expect(await credits()).toBe(4);
  const { prices } = await toOffer(h.service, '192.0.2.1');
  expect(new Set(prices.map(({ quality }) => quality))).toEqual(new Set(['720p', '1080p']));
});

describe('with only a few videos in 4K a day', () => {
  const order = async (spec = PAID_SPEC) => {
    const uploadId = await h.upload();
    return h.service.createRender(h.caller, { uploadId, spec, selection: random });
  };
  beforeEach(async () => {
    await h.close();
    h = await harness({ startingCredits: 50, limits: { perDayIn4k: 5 } });
  });

  it('makes exactly as many, also when two ask for the last one at once', async () => {
    for (let i = 0; i < 4; i++) expect((await finished(PAID_SPEC)).status).toBe('done');
    const uploadIds = [await h.upload(), await h.upload()];
    const asked = await Promise.allSettled(
      uploadIds.map((uploadId) =>
        h.service.createRender(h.caller, { uploadId, spec: PAID_SPEC, selection: random }),
      ),
    );
    expect(asked.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await credits()).toBe(50 - 5 * 3);
    await h.worker.runOnce();
    await expect(order()).rejects.toThrow('We make 5 videos a day in 4K');
    expect(await credits()).toBe(50 - 5 * 3);
    // Others go on.
    expect((await finished({ ...PAID_SPEC, quality: '1080p' })).status).toBe('done');
    h.clock.now += DAY + 1;
    expect((await finished(PAID_SPEC)).status).toBe('done');
  });

  it("doesn't count what was canceled or turned out too long", async () => {
    for (let i = 0; i < 5; i++) await h.service.deleteVideo(h.account, (await order()).id);
    h.renderer.durationSeconds = 301;
    for (let i = 0; i < 4; i++) expect((await finished(PAID_SPEC)).status).toBe('failed');
    expect(await credits()).toBe(50);
    h.renderer.durationSeconds = 90;
    expect((await finished(PAID_SPEC)).status).toBe('done');
  });

  it('takes songs of exactly 5 minutes, and gives the credits back for longer ones', async () => {
    h.renderer.durationSeconds = 300;
    expect((await finished(PAID_SPEC)).status).toBe('done');
    expect(await credits()).toBe(47);
    h.renderer.durationSeconds = 300.1;
    const long = await finished(PAID_SPEC);
    expect(long).toMatchObject({ status: 'failed', error: { code: 'audio_too_long' } });
    expect(await credits()).toBe(47);
    // Longer ones are fine in another quality.
    expect((await finished({ ...PAID_SPEC, quality: '1080p' })).status).toBe('done');
  });

  it('has them at 30 frames per second only', async () => {
    await expect(order({ ...PAID_SPEC, fps: 60 })).rejects.toThrow('only on offer at 30 frames');
    expect(await credits()).toBe(50);
    const { prices } = await toOffer(h.service, '192.0.2.1');
    expect(prices.filter(({ quality }) => quality === '4k')).toEqual([
      { quality: '4k', fps: 30, credits: 3, maxSeconds: 300, keptDays: 3 },
    ]);
  });

  it('keeps them for 3 days, and others for 30', async () => {
    expect((await finished(PAID_SPEC)).expiresAt).toBe(h.clock.now + 3 * DAY);
    const other = await finished({ ...PAID_SPEC, quality: '1080p' });
    expect(other.expiresAt).toBe(h.clock.now + 30 * DAY);
  });

  it('makes them in turn, after others with credits', async () => {
    const free = await order(FREE_SPEC);
    h.clock.now += 1;
    const in4k = await order();
    h.clock.now += 1;
    const paid = await order({ ...PAID_SPEC, quality: '1080p' });
    const waiting = async ({ id }: { id: string }) =>
      h.service.queuePosition(await h.service.getRender(h.account, id));
    expect([await waiting(paid), await waiting(free), await waiting(in4k)]).toEqual([0, 1, 2]);
    await h.worker.runOnce();
    expect((await h.service.getRender(h.account, paid.id)).status).toBe('done');
    await h.worker.runOnce();
    expect((await h.service.getRender(h.account, free.id)).status).toBe('done');
    expect((await h.service.getRender(h.account, in4k.id)).status).toBe('queued');
  });
});
