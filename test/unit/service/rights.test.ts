import { expect, it } from 'vitest';
import { openInMemory, RESTORING, versionOf } from '../../../src/service/database.ts';
import { MIGRATIONS } from '../../../src/service/migrations.ts';
import { checkRights, grantsFor, prepareTables } from '../../../src/service/rights.ts';
import { testDatabase } from './database.ts';

it('has a grant for every table, and lets nobody write to the versions', async () => {
  const grants = grantsFor('visitors', 'public');
  const made = MIGRATIONS.flatMap(
    (sql) => /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql)?.[1] ?? [],
  );
  expect(grants.shift()).toBe('GRANT USAGE ON SCHEMA public TO visitors');
  const granted = grants.map((sql) => / ON (\w+) TO visitors$/.exec(sql)?.[1]);
  expect(granted.sort()).toEqual([...made, 'migrations'].sort());
  expect(grants).toContain('GRANT SELECT ON migrations TO visitors');
  expect(grants).toContain('GRANT SELECT ON pauses TO visitors');
  const back = grantsFor('worker', 'back');
  expect(back.filter((sql) => sql.startsWith('GRANT SELECT ON'))).toEqual([
    'GRANT SELECT ON migrations TO worker',
  ]);
  expect(() => grantsFor('a; DROP TABLE accounts', 'back')).toThrow('Not a name');
});

it('takes back rights that a version before gave, but not on the way back to it', async () => {
  const database = await openInMemory();
  await database.define('CREATE ROLE visitors');
  await database.define('CREATE ROLE worker');
  const logins = { public: 'visitors', back: 'worker' };
  const canWrite = async (login: string) => {
    const sql = `SELECT has_table_privilege('${login}', 'pauses', 'INSERT') AS can`;
    return (await database.query(sql)).rows[0]?.can;
  };
  await prepareTables(database, logins);
  expect([await canWrite('visitors'), await canWrite('worker')]).toEqual([false, true]);
  await database.define('GRANT INSERT ON pauses TO visitors');

  // This one only knows the tables before the last.
  await prepareTables(database, logins, MIGRATIONS.slice(0, -1));
  expect(await versionOf(database)).toBe(MIGRATIONS.length);
  expect(await canWrite('visitors')).toBe(true);
  await prepareTables(database, logins);
  expect(await canWrite('visitors')).toBe(false);

  const later = [...MIGRATIONS, 'CREATE TABLE IF NOT EXISTS more (n bigint)'];
  await prepareTables(database, logins, later);
  expect(await versionOf(database)).toBe(later.length);
  await database.query('INSERT INTO migrations VALUES ($1, 1)', [RESTORING]);
  await expect(prepareTables(database, logins)).rejects.toThrow('only restored in part');
  await database.close();
});

it('asks for tables that exist', async () => {
  const database = await testDatabase();
  await checkRights(database);
  await database.close();
});
