import { NOT_IN_BACKUPS, TABLES } from '../src/service/backup.ts';
import { connect, type Database, isDsql, versionOf } from '../src/service/database.ts';

const OURS = 'made_for_tests';

/**
 * An Aurora DSQL cluster in place of the Postgres server. It has one database, so that is emptied each time.
 * Only one that was new or made by these tests, or a wrong address would cost someone their data.
 */
export async function useDsql(url: string) {
  if (!isDsql(new URL(url).hostname)) throw new Error('This is no address of DSQL');
  const database = await connect({ url, dataDir: '' });
  try {
    await claim(database);
  } catch (error) {
    await database.close();
    throw error;
  }
  // What refers to others goes first.
  const tables = [...NOT_IN_BACKUPS, ...Object.keys(TABLES).reverse()];
  for (const table of [...tables, 'migrations']) {
    await database.define(`DROP TABLE IF EXISTS ${table}`);
  }
  return {
    createDatabase: async (): Promise<string> => {
      // The first time there are no tables, so that the copies race to make them.
      if ((await versionOf(database)) !== null) {
        for (const table of tables) await database.query(`DELETE FROM ${table}`);
      }
      return url;
    },
    stop: () => database.close(),
  };
}

async function claim(database: Database): Promise<void> {
  const find = "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'";
  const names = (await database.query(find)).rows.map((row) => row.table_name);
  if (names.includes(OURS)) return;
  if (names.length > 0) throw new Error('This cluster has tables that are not from these tests');
  await database.define(`CREATE TABLE ${OURS} (id bigint PRIMARY KEY)`);
}
