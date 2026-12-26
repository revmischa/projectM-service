// Two copies of the service on one Postgres server. PGlite has one connection, so nothing happens
// at the same time there. With TEST_DSQL_URL it runs on an Aurora DSQL cluster instead: `pnpm test:dsql`.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Downloads } from '../../../src/api/downloads.ts';
import { type RenderSpec, usualVideoBytes } from '../../../src/render/spec.ts';
import { RenderBudget, type RenderLimits } from '../../../src/service/budget.ts';
import { type Database, openDatabase } from '../../../src/service/database.ts';
import type { OpenIdProvider } from '../../../src/service/openid.ts';
import { LocalQueue } from '../../../src/service/queue.ts';
import { hash, RenderService } from '../../../src/service/service.ts';
import { SignIn } from '../../../src/service/sign-in.ts';
import { type Account, Store } from '../../../src/service/store.ts';
import {
  ACCOUNTS_PER_DAY_PER_IP,
  FREE_RENDERS_PER_DAY,
  SIGN_INS_PER_MINUTE,
  UPLOADS_PER_DAY,
} from '../../../src/service/tiers.ts';
import type { Storage } from '../../../src/storage/storage.ts';
import { useDsql } from '../../dsql.ts';
import { startPostgres } from '../../postgres.ts';
import { DAY, FREE_SPEC, harness, PAID_SPEC } from './harness.ts';

const { TEST_DSQL_URL } = process.env;
/** Each query goes to AWS and back there. */
const PATIENCE = TEST_DSQL_URL ? 5 : 1;
let postgres: Pick<Awaited<ReturnType<typeof startPostgres>>, 'createDatabase' | 'stop'>;
beforeAll(async () => {
  postgres = await (TEST_DSQL_URL ? useDsql(TEST_DSQL_URL) : startPostgres());
}, 60_000 * PATIENCE);
afterAll(() => postgres?.stop(), 60_000 * PATIENCE);

const NOW = 1_800_000_000_000;
const DEAD = { code: 'internal', message: '' };

/** Remembers what was started, and takes everyone for the same person. */
const started: string[] = [];
const google = {
  name: 'google',
  signInUrl: async ({ state }: { state: string }) => {
    started.push(state);
    return 'http://x';
  },
  subject: async () => 'someone',
} as unknown as OpenIdProvider;

/** Everything but the files, which are always there. */
function copyOf(
  database: Database,
  catalog: Awaited<ReturnType<typeof harness>>['catalog'],
  limits: RenderLimits,
) {
  const now = () => NOW;
  const store = new Store(database);
  const storage = {
    exists: async () => true,
    delete: async () => {},
    hasRoom: async () => true,
    size: async () => 1000,
    uploadUrl: async () => 'http://x',
  } as unknown as Storage;
  const budget = new RenderBudget(store, limits);
  const service = new RenderService({ store, storage, catalog, budget, now, startingCredits: 5 });
  const signIn = new SignIn({ store, service, google, publicUrl: 'https://videos.example', now });
  const queue = new LocalQueue({ store, storage, copies: 1, budget, now });
  return { store, service, signIn, queue };
}
type Copy = ReturnType<typeof copyOf>;

let dir: string;
let url: string;
let copies: [Copy, Copy];
let h: Awaited<ReturnType<typeof harness>>;
const start = async (limits: RenderLimits = {}) => {
  url = await postgres.createDatabase();
  const [one, two] = await Promise.all([1, 2].map(() => openDatabase({ url, dataDir: dir })));
  if (!one || !two) throw new Error('No databases');
  copies = [copyOf(one, h.catalog, limits), copyOf(two, h.catalog, limits)];
};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'races-'));
  h = await harness();
  await start();
}, 60_000 * PATIENCE);
afterEach(async () => {
  await Promise.all(copies.map(({ store }) => store.close()));
  await h.close();
  await rm(dir, { recursive: true, force: true });
});

/** Runs it many times at once, on both copies, and returns what worked and the errors. */
async function atOnce<T>(times: number, work: (copy: Copy, i: number) => Promise<T>) {
  const results = await Promise.allSettled(
    Array.from({ length: times }, (_, i) => work(copies[i % 2] as Copy, i)),
  );
  return {
    done: results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])),
    errors: results.flatMap((result) => (result.status === 'rejected' ? [result.reason.code] : [])),
  };
}
const repeat = (what: string, times: number) => Array<string>(times).fill(what);

const newAccount = async (credits = 0, ip = 'a home') => {
  const [{ service, store }] = copies;
  const { account, apiKey } = await service.createAccount(ip);
  await store.addCredits(account.id, credits - account.credits, `test:${account.id}`, NOW);
  return { ...account, credits, apiKey };
};
const newUpload = async (account: Account, ip = 'x') =>
  (await copies[0].service.createUpload({ account, ip }, 4)).id;
