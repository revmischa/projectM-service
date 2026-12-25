import { NOT_IN_BACKUPS, TABLES } from '../src/service/backup.ts';
import { connect, type Database, isDsql, versionOf } from '../src/service/database.ts';

const OURS = 'made_for_tests';
// What refers to others goes first.
const EMPTIED = [...NOT_IN_BACKUPS, ...Object.keys(TABLES).reverse()];

/** An Aurora DSQL cluster in place of the Postgres server. */
export async function useDsql(url: string) {
  if (!isDsql(new URL(url).hostname)) throw new Error('This is no address of DSQL');
  return takeOver(url);
}

/**
 * Uses the one database that there is, and empties it each time. It has to be empty at first, or left over from
 * tests that crashed: with a wrong address, this would delete what someone needs.
 */
export async function takeOver(url: string) {
  const database = await connect({ url, dataDir: '' });
  try {
    await claim(database);
    await dropTables(database);
  } catch (error) {
    await database.close();
    throw error;
  }
  return {
    createDatabase: async (): Promise<string> => {
      // The first time there are no tables, so that the copies race to make them.
      if ((await versionOf(database)) !== null) {
        for (const table of EMPTIED) await database.query(`DELETE FROM public.${table}`);
      }
      return url;
    },
    /** Takes the mark away last, so that nobody's data is ever next to it. */
    stop: async () => {
      try {
        await dropTables(database);
        await database.define(`DROP TABLE public.${OURS}`);
      } finally {
        await database.close();
      }
    },
  };
}

async function dropTables(database: Database): Promise<void> {
  for (const table of [...EMPTIED, 'migrations']) {
    await database.define(`DROP TABLE IF EXISTS public.${table}`);
  }
}

/** Marks an empty database as ours. Refuses any other, even if this user has no right to its tables. */
async function claim(database: Database): Promise<void> {
  const { rows } = await database.query(`
    SELECT n.nspname AS schema, c.relname AS name
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND n.nspname NOT IN ('information_schema', 'sys') AND n.nspname NOT LIKE 'pg\\_%'`);
  const isMarked = rows.some(({ schema, name }) => schema === 'public' && name === OURS);
  if (rows.some(({ schema }) => schema !== 'public') || (rows.length > 0 && !isMarked)) {
    throw new Error('This database has tables that are not from these tests');
  }
  // The service names no schema, so its tables would go elsewhere.
  const current = await database.query('SELECT current_schema() AS name');
  if (current.rows[0]?.name !== 'public') throw new Error('This user has a schema of its own');
  if (!isMarked) await database.define(`CREATE TABLE public.${OURS} (id bigint PRIMARY KEY)`);
}
