import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SignIn } from '../../../src/service/sign-in.ts';
import type { Account } from '../../../src/service/store.ts';
import { authenticator } from './authenticator.ts';
import { DAY, FREE_SPEC, harness, PAID_SPEC } from './harness.ts';
import { fakeProvider } from './provider.ts';

const ORIGIN = 'http://localhost:19700';
const IP = '192.0.2.9';

let h: Awaited<ReturnType<typeof harness>>;
let provider: Awaited<ReturnType<typeof fakeProvider>>;
beforeEach(async () => {
  provider = await fakeProvider(`${ORIGIN}/v1/session/google/callback`);
  h = await harness({ baseUrl: ORIGIN, startingCredits: 5, google: provider.google });
});
afterEach(async () => {
  await h.close();
  await provider.close();
});

/** Someone's browser. It keeps the token, like a cookie. */
function browser() {
  const it = {
    token: undefined as string | undefined,
    account(): Account {
      const account = h.signIn.account(it.token);
      if (!account) throw new Error('No account');
      return account;
    },
    start: () => {
      it.token = h.signIn.start(it.token, IP) ?? it.token;
      return it.account();
    },
    save: async (device = authenticator(ORIGIN)) => {
      const options = await h.signIn.startPasskey(it.token);
      it.token = await h.signIn.addPasskey(it.token, device.create(options));
      return device;
    },
    signIn: async (device: ReturnType<typeof authenticator>) => {
      const { options, token } = await h.signIn.startSignIn(it.token);
      it.token = token ?? it.token;
      it.token = await h.signIn.signIn(it.token, device.get(options));
    },
    google: async (change: { state?: string } = {}) => {
      const account = h.signIn.account(it.token);
      // The page asks for this when it says "Connect Google".
      const link = account !== undefined && h.signIn.signIns(account).length > 0;
      const { url, token } = await h.signIn.startGoogle(it.token, { link });
      it.token = token ?? it.token;
      const answer = await fetch(url, { redirect: 'manual' });
      const back = new URL(answer.headers.get('location') ?? '');
      const query = { ...Object.fromEntries(back.searchParams), ...change };
      it.token = await h.signIn.finishGoogle(it.token, query, IP);
    },
  };
  return it;
}

let payments = 0;
function buy({ id: accountId }: Account, payment = `pi_${++payments}`) {
  const purchase = { accountId, credits: 5, amount: 500, reference: `buy:${payment}`, payment };
  h.service.addPurchase(purchase);
  return payment;
}
let events = 0;
const refund = (payment: string, { amount = 500, failed = false, refund = `re_${payment}` } = {}) =>
  h.service.handlePayment({
    ...{ type: 'refund', id: `evt_${++events}`, refund, payment, amount, failed },
  });
const render = async (account: Account, spec = PAID_SPEC, idempotencyKey?: string) =>
  h.service.createRender(
    { account, ip: IP, idempotencyKey },
    { uploadId: await h.upload(account), spec, selection: { mode: 'random', filter: {} } },
  );
const credits = (account: Account) => h.store.account(account.id)?.credits;
const failed = { code: 'sign_in_failed' };
const unconfirmed = { code: 'confirm_first' };
const google = { provider: 'google', id: 'google' };
const passkey = ({ id }: { id: string }) => ({ provider: 'passkey', id });
const LATER = 11 * 60 * 1000;

