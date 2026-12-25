import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connect, type Database, dsqlLogin, openDatabase } from '../../../src/service/database.ts';
import { takeOver, useDsql } from '../../dsql.ts';
import { startPostgres } from '../../postgres.ts';

// The tests on DSQL delete every table, so what matters is what they refuse. All but the host is the same here.
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let url: string;
let database: Database;
beforeAll(async () => {
  postgres = await startPostgres();
}, 60_000);
afterAll(() => postgres?.stop());
beforeEach(async () => {
  url = await postgres.createDatabase();
  database = await connect({ url, dataDir: '' });
  return () => database.close();
});

const tables = async () =>
  (
    await database.query(
      "SELECT schemaname || '.' || tablename AS name FROM pg_tables WHERE schemaname !~ '^(pg_|information_)' ORDER BY 1",
    )
  ).rows.map(({ name }) => name);

/** Starts the service on it once, so that it has its tables. */
const useForReal = async (address: string) =>
  (await openDatabase({ url: address, dataDir: '' })).close();

/** Another user of the same database. */
async function addUser(name: string): Promise<string> {
  await database.query(`DROP ROLE IF EXISTS ${name}`);
  await database.query(`CREATE ROLE ${name} LOGIN PASSWORD 'x'`);
  const address = new URL(url);
  address.username = name;
  address.password = 'x';
  return address.href;
}

describe('takeOver', () => {
  it('leaves an empty database as it was', async () => {
    const taken = await takeOver(url);
    await useForReal(await taken.createDatabase());
    expect(await tables()).toContain('public.accounts');
    await taken.createDatabase();
    await taken.stop();
    expect(await tables()).toEqual([]);
  });

  it('goes on after tests that crashed', async () => {
    await database.query('CREATE TABLE made_for_tests (id bigint PRIMARY KEY)');
    await useForReal(url);
    await (await takeOver(url)).stop();
    expect(await tables()).toEqual([]);
  });

  it('refuses a database that is used for real, also after tests', async () => {
    await (await takeOver(url)).stop();
    await useForReal(url);
    const before = await tables();
    await expect(takeOver(url)).rejects.toThrow('not from these tests');
    expect(await tables()).toEqual(before);
  });

  it('refuses tables in the schema of the user', async () => {
    const address = await addUser('svc');
    await database.query('CREATE SCHEMA svc AUTHORIZATION svc');
    await useForReal(address);
    const before = await tables();
    expect(before).toContain('svc.accounts');
    await expect(takeOver(address)).rejects.toThrow('not from these tests');
    await expect(takeOver(url)).rejects.toThrow('not from these tests');
    expect(await tables()).toEqual(before);
  });

  it('refuses a schema of the user that is still empty', async () => {
    const address = await addUser('fresh');
    await database.query('CREATE SCHEMA fresh AUTHORIZATION fresh');
    await expect(takeOver(address)).rejects.toThrow('schema of its own');
    expect(await tables()).toEqual([]);
  });

  it('refuses tables that the user has no right to', async () => {
    await useForReal(url);
    const before = await tables();
    const address = await addUser('stranger');
    await database.query('GRANT CREATE ON SCHEMA public TO stranger');
    await expect(takeOver(address)).rejects.toThrow('not from these tests');
    expect(await tables()).toEqual(before);
  });

  it('is only used for DSQL', async () => {
    await expect(useDsql(url)).rejects.toThrow('no address of DSQL');
    await expect(useDsql('postgres://a@x.dsql.example.com/x')).rejects.toThrow('no address');
  });
});

describe('dsqlLogin', () => {
  const host = 'abc.dsql.us-east-1.on.aws';
  const ssl = { rejectUnauthorized: true };

  it('always checks who answers before it sends a password', () => {
    const login = dsqlLogin(new URL(`postgres://me:a%2Fb@${host}/postgres?sslmode=disable`));
    expect(login).toEqual({ host, user: 'me', password: 'a/b', database: 'postgres', ssl });
  });

  it('is an admin without a password if the address says nothing else', () => {
    expect(dsqlLogin(new URL(`postgres://${host}`))).toEqual({
      ...{ host, user: 'admin', database: 'postgres', ssl },
    });
  });
});
