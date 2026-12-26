import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import pg from 'pg';
import { ServiceError } from './errors.ts';
import { MIGRATIONS } from './migrations.ts';

export type Value = string | number | boolean | null;
export type Row = Record<string, Value>;

export interface Queries {
  /** `changes` is how many rows it changed. */
  query(sql: string, values?: Value[]): Promise<{ rows: Row[]; changes: number }>;
}

/** Postgres, or something that speaks like it. */
export interface Database extends Queries {
  /**
   * Commits when the work is done, or takes everything back if it throws. The work sees the database
   * as it was at the start. If a row that it changes was changed by someone else since then, all of it
   * runs again, so it can't do anything else that shouldn't happen twice.
   */
  transaction<T>(work: (queries: Queries) => Promise<T>): Promise<T>;
  /** Changes a table or an index. */
  define(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** How long a query may take, so that a database that hangs doesn't hang us. */
const QUERY_MS = 8000;
const CONNECT_MS = 5000;
const CONNECTIONS = 10;
/** With the waiting in between, that is a few seconds. */
const MAX_TRIES = 20;
/** DSQL ends connections after an hour. */
const KEEP_CONNECTION_SECONDS = 50 * 60;
/** Stopping takes a copy up to 15 seconds. */
const WAIT_FOR_FOLDER_MS = 20_000;

export interface DatabaseOptions {
  /** `postgres://...`. For Aurora DSQL, `postgres://admin@<cluster>.dsql.<region>.on.aws/postgres`. */
  url?: string | undefined;
  /** Has a database of its own in here if there is no address. */
  dataDir: string;
  /** How long to wait for another process that uses the folder. */
  waitMs?: number;
}

/** Opens the database and updates its tables. The migrations are only passed in by tests. */
export async function openDatabase(
  options: DatabaseOptions,
  migrations?: readonly string[],
  rules?: MigrationRules,
): Promise<Database> {
  const database = await connect(options);
  try {
    await migrate(database, migrations, rules);
    return database;
  } catch (error) {
    await database.close();
    throw error;
  }
}

/**
 * For a process that may not change tables. Another one has to update them first. Newer tables are fine, since
 * a migration only adds things: a copy of the version before can still start during a deploy.
 */
export async function openUpdatedDatabase(options: DatabaseOptions): Promise<Database> {
  const database = await connect(options);
  try {
    const version = await versionOf(database);
    if (version !== null && version >= RESTORING) throw restoredInPart();
    if ((version ?? 0) < MIGRATIONS.length) {
      throw new UnusableError(
        `The database is at version ${version ?? 0}, and this code needs ${MIGRATIONS.length}. ` +
          'Start the back half first, which updates it',
      );
    }
    return database;
  } catch (error) {
    await database.close();
    throw error;
  }
}

/** Without updating the tables. */
export async function connect({ url, dataDir, waitMs }: DatabaseOptions): Promise<Database> {
  return url ? connectTo(url) : openFolder(databaseFolder(dataDir), waitMs ?? WAIT_FOR_FOLDER_MS);
}

const databaseFolder = (dataDir: string) => join(dataDir, 'database');

export const isDsql = (host: string) => /\.dsql(-\w+)?\.[\w-]+\.on\.aws$/.test(host);

// Running again

/** Someone else changed the same row, or a table, or each waits for the other. */
const CONFLICTS = ['40001', '40P01'];
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
const isConflict = (error: unknown) => CONFLICTS.includes(String(codeOf(error)));

/** Waits a little longer each time, and not as long as the others. */
async function retrying<T>(work: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await work();
    } catch (error) {
      if (!isConflict(error)) throw error;
      if (tries >= MAX_TRIES) {
        const message = 'Too much is happening at once. Try again in a moment';
        throw new ServiceError('busy', message);
      }
      await sleep(Math.random() * Math.min(500, 5 * 2 ** tries));
    }
  }
}

// A server

