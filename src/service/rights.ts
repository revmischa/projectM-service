import { NOT_IN_BACKUPS, TABLES } from './backup.ts';
import type { Queries } from './database.ts';

/** What only the back half writes to: the worker, payments and schedules. */
const READ_ONLY = 'disputes origins pauses refunds render_tries workers'.split(' ');
/** Moving an account to another takes its purchases along. */
const UPDATE_ONLY = ['purchases'];
const ALL = [...Object.keys(TABLES), ...NOT_IN_BACKUPS, 'migrations'];

/** One statement each, for the login of one half. They can be repeated. */
export function grantsFor(login: string, role: 'public' | 'back'): string[] {
  if (!/^[a-z][a-z0-9_]*$/.test(login)) throw new Error(`Not a name for a login: ${login}`);
  const tables = ALL.map((table) => {
    let rights = 'SELECT, INSERT, UPDATE, DELETE';
    if (role === 'public' && READ_ONLY.includes(table)) rights = 'SELECT';
    if (role === 'public' && UPDATE_ONLY.includes(table)) rights = 'SELECT, UPDATE';
    // The deploy writes the versions.
    if (table === 'migrations') rights = 'SELECT';
    return `GRANT ${rights} ON ${table} TO ${login}`;
  });
  return [`GRANT USAGE ON SCHEMA public TO ${login}`, ...tables];
}

/** Throws if this login can't read a table, so that a forgotten grant shows at the start and not to a visitor. */
export async function checkRights(queries: Queries): Promise<void> {
  await queries.query(ALL.map((table) => `SELECT 1 FROM ${table} WHERE false`).join(' UNION ALL '));
}
