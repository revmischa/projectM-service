import { NOT_IN_BACKUPS, TABLES } from './backup.ts';
import type { Queries } from './database.ts';

/** What only the back half writes to: the worker, payments, schedules and updates. */
const READ_ONLY = 'disputes migrations origins pauses refunds render_tries workers'.split(' ');
/** Moving an account to another takes its purchases along. */
const UPDATE_ONLY = ['purchases'];
const ALL = [...Object.keys(TABLES), ...NOT_IN_BACKUPS, 'migrations'];

/** One statement each, for the login of the public half. They can be repeated. */
export function grantsFor(login: string): string[] {
  if (!/^[a-z][a-z0-9_]*$/.test(login)) throw new Error(`Not a name for a login: ${login}`);
  return ALL.map((table) => {
    let rights = 'SELECT, INSERT, UPDATE, DELETE';
    if (READ_ONLY.includes(table)) rights = 'SELECT';
    if (UPDATE_ONLY.includes(table)) rights = 'SELECT, UPDATE';
    return `GRANT ${rights} ON ${table} TO ${login}`;
  });
}

/** Throws if this login can't read a table, so that a forgotten grant shows at the start and not to a visitor. */
export async function checkRights(queries: Queries): Promise<void> {
  await queries.query(ALL.map((table) => `SELECT 1 FROM ${table} WHERE false`).join(' UNION ALL '));
}
