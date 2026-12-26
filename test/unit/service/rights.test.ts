import { expect, it } from 'vitest';
import { MIGRATIONS } from '../../../src/service/migrations.ts';
import { checkRights, grantsFor } from '../../../src/service/rights.ts';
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

it('asks for tables that exist', async () => {
  const database = await testDatabase();
  await checkRights(database);
  await database.close();
});
