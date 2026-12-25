import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.ts';

export type Value = string | number | bigint | null | Uint8Array;
export type Row = Record<string, Value>;

export interface Queries {
  /** The values take the place of the question marks. `changes` is how many rows it changed. */
  query(sql: string, values?: Value[]): Promise<{ rows: Row[]; changes: number }>;
}

export interface Database extends Queries {
  /**
   * Commits when the work is done, or takes everything back if it throws. The work has to use the
   * queries that it is given, since the ones of the database wait for the end of the transaction.
   */
  transaction<T>(work: (queries: Queries) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const BUSY_TIMEOUT_MS = 5000;

/** Opens a SQLite file, and updates its tables. The migrations are only passed in by tests. */
export async function openDatabase(
  path: string,
  migrations: readonly string[] = MIGRATIONS,
): Promise<Database> {
  // Set before anything else: another process may be using the database.
  const db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
  try {
    useWal(db);
    db.exec('PRAGMA foreign_keys = ON');
    const database = new SqliteDatabase(db);
    await database.transaction(async () => migrate(db, migrations));
    return database;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** There is one connection, so everything else waits while a transaction is open. */
class SqliteDatabase implements Database {
  readonly #db: DatabaseSync;
  #last: Promise<unknown> = Promise.resolve();

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#last.then(work);
    this.#last = done.catch(() => {});
    return done;
  }

  async #query(sql: string, values: Value[] = []) {
    const statement = this.#db.prepare(sql);
    if (statement.columns().length === 0) {
      return { rows: [], changes: Number(statement.run(...values).changes) };
    }
    const rows = statement.all(...values) as Row[];
    return { rows, changes: rows.length };
  }

  query(sql: string, values?: Value[]) {
    return this.#inTurn(async () => this.#query(sql, values));
  }

  transaction<T>(work: (queries: Queries) => Promise<T>): Promise<T> {
    return this.#inTurn(async () => {
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        const result = await work({ query: async (sql, values) => this.#query(sql, values) });
        this.#db.exec('COMMIT');
        return result;
      } catch (error) {
        // On a full disk SQLite has already done that itself.
        if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.#inTurn(async () => this.#db.close());
  }
}

/**
 * The file remembers this mode, so it is only switched once. SQLite doesn't wait
 * for others while switching, so two processes creating a database need the loop.
 * Where WAL doesn't work, SQLite may also just stay in the old mode without an error.
 */
function useWal(db: DatabaseSync): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  while (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
    let failure: unknown;
    try {
      if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode === 'wal') return;
    } catch (error) {
      failure = error;
    }
    if (Date.now() > deadline) {
      throw failure ?? new Error('The database needs WAL, which does not work on this disk');
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/** Reads the version under the write lock, so that each migration runs once. */
function migrate(db: DatabaseSync, migrations: readonly string[]): void {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version > migrations.length) {
    throw new Error(
      `The database is at version ${version}, and this code only knows ${migrations.length}. ` +
        'Run the newer code, or restore a backup from before the update',
    );
  }
  if (version === migrations.length) return;
  for (const sql of migrations.slice(version)) db.exec(sql);
  db.exec(`PRAGMA user_version = ${migrations.length}`);
}