const ask = (
  copy: Copy,
  account: Account,
  uploadId: string,
  {
    ip = 'x',
    spec = FREE_SPEC,
    idempotencyKey,
  }: { ip?: string; spec?: RenderSpec; idempotencyKey?: string } = {},
) =>
  copy.service.createRender(
    { account, ip, idempotencyKey },
    { uploadId, spec, selection: { mode: 'random', filter: {} } },
  );
const balance = async (account: Account) => (await copies[0].store.account(account.id))?.credits;

describe('two copies at the same moment', { timeout: 60_000 * PATIENCE }, () => {
  it('make the tables once', async () => {
    expect(await copies[0].store.accountsSince('', 0)).toBe(0);
  });

  it('send no more videos in a day than fit in the total', async () => {
    const size = 10e6;
    const opened = await atOnce(20, async ({ store }, i) => {
      const downloads = new Downloads({ total: 100e6 }, () => NOW, store);
      const file = { key: `videos/${i}.mp4`, size, account: `acc${i}` };
      return downloads.countWhole(`address ${i}`, file);
    });
    // The rest of the total is for the page.
    expect(opened.done).toHaveLength(9);
    expect(opened.errors).toEqual(repeat('busy', 11));
    expect(await copies[0].store.addSent(Math.floor(NOW / DAY), 0)).toBe(9 * size);
  });

  it('let one address make only so many accounts, and give credits to one', async () => {
    const { done, errors } = await atOnce(ACCOUNTS_PER_DAY_PER_IP + 4, ({ service }) =>
      service.createAccount('b/home'),
    );
    expect(done).toHaveLength(ACCOUNTS_PER_DAY_PER_IP);
    expect(errors).toEqual(repeat('rate_limited', 4));
    expect(done.map(({ account }) => account.credits).sort()).toEqual([
      ...Array<number>(ACCOUNTS_PER_DAY_PER_IP - 1).fill(0),
      5,
    ]);
  });

  it('count the uploads of an account together', async () => {
    const account = await newAccount();
    for (let i = 3; i < UPLOADS_PER_DAY; i++) await newUpload(account, `ip${i}`);
    const { done, errors } = await atOnce(8, ({ service }, i) =>
      service.createUpload({ account, ip: `other${i}` }, 4),
    );
    expect([done.length, errors]).toEqual([3, repeat('rate_limited', 5)]);
  });

  it('start only so many free videos', async () => {
    const account = await newAccount();
    const uploadId = await newUpload(account);
    const { done, errors } = await atOnce(8, (copy, i) =>
      ask(copy, account, uploadId, { ip: `${i}` }),
    );
    expect(done.length).toBeGreaterThan(0);
    expect(done.length).toBeLessThanOrEqual(FREE_RENDERS_PER_DAY);
    expect(errors).toEqual(repeat('rate_limited', 8 - done.length));
    expect(await copies[1].store.activeRenders(account.id)).toBe(done.length);
  });

  it('never spend credits twice, and give the same answer to a repeated request', async () => {
    const account = await newAccount(4);
    const uploadId = await newUpload(account);
    const same = await atOnce(6, (copy) =>
      ask(copy, account, uploadId, { spec: PAID_SPEC, idempotencyKey: 'one' }),
    );
    expect(new Set(same.done.map(({ id }) => id)).size).toBe(1);
    expect(same.done).toHaveLength(6);
    expect(await balance(account)).toBe(1);
    const more = await atOnce(2, (copy) => ask(copy, account, uploadId, { spec: PAID_SPEC }));
    expect(more.errors).toHaveLength(2);
    expect(await balance(account)).toBe(1);
  });

  it.each([{ perDay: 3 }, { perMonth: 3 }, { storedBytes: 2.5 * usualVideoBytes(PAID_SPEC) }])(
    'keep to what everybody may render: %o',
    async (limits) => {
      await Promise.all(copies.map(({ store }) => store.close()));
      await start(limits);
      const accounts: [Account, string][] = [];
      for (let i = 0; i < 6; i++) {
        const account = await newAccount(3, `home${i}`);
        accounts.push([account, await newUpload(account, `home${i}`)]);
      }
      const { done, errors } = await atOnce(6, (copy, i) => {
        const [account, uploadId] = accounts[i] as [Account, string];
        return ask(copy, account, uploadId, { ip: `home${i}`, spec: PAID_SPEC });
      });
      expect([done.length, errors]).toEqual([3, repeat('busy', 3)]);
    },
  );

  it('try only as often as the limit allows', async () => {
    await Promise.all(copies.map(({ store }) => store.close()));
    await start({ perDay: 4 });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const account = await newAccount(3, `home${i}`);
      const uploadId = await newUpload(account, `home${i}`);
      ids.push((await ask(copies[0], account, uploadId, { ip: `home${i}`, spec: PAID_SPEC })).id);
      await copies[0].store.claimRender(`worker${i}`, NOW + 1000);
    }
    const chosen = { presets: [], durationSeconds: 1 };
    const { done } = await atOnce(8, ({ queue }, i) =>
      queue.startTry(ids[i % 4] as string, `worker${i % 4}`, chosen),
    );
    expect(done).toEqual([true, true, true, true]);
    expect(await copies[0].store.triesSince(0)).toBe(4);
  });

  it('give each video to one worker', async () => {
    const account = await newAccount(100);
    const uploadId = await newUpload(account);
    for (let i = 0; i < 3; i++) await ask(copies[0], account, uploadId, { spec: PAID_SPEC });
    const { done } = await atOnce(8, ({ store }, i) => store.claimRender(`${i}`, NOW + 1000));
    const claimed = done.flatMap((render) => (render ? [render.id] : []));
    expect([claimed.length, new Set(claimed).size]).toEqual([3, 3]);
  });

  it('give a worker on another machine nothing while there is one that works', async () => {
    const account = await newAccount(100);
    const uploadId = await newUpload(account);
    for (let i = 0; i < 3; i++) await ask(copies[0], account, uploadId, { spec: PAID_SPEC });
    const { done } = await atOnce(6, ({ queue }, i) => queue.claim(`${i}`, { alone: true }));
    expect(done.filter(({ job }) => job)).toHaveLength(1);
  });

  it('take over from a dead worker once', async () => {
    const account = await newAccount(3);
    const uploadId = await newUpload(account);
    const { id } = await ask(copies[0], account, uploadId, { spec: PAID_SPEC });
    await copies[0].store.claimRender('dead', NOW - 1);
    const { done } = await atOnce(6, ({ store }) => store.releaseAbandoned(NOW, 1, DEAD));
    expect(done.flat().map((render) => render.id)).toEqual([id]);
    expect(await balance(account)).toBe(3);
  });

  it('count each payment and each refund once, in any order', async () => {
    const account = await newAccount();
    const paid = { accountId: account.id, credits: 10, amount: 1000 };
    const event = { type: 'refund', payment: 'pi', amount: 500, failed: false } as const;
    const { errors } = await atOnce(12, ({ service }, i) =>
      i % 3 === 0
        ? service.handlePayment({ ...event, id: `evt${i % 2}`, refund: `re${i % 2}` })
        : service.addPurchase({ ...paid, payment: 'pi', reference: 'pi' }),
    );
    expect(errors).toEqual([]);
    expect(await balance(account)).toBe(0);
    const { done } = await atOnce(6, ({ service }) =>
      service.addPurchase({ ...paid, payment: 'two', reference: 'two' }),
    );
    expect(done.filter(Boolean)).toHaveLength(1);
    expect(await balance(account)).toBe(10);
  });

  it('never delete a song that a new video needs', async () => {
    const account = await newAccount(100);
    for (let i = 0; i < 6; i++) {
      const uploadId = await newUpload(account);
      const [render, deleted, stale] = await Promise.allSettled([
        ask(copies[0], account, uploadId, { spec: PAID_SPEC }),
        copies[1].service.deleteUpload(account, uploadId),
        copies[1].store.deleteStaleUploads({ usedBefore: 0, unusedBefore: NOW + DAY }, NOW),
      ]);
      const isDeleted =
        deleted.status === 'fulfilled' ||
        (stale.status === 'fulfilled' && stale.value.includes(uploadId));
      expect(isDeleted).toBe(render.status === 'rejected');
      if (render.status === 'fulfilled')
        await copies[0].service.deleteVideo(account, render.value.id);
    }
  });

  it('leave nothing in an account that is deleted', async () => {
    for (let i = 0; i < 5; i++) {
      const account = await newAccount(3, `home${i}`);
      const uploadId = await newUpload(account);
      await Promise.allSettled([
        ask(copies[0], account, uploadId, { spec: PAID_SPEC }),
        copies[1].service.deleteAccount(account),
        newUpload(account),
      ]);
      const { store } = copies[0];
      const isClosed = await store.isClosed(account.id);
      expect(isClosed).toBe(true);
      expect(await store.activeRenders(account.id)).toBe(0);
      expect(await store.upload(uploadId, account.id)).toBeUndefined();
    }
  });

  it('move an account once, with everything that arrives meanwhile', async () => {
    const [from, to] = [await newAccount(0, 'one'), await newAccount(0, 'two')];
    const paid = { accountId: from.id, credits: 10, amount: 1000 };
    await atOnce<unknown>(6, ({ store, service }, i) =>
      i < 2
        ? store.moveAccount(from.id, to.id, NOW)
        : service.addPurchase({ ...paid, payment: `${i}`, reference: `${i}` }),
    );
    expect([await balance(from), await balance(to)]).toEqual([0, 40]);
  });

  it('always leave a way into an account', async () => {
    const { signIn, store } = copies[0];
    const token = await signIn.start(undefined, 'home');
    const account = await signIn.account(token);
    if (!token || !account) throw new Error('No account');
    await store.addIdentity('google', 'g', account.id, NOW);
    const publicKey = new Uint8Array([1]);
    await store.addPasskey(
      { id: 'k', accountId: account.id, publicKey, counter: 0, transports: [] },
      NOW,
    );
    await store.deleteSession(hash(token));
    await store.addSession(hash(token), {
      accountId: account.id,
      expiresAt: NOW + DAY,
      signedInAt: NOW,
    });
    const ways = [
      { provider: 'google', id: 'google' },
      { provider: 'passkey', id: 'k' },
    ] as const;
    const { done, errors } = await atOnce(2, (copy, i) =>
      copy.signIn.remove(token, ways[i] ?? ways[0]),
    );
    expect([done.length, errors]).toEqual([1, ['conflict']]);
    const keys = await atOnce(4, (copy) => copy.signIn.createKey(token));
    expect([keys.done.length, keys.errors]).toEqual([1, repeat('conflict', 3)]);
  });

  it('open one account for a new Google account in several browsers', async () => {
    const browsers: { token: string | undefined; state: string | undefined }[] = [];
    for (let i = 0; i < 6; i++) {
      const { token } = await copies[0].signIn.startGoogle(undefined);
      browsers.push({ token, state: started.at(-1) });
    }
    const { done, errors } = await atOnce(6, ({ signIn }, i) =>
      signIn.finishGoogle(browsers[i]?.token, { code: 'c', state: browsers[i]?.state }, `home${i}`),
    );
    expect(errors).toEqual([]);
    const accounts = await Promise.all(done.map((token) => copies[0].signIn.account(token)));
    const owner = await copies[0].store.identityOwner('google', 'someone');
    expect(accounts.map((account) => account?.id)).toEqual(repeat(owner ?? 'none', 6));
  });

  it('take an answer to a sign-in once', async () => {
    const { store } = copies[0];
    await store.addSession('t', { accountId: null, expiresAt: NOW + DAY, signedInAt: null });
    await store.setChallenge('t', 'c', NOW + DAY);
    const { done } = await atOnce(8, (copy) => copy.store.takeChallenge('t', NOW, () => true));
    expect(done.filter(Boolean)).toEqual(['c']);
  });

  it('count tries to sign in together', async () => {
    const { done, errors } = await atOnce(SIGN_INS_PER_MINUTE + 5, ({ signIn }) =>
      signIn.countTry('home'),
    );
    expect([done.length, errors]).toEqual([SIGN_INS_PER_MINUTE, repeat('rate_limited', 5)]);
  });

  it('count a try that a worker asks for again once', async () => {
    const account = await newAccount(3);
    await ask(copies[0], account, await newUpload(account), { spec: PAID_SPEC });
    const render = await copies[0].store.claimRender('worker', NOW + 1000);
    const tryId = randomUUID();
    const chosen = { presets: [], durationSeconds: 1 };
    const { done } = await atOnce(6, ({ queue }) =>
      queue.startTry(render?.id ?? '', 'worker', chosen, tryId),
    );
    expect(done).toEqual(Array(6).fill(true));
    expect(await copies[0].store.triesSince(0)).toBe(1);
  });

  it('add up what they sent', async () => {
    await atOnce(20, ({ store }) => store.addSent(1, 5));
    expect(await copies[0].store.addSent(1, 0)).toBe(100);
  });

  it('give up in the end if others are always first', async () => {
    let tries = 0;
    const work = copies[0].store.transaction(async () => {
      tries++;
      await copies[0].store.accountsSince('', 0);
      await copies[1].store.transaction(() => copies[1].store.lock(['a'], tries));
      await copies[0].store.lock(['a'], tries);
    });
    await expect(work).rejects.toMatchObject({ code: 'busy' });
    expect(tries).toBe(20);
  });

  it('say so if a failed query was ignored', async () => {
    const database = await openDatabase({ url, dataDir: dir });
    const work = database.transaction(async (queries) => {
      await queries.query('nonsense').catch(() => {});
    });
    await expect(work).rejects.toThrow('failed already');
    await database.close();
  });
});