async function connectTo(url: string): Promise<Database> {
  const address = new URL(url);
  const common = {
    max: CONNECTIONS,
    connectionTimeoutMillis: CONNECT_MS,
    maxLifetimeSeconds: KEEP_CONNECTION_SECONDS,
    query_timeout: QUERY_MS,
    types: { getTypeParser },
  };
  if (!isDsql(address.hostname)) {
    // A copy of us that is stuck in a transaction would keep its rows from everybody.
    const limits = { statement_timeout: QUERY_MS, idle_in_transaction_session_timeout: QUERY_MS };
    return new Server(new pg.Pool({ connectionString: url, ...common, ...limits }), false);
  }
  const login = dsqlLogin(address);
  // Such as a token that someone else made, which opens nothing but this cluster.
  if (login.password) return new Server(new pg.Pool({ ...login, ...common }), true);
  // Signs in with the AWS credentials that it finds.
  const { AuroraDSQLPool } = await import('@aws/aurora-dsql-node-postgres-connector');
  return new Server(new AuroraDSQLPool({ ...login, ...common }), true);
}

/** Not the address itself, since its `sslmode` could turn off TLS or the check of who answers. */
export function dsqlLogin({ hostname, username, password, pathname }: URL) {
  return {
    host: hostname,
    user: decodeURIComponent(username) || 'admin',
    ...(password && { password: decodeURIComponent(password) }),
    database: pathname.slice(1) || 'postgres',
    // Not `true`, which an environment variable of Node can weaken.
    ssl: { rejectUnauthorized: true },
  };
}

/** Everything that we count fits into a number, but comes as text by default. */
const NUMBERS: number[] = [pg.types.builtins.INT8, pg.types.builtins.NUMERIC];
const getTypeParser = ((type: number, format?: 'text' | 'binary') =>
  NUMBERS.includes(type) ? Number : pg.types.getTypeParser(type, format as 'text')) as never;

class Server implements Database {
  readonly #pool: pg.Pool;
  readonly #isDsql: boolean;

  constructor(pool: pg.Pool, isDsql: boolean) {
    this.#pool = pool;
    this.#isDsql = isDsql;
    // An idle connection that breaks is replaced. Without this it would end the process.
    pool.on('error', () => {});
  }

