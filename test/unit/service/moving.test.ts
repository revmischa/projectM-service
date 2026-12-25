import { afterEach, beforeEach, expect, it } from 'vitest';
import { hash } from '../../../src/service/service.ts';
import type { Account } from '../../../src/service/store.ts';
import { DAY, FREE_SPEC, harness, PAID_SPEC } from './harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
let events = 0;
beforeEach(async () => {
  h = await harness({ startingCredits: 0 });
});
afterEach(async () => h.close());

const newAccount = async () => (await h.service.createAccount(`ip${++events}`)).account;
const credits = async ({ id }: Account) => {
  const account = await h.store.account(id);
  return account ? account.credits - account.creditsOwed : 0;
};
async function buy({ id: accountId }: Account) {
  const payment = `pi_${++events}`;
  const bought = { credits: 5, amount: 500, reference: `cs_${payment}`, payment };
  await h.service.addPurchase({ accountId, ...bought });
  return payment;
}
const refund = async (payment: string, failed = false) => {
  const event = { type: 'refund', id: `evt_${++events}`, refund: `re_${payment}` } as const;
  await h.service.handlePayment({ ...event, payment, amount: 500, failed });
};
const render = async (account: Account, spec = PAID_SPEC) =>
  h.service.createRender(
    { account, ip: `ip${++events}`, idempotencyKey: undefined },
    { uploadId: await h.upload(account), spec, selection: { mode: 'random', filter: {} } },
  );
const move = async (from: Account, to: Account) => h.store.moveAccount(from.id, to.id, h.clock.now);

/** Accounts whose credits aren't the sum of their entries. */
async function wrongBooks() {
  const sum = 'SELECT coalesce(sum(amount), 0) FROM credit_entries WHERE account_id = accounts.id';
  const sql = `SELECT id FROM accounts WHERE credits - credits_owed != (${sum})`;
  return (await h.database.query(sql)).rows;
}

/** A refund that failed stays that way. */
const failed = new Set<string>();
async function cancelAll(account: Account) {
  for (const { id, status } of await h.store.renders(account.id, 1000)) {
    if (status === 'queued') await h.service.deleteVideo(account, id);
  }
}

it.each([
  ['refund, move, cancel', 0],
  ['move, refund, cancel', 0],
  ['refund, cancel, move', 0],
  ['move, cancel, refund', 0],
  ['refund, move, cancel, fail the refund', 5],
  ['refund, fail the refund, move, cancel', 5],
])('returns what a canceled video cost in any order: %s', async (order, left) => {
  const [before, saved] = [await newAccount(), await newAccount()];
  const payment = await buy(before);
  const video = await render(before);
  let owner = before;
  for (const step of order.split(', ')) {
    if (step === 'refund') await refund(payment);
    if (step === 'fail the refund') await refund(payment, true);
    if (step === 'cancel') await h.service.deleteVideo(owner, video.id);
    if (step === 'move') {
      await move(before, saved);
      owner = saved;
    }
  }
  expect(await credits(saved)).toBe(left);
  expect(await credits(before)).toBe(0);
  expect(await wrongBooks()).toEqual([]);
});

it('ends with what was paid and not returned, whatever happened before', {
  timeout: 30_000,
}, async () => {
  let seed = 7;
  const pick = (count: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % count;
  };
  let moves = 0;
  for (let round = 0; round < 8; round++) {
    h.clock.now += 2 * DAY;
    const all = [await newAccount(), await newAccount(), await newAccount()];
    const open = [...all];
    const any = <T>(list: T[]) => list[pick(list.length)] as T;
    const payments: string[] = [];
    const returned = new Set<string>();
    const steps: string[] = [];
    for (let i = 0; i < 14; i++) {
      const account = any(open);
      const step = any(['buy', 'buy', 'render', 'render', 'refund', 'fail', 'move']);
      steps.push(step);
      // Payments can still arrive for the ones that are closed.
      if (step === 'buy') payments.push(await buy(any(all)));
      // Not enough credits, or too many videos at once.
      if (step === 'render') await render(account).catch(() => {});
      if ((step === 'refund' || step === 'fail') && payments.length > 0) {
        const payment = any(payments);
        await refund(payment, step === 'fail');
        if (step === 'refund' && !failed.has(payment)) returned.add(payment);
        if (step === 'fail') {
          failed.add(payment);
          returned.delete(payment);
        }
      }
      if (step === 'move' && open.length > 1) {
        open.splice(open.indexOf(account), 1);
        await move(account, any(open));
        moves++;
      }
    }
    for (const account of open) await cancelAll(account);
    let total = 0;
    for (const account of all) total += await credits(account);
    const paid = 5 * (payments.length - returned.size);
    expect({ round, steps, total, wrong: await wrongBooks() }).toEqual({
      ...{ round, steps, total: paid, wrong: [] },
    });
  }
  expect(moves).toBeGreaterThan(4);
});
it('refuses requests that came in before the account was moved', async () => {
  const [before, saved] = [await newAccount(), await newAccount()];
  await buy(before);
  const { uploadId } = await render(before, FREE_SPEC);
  await move(before, saved);
  const closed = { code: 'conflict' };
  await expect(h.service.createUpload({ account: before, ip: '' }, 4)).rejects.toThrow(
    'moved into another',
  );
  await expect(h.service.deleteAccount(before)).rejects.toMatchObject(closed);
  expect(await h.store.upload(uploadId, saved.id)).toBeDefined();
  expect(await credits(saved)).toBe(5);
});

