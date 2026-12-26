import { constants, createReadStream } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import {
  connect,
  type Database,
  type DatabaseOptions,
  makeVersions,
  type Queries,
  RESTORING,
  type Row,
  versionOf,
} from './database.ts';
import { MIGRATIONS } from './migrations.ts';

const DUMP = 'database.jsonl';
/** DSQL takes 10 MiB in one transaction. */
const ROWS_AT_ONCE = 200;

/** These only matter right now. */
export const NOT_IN_BACKUPS = [
  'download_counts',
  'locks',
  'origins',
  'pauses',
  'progress',
  'request_counts',
  'workers',
];

/** Every other table with its key, and after the ones that it refers to. */
export const TABLES: Record<string, string[]> = {
  accounts: ['id'],
  credit_entries: ['reference'],
  uploads: ['id'],
  renders: ['id'],
  render_tries: ['id'],
  purchases: ['payment'],
  refunds: ['id'],
  disputes: ['id'],
  checkouts: ['id'],
  sessions: ['token_hash'],
  passkeys: ['id'],
  identities: ['provider', 'subject'],
  sent: ['day'],
};

/**
 * Copies the database and the data folder. The database comes first, so every file it knows is
 * copied after it, unless it was deleted since. One in the data folder can only be read while the
 * service is stopped.
 */
export async function backUp(
  database: DatabaseOptions,
  folder: string,
  { databaseOnly = false }: { databaseOnly?: boolean } = {},
): Promise<void> {
  const { dataDir } = database;
  // Without a slash at the end, which would put the partial backup inside the folder.
  const target = resolve(folder);
  if (await lstat(target).catch(() => null)) throw new Error(`${target} already exists`);
  if (!relative(await realPath(dataDir), await realPath(target)).startsWith('..')) {
    throw new Error('The backup has to go outside the data folder');
  }
  if (!database.url && !(await exists(join(dataDir, 'database')))) {
    throw new Error(`${dataDir} has no database`);
  }
  // So that an interrupted backup doesn't look like a complete one.
  const partial = `${target}.partial`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true });
  const source = await connect({ waitMs: 0, ...database });
  try {
    await dump(source, join(partial, DUMP));
  } finally {
    await source.close();
  }
  if (!databaseOnly) await copyFolder(dataDir, partial);
  await rename(partial, target);
}

/**
 * Puts a backup into an empty database, and into a data folder. The service must not be running. It
 * updates the tables when it starts, if the backup is older.
 */
export async function restore(backup: string, database: DatabaseOptions): Promise<void> {
  const version = await checkDump(join(backup, DUMP));
  const { dataDir } = database;
  if (!database.url && (await exists(join(dataDir, 'database')))) {
    throw new Error(`${dataDir} already has a database. Move it away first`);
  }
  const target = await connect({ waitMs: 0, ...database });
  try {
    if ((await versionOf(target)) !== null) throw new Error('The database is not empty');
    await makeVersions(target);
    // Keeps the service from starting on a part of it.
    const setVersion = 'INSERT INTO migrations (version, applied_at) VALUES ($1, $2)';
    await target.query(setVersion, [RESTORING, Date.now()]);
    for (const sql of MIGRATIONS.slice(0, version)) await target.define(sql);
    await fill(target, join(backup, DUMP));
    await copyFolder(backup, dataDir);
    await target.transaction(async (queries) => {
      await queries.query('DELETE FROM migrations');
      for (let i = 1; i <= version; i++) await queries.query(setVersion, [i, Date.now()]);
    });
  } finally {
    await target.close();
  }
}

// The database as text: a line about the whole, one for each row, and one with their number.

const headSchema = z.object({ version: z.int().positive() });
const rowSchema = z.tuple([
  z.string(),
  z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
]);
const endSchema = z.object({ rows: z.int().min(0) });

