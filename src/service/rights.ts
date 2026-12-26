import { NOT_IN_BACKUPS, TABLES } from './backup.ts';
import { type Database, migrate, type Queries, RESTORING, versionOf } from './database.ts';
import { MIGRATIONS } from './migrations.ts';

type Role = 'public' | 'back';

/** What only the back half writes to: the worker, payments and schedules. */
const READ_ONLY = 'disputes origins pauses refunds render_tries workers'.split(' ');
/** Moving an account to another takes its purchases along. */
const UPDATE_ONLY = ['purchases'];
const ALL = [...Object.keys(TABLES), ...NOT_IN_BACKUPS, 'migrations'];

const EVERY = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

function rightsOn(table: string, role: Role): string[] {
  // The deploy writes the versions.
  if (table === 'migrations') return ['SELECT'];
  if (role === 'public' && READ_ONLY.includes(table)) return ['SELECT'];
  if (role === 'public' && UPDATE_ONLY.includes(table)) return ['SELECT', 'UPDATE'];
  return EVERY;
}

function checkLogin(login: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(login)) throw new Error(`Not a name for a login: ${login}`);
}

/**
 * One statement each, for the login of one half. They can be repeated. There is none for the schema: every login may
 * use `public` from the start, and DSQL lets nobody change that.
 */
export function grantsFor(login: string, role: Role): string[] {
  checkLogin(login);
  return ALL.map((table) => `GRANT ${rightsOn(table, role).join(', ')} ON ${table} TO ${login}`);
}

/** Takes back what a version before may have given. Leaves alone what is needed, so a running copy goes on. */
export function revokesFor(login: string, role: Role): string[] {
  checkLogin(login);
  return ALL.flatMap((table) => {
    const rights = rightsOn(table, role);
    const others = EVERY.filter((right) => !rights.includes(right));
    return others.length > 0 ? [`REVOKE ${others.join(', ')} ON ${table} FROM ${login}`] : [];
  });
}

/**
 * For a deploy: updates the tables, and gives both logins their rights. If the tables are already newer, this is
 * a way back to the version before, and then the newer rights stay as well.
 */
export async function prepareTables(
  database: Database,
  logins: Record<Role, string>,
  migrations: readonly string[] = MIGRATIONS,
): Promise<void> {
  const version = (await versionOf(database)) ?? 0;
  const isNewer = version > migrations.length && version < RESTORING;
  if (!isNewer) await migrate(database, migrations);
  for (const role of ['public', 'back'] as const) {
    const revokes = isNewer ? [] : revokesFor(logins[role], role);
    for (const sql of [...grantsFor(logins[role], role), ...revokes]) await database.define(sql);
  }
}

/** Throws if this login can't read a table, so that a forgotten grant shows at the start and not to a visitor. */
export async function checkRights(queries: Queries): Promise<void> {
  await queries.query(ALL.map((table) => `SELECT 1 FROM ${table} WHERE false`).join(' UNION ALL '));
}