  query(sql: string, values?: Value[]) {
    return retrying(() => queriesOf(this.#pool).query(sql, values));
  }

  transaction<T>(work: (queries: Queries) => Promise<T>): Promise<T> {
    return retrying(async () => {
      const client = await this.#pool.connect();
      let broken = false;
      try {
        // The only level that DSQL has.
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const result = await work(queriesOf(client));
        // Answers ROLLBACK if a query failed and the work went on without it.
        const { command } = await client.query('COMMIT');
        if (command !== 'COMMIT') throw new Error('The transaction had failed already');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {
          broken = true;
        });
        throw error;
      } finally {
        client.release(broken);
      }
    });
  }

  async define(sql: string): Promise<void> {
    await this.query(this.#isDsql ? forDsql(sql) : sql);
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

/** There, an index is always made in the background. */
export const forDsql = (sql: string) => sql.replace(/^(CREATE (UNIQUE )?INDEX) /, '$1 ASYNC ');

const queriesOf = (client: pg.Pool | pg.PoolClient): Queries => ({
  query: async (sql, values = []) => {
    const { rows, rowCount } = await client.query<Row>(sql, values);
    return { rows, changes: rowCount ?? 0 };
  },
});

// A folder

/** Postgres inside this process, so no other one can use the folder at the same time. */
async function openFolder(folder: string, waitMs: number): Promise<Database> {
  await mkdir(folder, { recursive: true });
  const lock = await lockFolder(folder, waitMs);
  try {
    // It can't follow a link itself.
    return new Embedded(await PGlite.create(await realpath(folder)), lock);
  } catch (error) {
    lock.close();
    throw error;
  }
}

/** Only in memory, for tests. */
export const openInMemory = async (): Promise<Database> => new Embedded(await PGlite.create());

/**
 * The system takes this lock back when a process ends, however that happens. Node can't lock files
 * itself, but SQLite does.
 */
async function lockFolder(folder: string, waitMs: number): Promise<DatabaseSync> {
  const deadline = Date.now() + waitMs;
  const lock = new DatabaseSync(`${folder}.lock`, { timeout: 0 });
  for (;;) {
    try {
      lock.exec('BEGIN EXCLUSIVE');
      return lock;
    } catch (error) {
      if (Date.now() > deadline) {
        lock.close();
        throw new Error(`Another process is using ${folder}`, { cause: error });
      }
      await sleep(100);
    }
  }
}

class Embedded implements Database {
  readonly #db: PGlite;
  readonly #lock: DatabaseSync | undefined;

  constructor(db: PGlite, lock?: DatabaseSync) {
    this.#db = db;
    this.#lock = lock;
  }

  async #query(db: PGlite | Transaction, sql: string, values?: Value[]) {
    const { rows, affectedRows = 0 } = await db.query<Row>(sql, values);
    return { rows, changes: affectedRows };
  }

  query(sql: string, values?: Value[]) {
    return this.#query(this.#db, sql, values);
  }

  /** There is one connection, so everything else waits until it is over. */
  transaction<T>(work: (queries: Queries) => Promise<T>): Promise<T> {
    return this.#db.transaction((db) =>
      work({ query: (sql, values) => this.#query(db, sql, values) }),
    );
  }

  async define(sql: string): Promise<void> {
    await this.query(sql);
  }

  async close(): Promise<void> {
    await this.#db.close();
    this.#lock?.close();
  }
}

// Updating the tables

const NO_SUCH_TABLE = '42P01';

/** In place of a version, until everything is back from a backup. */
export const RESTORING = 1_000_000;

/** How many of the migrations it has, or null for a database without any tables of ours. */
export async function versionOf(queries: Queries): Promise<number | null> {
  try {
    const { rows } = await queries.query('SELECT max(version) AS version FROM migrations');
    return Number(rows[0]?.version ?? 0);
  } catch (error) {
    if (codeOf(error) === NO_SUCH_TABLE) return null;
    throw error;
  }
}

export const makeVersions = (database: Database): Promise<void> =>
  database.define(
    'CREATE TABLE IF NOT EXISTS migrations (version bigint PRIMARY KEY, applied_at bigint NOT NULL)',
  );

export interface MigrationRules {
  /** For copies of the version before that start during a deploy, or after going back to it. */
  newerIsFine?: boolean;
}

/**
 * DSQL takes one change of a table at a time, without anything else in its transaction. So a process
 * that ends in between, or another one that does the same, can make one run again.
 */
export async function migrate(
  database: Database,
  migrations: readonly string[] = MIGRATIONS,
  { newerIsFine = false }: MigrationRules = {},
): Promise<void> {
  const step = async () => {
    const version = await versionOf(database);
    if (version === null) {
      await makeVersions(database);
      return false;
    }
    if (version >= RESTORING) {
      throw restoredInPart();
    }
    if (version > migrations.length) {
      if (newerIsFine) return true;
      throw new UnusableError(
        `The database is at version ${version}, and this code only knows ${migrations.length}. ` +
          'Run the newer code, or restore a backup from before the update',
      );
    }
    const sql = migrations[version];
    if (sql === undefined) return true;
    const done = 'INSERT INTO migrations (version, applied_at) VALUES ($1, $2)';
    const values = [version + 1, Date.now()];
    if (/^(CREATE|ALTER|DROP) /.test(sql)) {
      await database.define(sql);
      await database.query(`${done} ON CONFLICT DO NOTHING`, values);
    } else {
      // Changes rows, which has to happen once.
      await database.transaction(async (queries) => {
        await queries.query(done, values);
        await queries.query(sql);
      });
    }
    return false;
  };
  let failures = 0;
  for (;;) {
    try {
      if (await step()) return;
      failures = 0;
    } catch (error) {
      // Two processes that make the same table at once can get in each other's way.
      if (error instanceof UnusableError || ++failures > 5) throw error;
      await sleep(Math.random() * 200);
    }
  }
}

class UnusableError extends Error {
  override name = 'UnusableError';
}

const restoredInPart = () =>
  new UnusableError('A backup was only restored in part. Start again with an empty one');
