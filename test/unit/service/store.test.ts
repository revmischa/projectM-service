import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, Store } from '../../../src/service/store.ts';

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
  it('still count toward the limits', () => {
    const before = MIGRATIONS.slice(0, 5);
    new Store(path, before).close();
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
    const store = new Store(path);
    expect([store.triesSince(10), store.triesSince(11)]).toEqual([4, 3]);
    store.close();
  });
});

describe('a dispute from before each had a row of its own', () => {
  it('still holds the credits, and gives them back when it is won', () => {
    new Store(path, MIGRATIONS.slice(0, 6)).close();
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO accounts VALUES ('a', 'hash', 0, '', 1, 0);
      INSERT INTO purchases VALUES ('pi_1', 'a', 5, 0, 1, 1000);`);
    db.close();
    const store = new Store(path);
    const dispute = { type: 'dispute', dispute: 'd', payment: 'pi_1' } as const;
    expect(store.returnPayment({ ...dispute, id: '1', held: true, at: 1000 }, 1)).toBe(false);
    expect(store.returnPayment({ ...dispute, id: '2', held: false, at: 2000 }, 1)).toBe(true);
    expect(store.account('a')).toMatchObject({ credits: 5, creditsOwed: 0 });
    store.close();
  });
});

describe('an account from before there were sign-ins', () => {
  it('keeps its key, credits and videos, and can get a sign-in', () => {
    // The first eight were released before sessions were added.
    new Store(path, MIGRATIONS.slice(0, 8)).close();
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO accounts VALUES ('a', 'hash', 4, '', 1, 0);
      INSERT INTO purchases VALUES ('pi_1', 'a', 5, 0, 0, 0, 500);
      INSERT INTO uploads VALUES ('u', 'a', 1, NULL, '');
      INSERT INTO renders (id, account_id, upload_id, spec, selection, credits, ip, created_at)
        VALUES ('r', 'a', 'u', '{}', '{}', 1, '', 10);`);
    db.close();
    const store = new Store(path);
    expect(store.accountByKeyHash('hash')).toEqual({ id: 'a', credits: 4, creditsOwed: 0 });
    expect(store.hasKey('a')).toBe(true);
    expect([store.signIns('a'), store.currentAccount('a'), store.isClosed('a')]).toEqual([
      [],
      'a',
      false,
    ]);
    store.createAccount({ id: 'b', keyHash: null, ip: '', createdAt: 2 });
    store.addIdentity('google', 'someone', 'b', 2);
    store.moveAccount('a', 'b', 3);
    expect(store.account('b')).toMatchObject({ credits: 4 });
    // What it cost was paid for, so it comes back in full.
    const render = store.render('r', 'b');
    expect(render && store.cancelRender(render, 4)).toBe(true);
    expect(store.account('b')).toMatchObject({ credits: 5 });
    store.close();
    expect(read('PRAGMA user_version')).toEqual({ user_version: MIGRATIONS.length });
  });
});

describe('migrations', () => {
  it('run in order, and only the ones that are new', () => {
    new Store(path, [ONE]).close();
    new Store(path, [ONE, TIMES_TEN, 'UPDATE counter SET n = n + 1;']).close();
    expect(read('SELECT n FROM counter')).toEqual({ n: 11 });
    expect(read('PRAGMA user_version')).toEqual({ user_version: 3 });
  });

  it('leave nothing behind when one fails', () => {
    new Store(path, [ONE]).close();
    expect(() => new Store(path, [ONE, TIMES_TEN, 'nonsense'])).toThrow('syntax error');
    expect(read('SELECT n FROM counter')).toEqual({ n: 1 });
    expect(read('PRAGMA user_version')).toEqual({ user_version: 1 });
  });

  it('run once when several processes start together', { timeout: 30_000 }, async () => {
    for (let round = 0; round < 6; round++) {
      const file = join(dir, `${round}.sqlite`);
      new Store(file, [ONE]).close();
      await openTogether(file, [ONE, TIMES_TEN]);
      expect(read('SELECT n FROM counter', file)).toEqual({ n: 10 });
    }
  });

  it('work when several processes create the database', { timeout: 30_000 }, async () => {
    for (let round = 0; round < 6; round++) await openTogether(join(dir, `${round}.sqlite`));
  });

  it('refuse a database from newer code, and leave it alone', () => {
    new Store(path, [ONE, TIMES_TEN]).close();
    expect(() => new Store(path, [ONE])).toThrow('at version 2, and this code only knows 1');
    expect(read('PRAGMA user_version')).toEqual({ user_version: 2 });
  });
});
