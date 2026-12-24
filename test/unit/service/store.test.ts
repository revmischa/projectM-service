import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