describe('sessions', () => {
  it('belong to one browser, and last until they are not used for a long time', () => {
    const one = browser();
    const account = one.start();
    expect(h.signIn.start(one.token, IP)).toBeUndefined();
    expect(browser().start().id).not.toBe(account.id);
    expect(h.signIn.renew(one.token ?? '')).toBe(false);
    h.clock.now += 100 * DAY;
    expect(h.signIn.renew(one.token ?? '')).toBe(true);
    h.clock.now += 100 * DAY;
    expect(one.account().id).toBe(account.id);
    h.clock.now += 81 * DAY;
    expect(h.signIn.account(one.token)).toBeUndefined();
    expect(h.signIn.renew(one.token ?? '')).toBe(false);
  });

  it('are not ended when nothing else leads to the account', async () => {
    const one = browser();
    one.start();
    expect(() => h.signIn.signOut(one.token)).toThrow('no way back');
    await one.save();
    h.signIn.signOut(one.token);
    expect(h.signIn.account(one.token)).toBeUndefined();
    h.signIn.signOut(undefined);
  });

  it('get a new token whenever a way to sign in is used or added', async () => {
    const one = browser();
    one.start();
    const { id } = one.account();
    const planted = [one.token];
    const device = await one.save();
    planted.push(one.token);
    await one.google();
    planted.push(one.token);
    await one.google();
    planted.push(one.token);
    await one.signIn(device);
    expect(new Set([...planted, one.token]).size).toBe(5);
    for (const token of planted) expect(h.signIn.account(token)).toBeUndefined();
    expect(one.account().id).toBe(id);
  });

  it('can be ended everywhere at once', async () => {
    const [one, two, stranger] = [browser(), browser(), browser()];
    one.start();
    stranger.start();
    expect(() => h.signIn.signOut(one.token, { everywhere: true })).toThrow('no way back');
    await two.signIn(await one.save());
    h.signIn.signOut(one.token, { everywhere: true });
    for (const { token } of [one, two]) expect(h.signIn.account(token)).toBeUndefined();
    expect(stranger.account()).toBeDefined();
    h.signIn.signOut(undefined, { everywhere: true });
  });

  it('are stored without what is in the cookie', () => {
    const one = browser();
    one.start();
    const db = new DatabaseSync(join(h.dir, 'db.sqlite'), { readOnly: true });
    const rows = db.prepare('SELECT * FROM sessions').all();
    db.close();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(one.token);
  });

  it('are cleaned up when they have expired', async () => {
    const { token } = await h.signIn.startSignIn(undefined);
    const one = browser();
    one.start();
    h.clock.now += DAY;
    await h.service.cleanUp();
    h.clock.now -= DAY;
    const answer = authenticator(ORIGIN).get({ challenge: 'x' });
    await expect(h.signIn.signIn(token, answer)).rejects.toThrow('took too long');
    expect(one.account()).toBeDefined();
  });
});

