import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/service/database.ts';
import { MIGRATIONS } from '../../../src/service/migrations.ts';
import { Store } from '../../../src/service/store.ts';

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'store-'));
  path = join(dir, 'db.sqlite');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const ONE = 'CREATE TABLE counter (n INTEGER) STRICT; INSERT INTO counter VALUES (1);';
const TIMES_TEN = 'UPDATE counter SET n = n * 10;';

function read(sql: string, file = path) {
  const db = new DatabaseSync(file);
  try {
    return db.prepare(sql).get();
  } finally {
    db.close();
  }
}

/** Opens the database from several processes at the same moment. */
async function openTogether(file: string, migrations?: string[]) {
  const script = join(import.meta.dirname, 'open-store.ts');
  const args = [script, file, String(Date.now() + 400)];
  if (migrations) args.push(JSON.stringify(migrations));
  await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, args)));
}

it('gives up on a database that cannot use WAL', async () => {
  const script = join(import.meta.dirname, 'open-store.ts');
  await expect(
    promisify(execFile)(process.execPath, [script, ':memory:'], { timeout: 15_000 }),
  ).rejects.toThrow('needs WAL');
}, 20_000);

describe('the tries of renders from before they had a time', () => {
  it('still count toward the limits', async () => {
    const before = MIGRATIONS.slice(0, 5);
    await (await openDatabase(path, before)).close();
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO accounts VALUES ('a', 'hash', 0, '', 1, 0);
      INSERT INTO uploads VALUES ('u', 'a', 1, NULL, '');`);
    const insert = db.prepare(`INSERT INTO renders
      (id, account_id, upload_id, spec, selection, credits, ip, created_at, finished_at, tries)
      VALUES (?, 'a', 'u', '{}', '{}', 0, '', 10, ?, ?)`);
    insert.run('waiting', null, 0);
    insert.run('once', null, 1);
    insert.run('often', 20, 3);
    db.close();
    const store = new Store(await openDatabase(path));
    expect([await store.triesSince(10), await store.triesSince(11)]).toEqual([4, 3]);
    await store.close();
  });
});

describe('a dispute from before each had a row of its own', () => {
  it('still holds the credits, and gives them back when it is won', async () => {
    await (await openDatabase(path, MIGRATIONS.slice(0, 6))).close();
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO accounts VALUES ('a', 'hash', 0, '', 1, 0);
      INSERT INTO purchases VALUES ('pi_1', 'a', 5, 0, 1, 1000);`);
    db.close();
    const store = new Store(await openDatabase(path));
    const dispute = { type: 'dispute', dispute: 'd', payment: 'pi_1' } as const;
    expect(await store.returnPayment({ ...dispute, id: '1', held: true, at: 1000 }, 1)).toBe(false);
    expect(await store.returnPayment({ ...dispute, id: '2', held: false, at: 2000 }, 1)).toBe(true);
    expect(await store.account('a')).toMatchObject({ credits: 5, creditsOwed: 0 });
    await store.close();
  });
});

describe('an account from before there were sign-ins', () => {
  it('keeps its key, credits and videos, and can get a sign-in', async () => {
    // The first eight were released before sessions were added.
    await (await openDatabase(path, MIGRATIONS.slice(0, 8))).close();
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO accounts VALUES ('a', 'hash', 4, '', 1, 0);
      INSERT INTO purchases VALUES ('pi_1', 'a', 5, 0, 0, 0, 500);
      INSERT INTO uploads VALUES ('u', 'a', 1, NULL, '');
      INSERT INTO renders (id, account_id, upload_id, spec, selection, credits, ip, created_at)
        VALUES ('r', 'a', 'u', '{}', '{}', 1, '', 10);`);
    db.close();
    const store = new Store(await openDatabase(path));
    expect(await store.accountByKeyHash('hash')).toEqual({ id: 'a', credits: 4, creditsOwed: 0 });
    expect(await store.hasKey('a')).toBe(true);
    expect([
      await store.signIns('a'),
      await store.currentAccount('a'),
      await store.isClosed('a'),
    ]).toEqual([[], 'a', false]);
    await store.createAccount({ id: 'b', keyHash: null, ip: '', createdAt: 2 });
    await store.addIdentity('google', 'someone', 'b', 2);
    await store.moveAccount('a', 'b', 3);
    expect(await store.account('b')).toMatchObject({ credits: 4 });
    // What it cost was paid for, so it comes back in full.
    const render = await store.render('r', 'b');
    expect(render && (await store.cancelRender(render, 4))).toBe(true);
    expect(await store.account('b')).toMatchObject({ credits: 5 });
    await store.close();
    expect(read('PRAGMA user_version')).toEqual({ user_version: MIGRATIONS.length });
  });
});

describe('transactions', () => {
  let store: Store;
  beforeEach(async () => {
    store = new Store(await openDatabase(path));
  });
  afterEach(() => store.close());
  const add = (id: string) => store.createAccount({ id, keyHash: null, ip: '', createdAt: 1 });

  it('take everything back when something in them fails, also when nested', async () => {
    const work = store.transaction(async () => {
      await add('a');
      await store.transaction(() => add('b'));
      throw new Error('no');
    });
    // Waits for the transaction, and isn't a part of it.
    const other = add('c');
    await expect(work).rejects.toThrow('no');
    await other;
    expect(await store.accountsSince('', 0)).toBe(1);
  });

  it('refuse what comes after their end', async () => {
    let late: Promise<void> | undefined;
    await store.transaction(async () => {
      late = sleep(20).then(() => add('a'));
      late.catch(() => {});
    });
    await expect(late).rejects.toThrow('not awaited');
    expect(await store.accountsSince('', 0)).toBe(0);
  });
});

describe('migrations', () => {
  it('run in order, and only the ones that are new', async () => {
    await (await openDatabase(path, [ONE])).close();
    await (await openDatabase(path, [ONE, TIMES_TEN, 'UPDATE counter SET n = n + 1;'])).close();
    expect(read('SELECT n FROM counter')).toEqual({ n: 11 });
    expect(read('PRAGMA user_version')).toEqual({ user_version: 3 });
  });

  it('leave nothing behind when one fails', async () => {
    await (await openDatabase(path, [ONE])).close();
    await expect(openDatabase(path, [ONE, TIMES_TEN, 'nonsense'])).rejects.toThrow('syntax error');
    expect(read('SELECT n FROM counter')).toEqual({ n: 1 });
    expect(read('PRAGMA user_version')).toEqual({ user_version: 1 });
  });

  it('run once when several processes start together', { timeout: 30_000 }, async () => {
    for (let round = 0; round < 6; round++) {
      const file = join(dir, `${round}.sqlite`);
      await (await openDatabase(file, [ONE])).close();
      await openTogether(file, [ONE, TIMES_TEN]);
      expect(read('SELECT n FROM counter', file)).toEqual({ n: 10 });
    }
  });

  it('work when several processes create the database', { timeout: 30_000 }, async () => {
    for (let round = 0; round < 6; round++) await openTogether(join(dir, `${round}.sqlite`));
  });

  it('refuse a database from newer code, and leave it alone', async () => {
    await (await openDatabase(path, [ONE, TIMES_TEN])).close();
    await expect(openDatabase(path, [ONE])).rejects.toThrow(
      'at version 2, and this code only knows 1',
    );
    expect(read('PRAGMA user_version')).toEqual({ user_version: 2 });
  });
});