async function dump(database: Database, path: string): Promise<void> {
  await database.transaction(async (queries) => {
    const version = await versionOf(queries);
    if (!version || version > MIGRATIONS.length) {
      throw new Error('This database is empty, unfinished or from another version of the code');
    }
    // From the start if the transaction runs again.
    const file = await open(path, 'w');
    try {
      const write = (lines: unknown[]) =>
        file.appendFile(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
      await write([{ version }]);
      let count = 0;
      for (const [table, key] of Object.entries(TABLES)) {
        for await (const rows of pages(queries, table, key)) {
          await write(rows.map((row) => [table, row]));
          count += rows.length;
        }
      }
      await write([{ rows: count }]);
      await file.sync();
    } finally {
      await file.close();
    }
  });
}

/** All rows of a table, some at a time. */
async function* pages(queries: Queries, table: string, key: string[]): AsyncGenerator<Row[]> {
  const keys = key.join(', ');
  const places = key.map((_, i) => `$${i + 1}`).join(', ');
  let last: Row | undefined;
  for (;;) {
    const after = last ? `WHERE (${keys}) > (${places})` : '';
    const { rows } = await queries.query(
      `SELECT * FROM ${table} ${after} ORDER BY ${keys} LIMIT ${ROWS_AT_ONCE}`,
      last ? key.map((name) => last?.[name] ?? null) : [],
    );
    if (rows.length > 0) yield rows;
    if (rows.length < ROWS_AT_ONCE) return;
    last = rows.at(-1);
  }
}

const linesOf = (path: string) =>
  createInterface({ input: createReadStream(path), crlfDelay: Number.POSITIVE_INFINITY });

/** Reads all of it before anything is changed, and returns the version of its tables. */
async function checkDump(path: string): Promise<number> {
  if (!(await exists(path))) throw new Error(`There is no ${path}`);
  let version: number | undefined;
  let rows = 0;
  let isComplete = false;
  try {
    for await (const line of linesOf(path)) {
      const value: unknown = JSON.parse(line);
      if (version === undefined) version = headSchema.parse(value).version;
      else if (Array.isArray(value)) {
        if (!TABLES[rowSchema.parse(value)[0]]) throw new Error('An unknown table');
        rows++;
      } else isComplete = endSchema.parse(value).rows === rows;
    }
  } catch (error) {
    throw new Error(`${path} is damaged`, { cause: error });
  }
  if (!version || !isComplete) throw new Error(`${path} is not complete`);
  if (version > MIGRATIONS.length) throw new Error(`${path} is from newer code. Use that one`);
  return version;
}

async function fill(database: Database, path: string): Promise<void> {
  let table = '';
  let rows: Row[] = [];
  const insert = async () => {
    const [first] = rows;
    if (!first) return;
    const names = Object.keys(first);
    const values = rows.flatMap((row) => names.map((name) => row[name] ?? null));
    const places = rows.map(
      (_, r) => `(${names.map((_, n) => `$${r * names.length + n + 1}`).join(', ')})`,
    );
    const columns = names.map((name) => `"${name.replaceAll('"', '""')}"`).join(', ');
    await database.query(`INSERT INTO ${table} (${columns}) VALUES ${places.join(', ')}`, values);
    rows = [];
  };
  for await (const line of linesOf(path)) {
    const parsed = rowSchema.safeParse(JSON.parse(line));
    if (!parsed.success) continue;
    const [name, row] = parsed.data;
    if (name !== table || rows.length === ROWS_AT_ONCE) await insert();
    table = name;
    rows.push(row);
  }
  await insert();
}

// Files

/** The folder, its lock, and the text in a backup. */
const isDatabase = (name: string) => /^database(\.|$)/.test(name);

/** Everything but the database, half-done work and half-done uploads. */
async function copyFolder(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const name of await readdir(from)) {
    if (isDatabase(name) || name === 'work') continue;
    await copy(join(from, name), join(to, name));
  }
}

async function copy(from: string, to: string): Promise<void> {
  // The preset pack is a git checkout, and its history is of no use here.
  if (from.endsWith('.partial') || basename(from) === '.git') return;
  try {
    if ((await stat(from)).isDirectory()) {
      await mkdir(to, { recursive: true });
      for (const name of await readdir(from)) await copy(join(from, name), join(to, name));
    } else {
      // Shares the space on file systems that can.
      await copyFile(from, to, constants.COPYFILE_FICLONE);
    }
  } catch (error) {
    // The service deletes files that are past their time.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (await exists(from))) throw error;
  }
}

/** Where a path really leads, also if the last parts of it don't exist yet. */
async function realPath(path: string): Promise<string> {
  const full = resolve(path);
  try {
    return await realpath(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || full === dirname(full)) throw error;
    return join(await realPath(dirname(full)), basename(full));
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}