describe('passkeys', () => {
  it('lead back to the account', async () => {
    const one = browser();
    const { id } = one.start();
    const device = await one.save();
    expect(h.signIn.signIns(one.account())).toMatchObject([{ id: device.id, provider: 'passkey' }]);
    const two = browser();
    await two.signIn(device);
    expect(two.account().id).toBe(id);
    expect(h.store.passkey(device.id)?.counter).toBe(device.counter);
    // The first one stays signed in.
    expect(one.account().id).toBe(id);
  });

  it('refuse an answer that was used before, is late, or belongs to another browser', async () => {
    const one = browser();
    one.start();
    const device = await one.save();
    const two = browser();
    const { options, token } = await h.signIn.startSignIn(undefined);
    const answer = device.get(options);
    const other = await h.signIn.startSignIn(undefined);
    await expect(h.signIn.signIn(other.token, answer)).rejects.toMatchObject(failed);
    two.token = await h.signIn.signIn(token, answer);
    for (const again of [token, two.token]) {
      await expect(h.signIn.signIn(again, answer)).rejects.toMatchObject(failed);
    }
    const late = await h.signIn.startSignIn(two.token);
    h.clock.now += 11 * 60 * 1000;
    await expect(h.signIn.signIn(two.token, device.get(late.options))).rejects.toMatchObject(
      failed,
    );
    // An answer to the one question doesn't answer the other.
    await one.signIn(device);
    const save = await h.signIn.startPasskey(one.token);
    await expect(h.signIn.signIn(one.token, device.get(save))).rejects.toMatchObject(failed);
  });

  it('refuse another site, another key and another account', async () => {
    const one = browser();
    one.start();
    const wrong = authenticator('http://localhost:19701');
    await expect(one.save(wrong)).rejects.toMatchObject(failed);
    const device = await one.save();

    device.origin = 'https://example.com';
    await expect(browser().signIn(device)).rejects.toMatchObject(failed);
    device.origin = ORIGIN;
    device.rpId = 'example.com';
    await expect(browser().signIn(device)).rejects.toMatchObject(failed);
    device.rpId = 'localhost';

    const two = browser();
    two.start();
    const stranger = await two.save();
    const own = { id: stranger.id, user: stranger.user };
    Object.assign(stranger, { id: device.id, user: device.user });
    await expect(browser().signIn(stranger)).rejects.toMatchObject(failed);
    Object.assign(stranger, { id: own.id });
    await expect(browser().signIn(stranger)).rejects.toMatchObject(failed);
    await expect(browser().signIn(authenticator(ORIGIN))).rejects.toThrow('do not know this');
    await expect(two.save(device)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('are only added to the account they were asked for', async () => {
    const one = browser();
    one.start();
    const device = await one.save();
    const two = browser();
    two.start();
    const next = authenticator(ORIGIN);
    const answer = next.create(await h.signIn.startPasskey(two.token));
    const adding = h.signIn.addPasskey(two.token, answer);
    h.store.closeAccount(two.account().id, h.clock.now);
    await expect(adding).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(h.signIn.startPasskey(undefined)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(h.store.passkey(next.id)).toBeUndefined();
    expect(h.store.passkey(device.id)).toBeDefined();
  });

  it('can be removed as long as another way in is left', async () => {
    const one = browser();
    one.start();
    const first = await one.save();
    const second = await one.save();
    const lost = browser();
    await lost.signIn(second);
    expect(() => h.signIn.remove(one.token, { provider: 'passkey', id: 'nothing' })).toThrow(
      'no such way',
    );
    expect(() => h.signIn.remove(one.token, { provider: 'google', id: second.id })).toThrow(
      'no such way',
    );
    h.signIn.remove(one.token, passkey(second));
    expect(h.signIn.account(lost.token)).toBeUndefined();
    await expect(lost.signIn(second)).rejects.toMatchObject(failed);
    expect(() => h.signIn.remove(one.token, passkey(first))).toThrow('only way');
    await one.google();
    h.signIn.remove(one.token, passkey(first));
    expect(h.signIn.signIns(one.account())).toMatchObject([{ id: 'google' }]);
    expect(() => h.signIn.remove(one.token, google)).toThrow('only way');
  });
});

describe('the first way to sign in', () => {
  it.each(['passkey', 'google'] as const)('ends every session from before: %s', async (way) => {
    const { apiKey } = h.service.createAccount(IP);
    const [owner, other] = [browser(), browser()];
    for (const one of [owner, other]) {
      one.token = h.signIn.exchangeKeys(undefined, [apiKey]).token;
    }
    const started = await h.signIn.startPasskey(other.token);
    expect(other.account().id).toBe(owner.account().id);
    await (way === 'passkey' ? owner.save() : owner.google());
    expect(h.signIn.account(other.token)).toBeUndefined();
    const late = h.signIn.addPasskey(other.token, authenticator(ORIGIN).create(started));
    await expect(late).rejects.toMatchObject(failed);
    expect(h.signIn.signIns(owner.account())).toHaveLength(1);

    // The next one leaves them alone.
    const second = browser();
    const device = await owner.save();
    await second.signIn(device);
    await owner.save();
    expect(second.account().id).toBe(owner.account().id);
  });
});

describe('a saved account', () => {
  it('needs a recent sign-in for what can not be undone', async () => {
    const one = browser();
    one.start();
    const device = await one.save();
    const second = await one.save();
    await h.signIn.startPasskey(one.token);
    const late = authenticator(ORIGIN).create(await h.signIn.startPasskey(one.token));
    h.clock.now += LATER;
    const account = one.account();
    await expect(h.signIn.startPasskey(one.token)).rejects.toMatchObject(unconfirmed);
    await expect(h.signIn.startGoogle(one.token, { link: true })).rejects.toMatchObject(
      unconfirmed,
    );
    const refused = [
      () => h.signIn.remove(one.token, passkey(second)),
      () => h.signIn.createKey(one.token),
      () => h.signIn.checkConfirmed(one.token),
    ];
    for (const change of refused) expect(change).toThrow('Sign in again first');
    h.signIn.renew(one.token ?? '');
    expect(refused[2]).toThrow('Sign in again first');
    await expect(h.signIn.addPasskey(one.token, late)).rejects.toMatchObject(failed);
    expect(h.signIn.signIns(account)).toHaveLength(2);

    await one.signIn(device);
    for (const change of refused) expect(change).not.toThrow();
    await one.google();
    h.clock.now += LATER;
    // Google can be used to confirm, too.
    const { url } = await h.signIn.startGoogle(one.token);
    const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '');
    const query = Object.fromEntries(back.searchParams);
    one.token = await h.signIn.finishGoogle(one.token, query, IP);
    expect(() => h.signIn.checkConfirmed(one.token)).not.toThrow();
  });

  it('checks that again when an answer arrives', async () => {
    const one = browser();
    one.start();
    await one.save();
    h.clock.now += 6 * 60 * 1000;
    const answer = authenticator(ORIGIN).create(await h.signIn.startPasskey(one.token));
    h.clock.now += 6 * 60 * 1000;
    await expect(h.signIn.addPasskey(one.token, answer)).rejects.toMatchObject(unconfirmed);

    const two = browser();
    two.start();
    await two.save();
    h.clock.now += 6 * 60 * 1000;
    const { url } = await h.signIn.startGoogle(two.token, { link: true });
    const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '');
    h.clock.now += 6 * 60 * 1000;
    const query = Object.fromEntries(back.searchParams);
    await expect(h.signIn.finishGoogle(two.token, query, IP)).rejects.toMatchObject(unconfirmed);
    expect(h.signIn.signIns(two.account())).toHaveLength(1);
  });

  it('is only connected to Google when that was asked for', async () => {
    const one = browser();
    one.start();
    await one.save();
    const { url } = await h.signIn.startGoogle(one.token);
    const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '');
    const answer = h.signIn.finishGoogle(one.token, Object.fromEntries(back.searchParams), IP);
    await expect(answer).rejects.toThrow('not connected');
    expect(h.signIn.signIns(one.account())).toHaveLength(1);
  });

  it('is not deleted with only a key', async () => {
    const one = browser();
    one.start();
    await one.save();
    const account = h.service.authenticate(h.signIn.createKey(one.token));
    await expect(h.service.deleteAccount(account)).rejects.toMatchObject({ code: 'website_only' });
    expect(one.account().id).toBe(account.id);
  });
});

describe('an account without a sign-in', () => {
  it('needs no confirmation, however old the session is', async () => {
    const one = browser();
    const account = one.start();
    h.clock.now += 30 * DAY;
    h.signIn.createKey(one.token);
    h.signIn.revokeKey(one.token);
    h.signIn.checkConfirmed(one.token);
    await one.save();
    expect(h.signIn.signIns(account)).toHaveLength(1);
  });

  it.each(['revoked', 'replaced'])('is closed to others when its key is %s', async (how) => {
    const { apiKey } = h.service.createAccount(IP);
    const [owner, other] = [browser(), browser()];
    for (const one of [owner, other]) {
      one.token = h.signIn.exchangeKeys(undefined, [apiKey]).token;
    }
    if (how === 'revoked') h.signIn.revokeKey(owner.token);
    else h.signIn.createKey(owner.token, { replace: true });
    expect(h.signIn.account(other.token)).toBeUndefined();
    expect(owner.account()).toBeDefined();
  });
});

describe('Google', () => {
  it('leaves an account alone that another tab got while the answer was checked', async () => {
    const { url, token } = await h.signIn.startGoogle(undefined);
    const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '');
    const answer = h.signIn.finishGoogle(token, Object.fromEntries(back.searchParams), IP);
    const other = h.signIn.start(token, IP);
    await expect(answer).rejects.toMatchObject(failed);
    expect(h.signIn.account(other)).toBeDefined();
  });

  it('goes on after an answer that nobody asked for', async () => {
    const one = browser();
    const { url, token } = await h.signIn.startGoogle(undefined);
    for (const query of [{}, { state: 'x', code: 'y' }]) {
      await expect(h.signIn.finishGoogle(token, query, IP)).rejects.toMatchObject(failed);
    }
    const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '');
    const query = Object.fromEntries(back.searchParams);
    one.token = await h.signIn.finishGoogle(token, query, IP);
    expect(one.account()).toBeDefined();
    // The same goes for a passkey.
    const device = await one.save();
    const started = await h.signIn.startSignIn(undefined);
    await expect(h.signIn.finishGoogle(started.token, query, IP)).rejects.toMatchObject(failed);
    expect(await h.signIn.signIn(started.token, device.get(started.options))).toBeTruthy();
  });

  it('saves an account, opens it again, and makes one for someone new', async () => {
    const one = browser();
    const { id } = one.start();
    await one.google();
    expect(one.account().id).toBe(id);
    expect(provider.asked[0]).toMatchObject({ scope: 'openid', code_challenge_method: 'S256' });
    const two = browser();
    await two.google();
    expect(two.account().id).toBe(id);
    provider.subject = 'someone else';
    const three = browser();
    await three.google();
    expect(three.account().id).not.toBe(id);
  });

  it('refuses answers that do not match the question', async () => {
    const one = browser();
    await expect(one.google({ state: 'x' })).rejects.toMatchObject(failed);
    for (const claims of [
      { nonce: 'x' },
      { aud: 'x' },
      { iss: 'https://example.com' },
      { exp: 1000 },
      { azp: 'x' },
      { aud: ['client', 'x'] },
      { sub: '' },
    ]) {
      provider.claims = claims;
      await expect(one.google()).rejects.toMatchObject(failed);
    }
    provider.claims = {};
    provider.wrongKey = true;
    await expect(one.google()).rejects.toMatchObject(failed);
    await expect(h.signIn.finishGoogle(one.token, {}, IP)).rejects.toMatchObject(failed);
    expect(h.signIn.account(one.token)).toBeUndefined();
  });

  it('changes nothing when the browser got another account in the meantime', async () => {
    const saved = browser();
    saved.start();
    const device = await saved.save();
    const one = browser();
    one.start();
    const { url } = await h.signIn.startGoogle(one.token);
    const redirect = await fetch(url, { redirect: 'manual' });
    const back = new URL(redirect.headers.get('location') ?? '');
    // Another tab is faster, while we ask Google.
    let answer = () => {};
    provider.answers = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const finishing = h.signIn.finishGoogle(one.token, Object.fromEntries(back.searchParams), IP);
    const { options } = await h.signIn.startSignIn(one.token);
    const other = h.signIn.signIn(one.token, device.get(options));
    await other;
    answer();
    await expect(finishing).rejects.toMatchObject(failed);
    expect(h.signIn.account(await other)?.id).toBe(saved.account().id);
    expect(h.store.identityOwner('google', provider.subject)).toBeUndefined();
  });

  it('never joins two accounts that both have a sign-in', async () => {
    const one = browser();
    one.start();
    await one.google();
    const two = browser();
    const { id } = two.start();
    await two.save();
    await expect(two.google()).rejects.toMatchObject({ code: 'conflict' });
    expect(two.account().id).toBe(id);
    provider.subject = 'someone else';
    await expect(one.google()).rejects.toThrow('Another Google account');
    // Signing in to the other one only switches.
    const device = await one.save();
    await two.signIn(device);
    expect(two.account().id).toBe(one.account().id);
    expect(h.store.isClosed(id)).toBe(false);
  });
});

