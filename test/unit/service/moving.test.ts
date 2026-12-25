import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { hash } from '../../../src/service/service.ts';
import type { Account } from '../../../src/service/store.ts';
import { DAY, FREE_SPEC, harness, PAID_SPEC } from './harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
let events = 0;
beforeEach(async () => {
  h = await harness({ startingCredits: 0 });
});
afterEach(() => h.close());

const newAccount = () => h.service.createAccount(`ip${++events}`).account;
const credits = ({ id }: Account) => {
  const account = h.store.account(id);
  return account ? account.credits - account.creditsOwed : 0;
};
function buy({ id: accountId }: Account) {
  const payment = `pi_${++events}`;
  const bought = { credits: 5, amount: 500, reference: `cs_${payment}`, payment };
  h.service.addPurchase({ accountId, ...bought });
  return payment;
}
const refund = (payment: string, failed = false) => {
  const event = { type: 'refund', id: `evt_${++events}`, refund: `re_${payment}` } as const;
  h.service.handlePayment({ ...event, payment, amount: 500, failed });
};
const render = async (account: Account, spec = PAID_SPEC) =>
  h.service.createRender(
    { account, ip: `ip${++events}`, idempotencyKey: undefined },
    { uploadId: await h.upload(account), spec, selection: { mode: 'random', filter: {} } },
  );
const move = (from: Account, to: Account) => h.store.moveAccount(from.id, to.id, h.clock.now);

/** Accounts whose credits aren't the sum of their entries. */
function wrongBooks() {
  const db = new DatabaseSync(join(h.dir, 'db.sqlite'), { readOnly: true });
  const sum = 'SELECT coalesce(sum(amount), 0) FROM credit_entries WHERE account_id = accounts.id';
  const rows = db.prepare(`SELECT id FROM accounts WHERE credits - credits_owed != (${sum})`).all();
  db.close();
  return rows;
}

/** A refund that failed stays that way. */
const failed = new Set<string>();
async function cancelAll(account: Account) {
  for (const { id, status } of h.store.renders(account.id, -1)) {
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
  const [before, saved] = [newAccount(), newAccount()];
  const payment = buy(before);
  const video = await render(before);
  let owner = before;
  for (const step of order.split(', ')) {
    if (step === 'refund') refund(payment);
    if (step === 'fail the refund') refund(payment, true);
    if (step === 'cancel') await h.service.deleteVideo(owner, video.id);
    if (step === 'move') {
      move(before, saved);
      owner = saved;
    }
  }
  expect(credits(saved)).toBe(left);
  expect(credits(before)).toBe(0);
  expect(wrongBooks()).toEqual([]);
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
    const all = [newAccount(), newAccount(), newAccount()];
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
      if (step === 'buy') payments.push(buy(any(all)));
      // Not enough credits, or too many videos at once.
      if (step === 'render') await render(account).catch(() => {});
      if ((step === 'refund' || step === 'fail') && payments.length > 0) {
        const payment = any(payments);
        refund(payment, step === 'fail');
        if (step === 'refund' && !failed.has(payment)) returned.add(payment);
        if (step === 'fail') {
          failed.add(payment);
          returned.delete(payment);
        }
      }
      if (step === 'move' && open.length > 1) {
        open.splice(open.indexOf(account), 1);
        move(account, any(open));
        moves++;
      }
    }
    for (const account of open) await cancelAll(account);
    const total = all.reduce((sum, account) => sum + credits(account), 0);
    const paid = 5 * (payments.length - returned.size);
    expect({ round, steps, total, wrong: wrongBooks() }).toEqual({
      ...{ round, steps, total: paid, wrong: [] },
    });
  }
  expect(moves).toBeGreaterThan(4);
});
it('refuses requests that came in before the account was moved', async () => {
  const [before, saved] = [newAccount(), newAccount()];
  buy(before);
  const { uploadId } = await render(before, FREE_SPEC);
  move(before, saved);
  const closed = { code: 'conflict' };
  expect(() => h.service.createUpload({ account: before, ip: '' })).toThrow('moved into another');
  await expect(h.service.deleteAccount(before)).rejects.toMatchObject(closed);
  expect(h.store.upload(uploadId, saved.id)).toBeDefined();
  expect(credits(saved)).toBe(5);
});

it('takes a second try with the same key as done', () => {
  const { account: before, apiKey } = h.service.createAccount('ip');
  buy(before);
  const token = h.signIn.start(undefined, 'other');
  const done = {
    token: undefined,
    opened: null,
    unknown: [],
    others: [],
    needsSignIn: [],
    forScripts: [],
  };
  for (let i = 0; i < 2; i++) {
    expect(h.signIn.exchangeKeys(token, [apiKey], { move: true })).toEqual(done);
  }
  const mine = h.signIn.account(token);
  expect(mine && credits(mine)).toBe(5);
  // Nobody else learns anything about it.
  const other = h.signIn.start(undefined, 'third');
  expect(h.signIn.exchangeKeys(other, [apiKey], { move: true }).unknown).toEqual([0]);
  expect(h.signIn.exchangeKeys(undefined, [apiKey])).toMatchObject({ unknown: [0] });
});

it('forgets the keys of moved accounts when the one they went to is deleted', async () => {
  const { account: before, apiKey } = h.service.createAccount('ip');
  const saved = newAccount();
  move(before, saved);
  expect(h.store.movedByKeyHash(hash(apiKey))).toBe(saved.id);
  await h.service.deleteAccount(saved);
  expect(h.store.movedByKeyHash(hash(apiKey))).toBeUndefined();
});

it('takes the session of a closed account for signed out', () => {
  const token = h.signIn.start(undefined, 'ip');
  const account = h.signIn.account(token);
  expect(account).toBeDefined();
  const db = new DatabaseSync(join(h.dir, 'db.sqlite'));
  db.prepare("UPDATE accounts SET key_hash = 'closed:' || id WHERE id = ?").run(account?.id ?? '');
  db.close();
  expect(h.signIn.account(token)).toBeUndefined();
  expect(() => h.signIn.createKey(token)).toThrow('not signed in');
});
