import { NOT_IN_BACKUPS, TABLES } from '../../../src/service/backup.ts';
import { type Database, migrate, openInMemory } from '../../../src/service/database.ts';
import { grantsFor } from '../../../src/service/rights.ts';

/** The same database for the login of the public half, which has only the rights that a deploy gives it. */
export async function forVisitors(database: Database): Promise<Database> {
  const { rows } = await database.query("SELECT 1 FROM pg_roles WHERE rolname = 'visitors'");
  if (rows.length === 0) await database.define('CREATE ROLE visitors');
  for (const sql of grantsFor('visitors', 'public')) await database.define(sql);
  const transaction: Database['transaction'] = (work) =>
    database.transaction(async (queries) => {
      await queries.query('SET LOCAL ROLE visitors');
      return work(queries);
    });
  const query: Database['query'] = (sql, values) =>
    transaction((queries) => queries.query(sql, values));
  return { ...database, query, transaction };
}

const spare: Database[] = [];

/** An empty database with all tables. Starting one takes a second, so closing keeps it for the next test. */
export async function testDatabase(): Promise<Database> {
  let database = spare.pop();
  if (!database) {
    database = await openInMemory();
    await migrate(database);
  }
  const opened = database;
  let isClosed = false;
  const open = () => {
    if (isClosed) throw new Error('The database is closed');
    return opened;
  };
  return {
    query: async (sql, values) => open().query(sql, values),
    transaction: async (work) => open().transaction(work),
    define: async (sql) => open().define(sql),
    close: async () => {
      if (isClosed) return;
      isClosed = true;
      // What refers to others goes first.
      for (const table of [...NOT_IN_BACKUPS, ...Object.keys(TABLES).reverse()]) {
        await opened.query(`DELETE FROM ${table}`);
      }
      spare.push(opened);
    },
  };
}