describe('moving what a browser had into the account', () => {
  /** An account with a passkey, and another browser that has not signed in. */
  async function both() {
    const saved = browser();
    saved.start();
    const device = await saved.save();
    const visitor = browser();
    return { saved, device, visitor, before: visitor.start() };
  }

  it('takes uploads, videos and bought credits, and leaves the free ones', async () => {
    const { saved, device, visitor, before } = await both();
    h.store.addCredits(before.id, 5, 'free', h.clock.now);
    const payment = buy(before);
    const mine = saved.account().credits;
    const video = await render(before, FREE_SPEC, 'same');
    const own = await render(saved.account(), FREE_SPEC, 'same');
    await visitor.signIn(device);
    const account = visitor.account();
    expect(account).toMatchObject({ id: saved.account().id, credits: mine + 5 });
    expect(h.service.listRenders(account, 9).map(({ id }) => id)).toEqual(
      expect.arrayContaining([video.id, own.id]),
    );
    expect(h.store.upload(video.uploadId, account.id)).toBeDefined();
    expect(h.store.isClosed(before.id)).toBe(true);

    refund(payment);
    expect(credits(account)).toBe(mine);
    refund(payment, { failed: true });
    expect(credits(account)).toBe(mine + 5);
    const dispute = { type: 'dispute', dispute: 'dp_1', payment } as const;
    h.service.handlePayment({ ...dispute, id: 'evt_a', held: true, at: 1 });
    expect(credits(account)).toBe(mine);
    h.service.handlePayment({ ...dispute, id: 'evt_b', held: false, at: 2 });
    expect(credits(account)).toBe(mine + 5);
  });

  it('counts free credits as spent first', async () => {
    const { saved, device, visitor, before } = await both();
    const mine = saved.account().credits;
    h.store.addCredits(before.id, 2, 'free', h.clock.now);
    buy(before);
    await render(before);
    await h.worker.runOnce();
    await visitor.signIn(device);
    expect(credits(saved.account())).toBe(mine + 4);
  });

  it('keeps a video going, and returns only bought credits if it fails', async () => {
    const { saved, device, visitor, before } = await both();
    const mine = saved.account().credits;
    h.store.addCredits(before.id, 1, 'free', h.clock.now);
    buy(before);
    const video = await render(before);
    const claimed = h.store.claimRender('worker', h.clock.now + DAY);
    expect(claimed?.id).toBe(video.id);
    // 3 of 6 are in the video, and one of those 6 was free.
    await visitor.signIn(device);
    expect(credits(saved.account())).toBe(mine + 3);
    const error = { code: 'internal', message: '' };
    if (claimed) expect(h.store.failRender(claimed, 'worker', error, h.clock.now)).toBe(true);
    expect(credits(saved.account())).toBe(mine + 5);
    expect(h.service.getRender(visitor.account(), video.id).status).toBe('failed');
  });

  it('finishes a video that a worker had when it moved', async () => {
    const { device, visitor, before } = await both();
    buy(before);
    const video = await render(before);
    let moving: Promise<void> | undefined;
    h.renderer.before = () => {
      moving = visitor.signIn(device);
    };
    await h.worker.runOnce();
    await moving;
    const moved = h.service.getRender(visitor.account(), video.id);
    expect(moved.status).toBe('done');
    expect(h.service.videoUrl(moved)).toBeTruthy();
  });

  it('takes debts along, and purchases that arrive later', async () => {
    const { saved, device, visitor, before } = await both();
    const mine = saved.account().credits;
    const payment = buy(before);
    await render(before);
    refund(payment);
    expect(h.store.account(before.id)).toMatchObject({ credits: 0, creditsOwed: 3 });
    await visitor.signIn(device);
    expect(credits(saved.account())).toBe(mine - 3);

    const late = buy(before);
    expect(credits(saved.account())).toBe(mine + 2);
    refund(late);
    expect(credits(saved.account())).toBe(mine - 3);
    await h.service.addCheckout(before.id, 'cs_1');
    expect(h.store.closeAccount(saved.account().id, h.clock.now).checkouts).toEqual(['cs_1']);
  });

  it('happens in full or not at all', async () => {
    const { device, visitor, before } = await both();
    buy(before);
    const video = await render(before, FREE_SPEC);
    const { deleteSession } = h.store;
    h.store.deleteSession = () => {
      throw new Error('the disk is full');
    };
    const { options } = await h.signIn.startSignIn(visitor.token);
    await expect(h.signIn.signIn(visitor.token, device.get(options))).rejects.toThrow('disk');
    h.store.deleteSession = deleteSession;
    expect(visitor.account()).toMatchObject({ id: before.id, credits: 5 });
    expect(h.service.getRender(before, video.id)).toBeDefined();
  });

  it('happens once, also from two tabs at the same time', async () => {
    const { saved, device, visitor, before } = await both();
    const mine = saved.account().credits;
    buy(before);
    const { options } = await h.signIn.startSignIn(visitor.token);
    const answers = [device.get(options), device.get(options)];
    const results = await Promise.allSettled(
      answers.map((answer) => h.signIn.signIn(visitor.token, answer)),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(credits(saved.account())).toBe(mine + 5);
    const { id } = saved.account();
    expect(() => h.store.moveAccount(before.id, id, h.clock.now)).toThrow("can't be moved");
    expect(credits(saved.account())).toBe(mine + 5);
  });

  it('never goes into an account that is closed', async () => {
    const { saved, before } = await both();
    const { id } = saved.account();
    h.store.closeAccount(id, h.clock.now);
    expect(() => h.store.moveAccount(before.id, id, h.clock.now)).toThrow("can't be moved");
  });

  it('tells a buyer whether the credits are in the account of this browser', async () => {
    const { saved, device, visitor, before } = await both();
    expect(h.signIn.hasAccount(visitor.token, before.id)).toBe(true);
    expect(h.signIn.hasAccount(saved.token, before.id)).toBe(false);
    await visitor.signIn(device);
    expect(h.signIn.hasAccount(visitor.token, before.id)).toBe(true);
    expect(h.signIn.hasAccount(undefined, before.id)).toBe(false);
    expect(h.signIn.hasAccount(visitor.token, 'acc_unknown')).toBe(false);
  });

  it('refuses an account that has a sign-in', async () => {
    const { saved, before } = await both();
    expect(() => h.store.moveAccount(saved.account().id, before.id, 0)).toThrow("can't be moved");
  });
});

describe('the keys that browsers used to keep', () => {
  it('open one account, and leave the others alone until someone wants them moved', async () => {
    const [first, second] = [h.service.createAccount(IP), h.service.createAccount(IP)];
    const videos = [
      await render(first.account, FREE_SPEC),
      await render(second.account, FREE_SPEC),
    ];
    buy(second.account);
    h.store.addCredits(second.account.id, 2, 'free', h.clock.now);
    const mine = credits(first.account) ?? 0;
    const keys = [first.apiKey, 'pm_unknown', second.apiKey, second.apiKey];
    const { token, ...result } = h.signIn.exchangeKeys(undefined, keys);
    expect(result).toEqual({
      ...{ unknown: [1], others: [2, 3], needsSignIn: [], forScripts: [] },
      opened: first.account.id,
    });
    expect(h.signIn.account(token)).toMatchObject({ id: first.account.id, credits: mine });
    expect(h.service.authenticate(second.apiKey)).toMatchObject({ credits: 7 });

    const moved = h.signIn.exchangeKeys(token, [second.apiKey], { move: true });
    expect(moved).toEqual({
      token: undefined,
      opened: null,
      unknown: [],
      others: [],
      needsSignIn: [],
      forScripts: [],
    });
    const account = h.signIn.account(token);
    expect(account).toMatchObject({ id: first.account.id, credits: mine + 5 });
    if (account) expect(h.service.listRenders(account, 9)).toHaveLength(videos.length);
    expect(() => h.service.authenticate(second.apiKey)).toThrow('Unknown API key');
    // For scripts, the current one still works.
    expect(h.service.authenticate(first.apiKey).id).toBe(first.account.id);
  });

  it('do not open an account that has a sign-in', async () => {
    const { account, apiKey } = h.service.createAccount(IP);
    const one = browser();
    one.token = h.signIn.exchangeKeys(undefined, [apiKey]).token;
    await one.save();
    const again = h.signIn.exchangeKeys(undefined, [apiKey]);
    expect(again).toEqual({
      token: undefined,
      opened: null,
      unknown: [],
      others: [],
      needsSignIn: [0],
      forScripts: [],
    });
    const other = h.service.createAccount(IP);
    const mixed = h.signIn.exchangeKeys(undefined, [apiKey, other.apiKey]);
    expect(mixed.needsSignIn).toEqual([0]);
    expect(h.signIn.account(mixed.token)?.id).toBe(other.account.id);
    expect(h.service.authenticate(apiKey).id).toBe(account.id);
  });
});

describe('the API key', () => {
  it('does not open the account it was made for', () => {
    const one = browser();
    one.start();
    buy(one.account());
    const key = h.signIn.createKey(one.token);
    for (const move of [false, true]) {
      expect(h.signIn.exchangeKeys(undefined, [key], { move })).toEqual({
        ...{ token: undefined, opened: null },
        ...{ unknown: [], others: [], needsSignIn: [], forScripts: [0] },
      });
      const other = browser();
      const mine = other.start().credits;
      const { forScripts, others } = h.signIn.exchangeKeys(other.token, [key], { move });
      expect({ forScripts, others }).toEqual({ forScripts: [0], others: [] });
      expect(other.account().credits).toBe(mine);
    }
    expect(h.service.authenticate(key).id).toBe(one.account().id);
  });

  it.each([
    ['https://videos.example', false],
    ['http://localhost:8080', false],
    ['http://videos.example', true],
    ['http://127.0.0.1:8080', true],
    ['https://[2001:db8::1]', true],
  ])('is the way back where nobody can sign in: %s', (publicUrl, opens) => {
    const { store, service } = h;
    const signIn = new SignIn({ store, service, publicUrl, now: () => h.clock.now });
    expect(signIn.keysOpenAccounts).toBe(opens);
    const key = signIn.createKey(signIn.start(undefined, IP));
    expect(signIn.exchangeKeys(undefined, [key]).token !== undefined).toBe(opens);
    const withGoogle = new SignIn({ store, service, publicUrl, google: provider.google });
    expect(withGoogle.keysOpenAccounts).toBe(false);
  });

  it('is made once, and can be revoked', () => {
    const one = browser();
    const account = one.start();
    expect(h.signIn.hasKey(account)).toBe(false);
    const key = h.signIn.createKey(one.token);
    expect(h.service.authenticate(key).id).toBe(account.id);
    expect(() => h.signIn.createKey(one.token)).toThrow('Revoke that one first');
    h.signIn.revokeKey(one.token);
    expect(() => h.service.authenticate(key)).toThrow('Unknown API key');
    expect(h.signIn.createKey(one.token)).not.toBe(key);
    expect(() => h.signIn.createKey(undefined)).toThrow('not signed in');
  });
});

it('forgets every way in when the account is deleted', async () => {
  const one = browser();
  const account = one.start();
  const device = await one.save();
  await one.google();
  await h.service.deleteAccount(account, { confirmed: true });
  expect(h.signIn.account(one.token)).toBeUndefined();
  expect(h.signIn.signIns(account)).toEqual([]);
  await expect(browser().signIn(device)).rejects.toThrow('may have been deleted');
  const again = browser();
  await again.google();
  expect(again.account().id).not.toBe(account.id);
});
