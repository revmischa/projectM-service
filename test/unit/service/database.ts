import { NOT_IN_BACKUPS, TABLES } from '../../../src/service/backup.ts';
import { type Database, migrate, openInMemory } from '../../../src/service/database.ts';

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
