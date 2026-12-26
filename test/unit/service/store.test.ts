import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  connect,
  type Database,
  forDsql,
  migrate,
  openDatabase,
  openInMemory,
  openUpdatedDatabase,
  versionOf,
} from '../../../src/service/database.ts';
import { MIGRATIONS } from '../../../src/service/migrations.ts';
import { Store } from '../../../src/service/store.ts';
import { testDatabase } from './database.ts';

const COUNTER = 'CREATE TABLE IF NOT EXISTS counter (n bigint)';
const ONE = 'INSERT INTO counter VALUES (1)';
const TIMES_TEN = 'UPDATE counter SET n = n * 10';

describe('transactions', () => {
  let store: Store;
  beforeEach(async () => {
    store = new Store(await testDatabase());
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

  it('are needed for a lock', async () => {
    await expect(store.lock(['a'], 1)).rejects.toThrow('needs a transaction');
  });
});

it('gives each database a name that stays', async () => {
  const [one, another] = await Promise.all([testDatabase(), testDatabase()]);
  const name = await new Store(one).origin();
  expect(name).toMatch(/^[\w-]{36}$/);
  expect(await new Store(one).origin()).toBe(name);
  expect(await new Store(another).origin()).not.toBe(name);
  await Promise.all([one.close(), another.close()]);
});

describe('migrations', () => {
  let database: Database;
  beforeEach(async () => {
    database = await openInMemory();
  });
  afterEach(() => database.close());
  const count = async () => (await database.query('SELECT n FROM counter')).rows;

  it('run in order, and only the ones that are new', async () => {
    expect(await versionOf(database)).toBeNull();
    await migrate(database, [COUNTER, ONE]);
    await migrate(database, [COUNTER, ONE, TIMES_TEN, 'UPDATE counter SET n = n + 1']);
    expect(await count()).toEqual([{ n: 11 }]);
    expect(await versionOf(database)).toBe(4);
  });

  it('stop at one that fails', async () => {
    await migrate(database, [COUNTER, ONE]);
    await expect(migrate(database, [COUNTER, ONE, TIMES_TEN, 'nonsense'])).rejects.toThrow(
      'syntax error',
    );
    expect(await count()).toEqual([{ n: 10 }]);
    expect(await versionOf(database)).toBe(3);
  });

  it('refuse a database from newer code, and leave it alone', async () => {
    await migrate(database, [COUNTER, ONE, TIMES_TEN]);
    await expect(migrate(database, [COUNTER])).rejects.toThrow(
      'at version 3, and this code only knows 1',
    );
    expect(await versionOf(database)).toBe(3);
    // Lambda starts copies of the version before at any time.
    await migrate(database, [COUNTER], { newerIsFine: true });
    expect(await versionOf(database)).toBe(3);
    await database.query('INSERT INTO migrations VALUES (1000000, 0)');
    const partly = migrate(database, [COUNTER], { newerIsFine: true });
    await expect(partly).rejects.toThrow('only restored in part');
  });

  it('are left to another process by one that may not change tables', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'tables-'));
    try {
      const empty = openUpdatedDatabase({ dataDir });
      await expect(empty).rejects.toThrow(`at version 0, and this code needs ${MIGRATIONS.length}`);
      const old = await openDatabase({ dataDir }, MIGRATIONS.slice(0, -1));
      await old.close();
      await expect(openUpdatedDatabase({ dataDir })).rejects.toThrow('Start the back half first');
      // Newer ones only have more in them.
      for (const migrations of [MIGRATIONS, [...MIGRATIONS, COUNTER]]) {
        await (await openDatabase({ dataDir }, migrations)).close();
        const database = await openUpdatedDatabase({ dataDir });
        expect(await versionOf(database)).toBe(migrations.length);
        await database.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('only use what Aurora DSQL has', () => {
    for (const sql of MIGRATIONS) {
      expect(sql).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS /);
      expect(sql).not.toMatch(/;|serial|jsonb?\b|TRIGGER|SEQUENCE/);
    }
    expect(forDsql('CREATE INDEX IF NOT EXISTS a ON b (c)')).toBe(
      'CREATE INDEX ASYNC IF NOT EXISTS a ON b (c)',
    );
    expect(forDsql(COUNTER)).toBe(COUNTER);
  });
});

it('knows the address of an Aurora DSQL cluster, and connects when it is needed', async () => {
  const url = 'postgres://admin@abc.dsql.us-east-1.on.aws/postgres';
  await (await connect({ url, dataDir: '' })).close();
});

describe('a database in a folder', { timeout: 30_000 }, () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'store-'));
  });
  afterEach(() => rm(dataDir, { recursive: true, force: true }));

  it('belongs to one at a time, and the next one waits for it', async () => {
    const first = await openDatabase({ dataDir }, [COUNTER, ONE]);
    await expect(openDatabase({ dataDir, waitMs: 0 })).rejects.toThrow('Another process is using');
    const next = openDatabase({ dataDir }, [COUNTER, ONE, TIMES_TEN]);
    await sleep(200);
    await first.close();
    const { rows } = await (await next).query('SELECT n FROM counter');
    expect(rows).toEqual([{ n: 10 }]);
    await (await next).close();
  });

  it('is free again after it could not be updated', async () => {
    await expect(openDatabase({ dataDir }, ['nonsense'])).rejects.toThrow('syntax error');
    await (await openDatabase({ dataDir, waitMs: 0 }, [COUNTER])).close();
  });
});