it('takes a second try with the same key as done', async () => {
  const { account: before, apiKey } = await h.service.createAccount('ip');
  await buy(before);
  const token = await h.signIn.start(undefined, 'other');
  const done = {
    token: undefined,
    opened: null,
    unknown: [],
    others: [],
    needsSignIn: [],
    forScripts: [],
  };
  for (let i = 0; i < 2; i++) {
    expect(await h.signIn.exchangeKeys(token, [apiKey], { move: true })).toEqual(done);
  }
  const mine = await h.signIn.account(token);
  expect(mine && (await credits(mine))).toBe(5);
  // Nobody else learns anything about it.
  const other = await h.signIn.start(undefined, 'third');
  expect((await h.signIn.exchangeKeys(other, [apiKey], { move: true })).unknown).toEqual([0]);
  expect(await h.signIn.exchangeKeys(undefined, [apiKey])).toMatchObject({ unknown: [0] });
});

it('forgets the keys of moved accounts when the one they went to is deleted', async () => {
  const { account: before, apiKey } = await h.service.createAccount('ip');
  const saved = await newAccount();
  await move(before, saved);
  expect(await h.store.movedByKeyHash(hash(apiKey))).toBe(saved.id);
  await h.service.deleteAccount(saved);
  expect(await h.store.movedByKeyHash(hash(apiKey))).toBeUndefined();
});

it('takes the session of a closed account for signed out', async () => {
  const token = await h.signIn.start(undefined, 'ip');
  const account = await h.signIn.account(token);
  expect(account).toBeDefined();
  await h.database.query("UPDATE accounts SET key_hash = 'closed:' || id");
  expect(await h.signIn.account(token)).toBeUndefined();
  await expect(h.signIn.createKey(token)).rejects.toThrow('not signed in');
});

it('moves or deletes a long history a part at a time', { timeout: 60_000 }, async () => {
  const [before, saved] = [await newAccount(), await newAccount()];
  const uploadId = await h.upload(before);
  const add = (account: Account, name: string) =>
    h.database.query(
      `INSERT INTO renders (id, account_id, upload_id, spec, selection, status, credits, ip, area,
         idempotency_key, request_hash, created_at, expires_at)
       SELECT $1 || n, $2, $3, '{}', '{}', 'done', 0, '', '', $1 || n, '', n, $4
       FROM generate_series(1, 500) AS n`,
      [name, account.id, uploadId, h.clock.now + 1000],
    );
  const count = async (where: string) =>
    (await h.database.query(`SELECT count(*) AS n FROM renders WHERE ${where}`)).rows[0]?.n;
  await add(before, 'old');
  await move(before, saved);
  expect(await count(`account_id = '${saved.id}'`)).toBe(200);
  await h.service.cleanUp();
  expect(await count(`account_id = '${saved.id}' AND expires_at IS NOT NULL`)).toBe(500);

  await add(saved, 'new');
  await h.service.deleteAccount(saved);
  expect(await count('expires_at IS NOT NULL')).toBe(800);
  await h.service.cleanUp();
  expect(await count('expires_at IS NOT NULL OR idempotency_key IS NOT NULL')).toBe(0);
});
