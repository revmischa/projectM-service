// Gives each function a login of its own to the database: node infra/logins.ts <login>=<role> ...
// `infra/cloud.ts` starts this. DATABASE_URL has a login that may do that.
import { databaseOf } from '../src/config.ts';
import { connect, type Queries } from '../src/service/database.ts';

const LOGIN = /^[a-z][a-z0-9_]*$/;
const ROLE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/;

/** What is missing, one statement each. Logins that point to another role than this one lose that. */
export async function missingLogins(
  queries: Queries,
  wanted: Record<string, string>,
): Promise<string[]> {
  for (const [login, role] of Object.entries(wanted)) {
    // They go into statements that take no values.
    if (!LOGIN.test(login) || !ROLE.test(role)) throw new Error(`Not a login: ${login}=${role}`);
  }
  const { rows: roles } = await queries.query('SELECT rolname FROM pg_roles');
  const { rows: links } = await queries.query(
    'SELECT pg_role_name, arn FROM sys.iam_pg_role_mappings',
  );
  return Object.entries(wanted).flatMap(([login, role]) => {
    const linked = links
      .filter((link) => link.pg_role_name === login)
      .map(({ arn }) => String(arn));
    return [
      ...(roles.some(({ rolname }) => rolname === login)
        ? []
        : [`CREATE ROLE ${login} WITH LOGIN`]),
      ...linked
        .filter((arn) => arn !== role)
        .map((arn) => `AWS IAM REVOKE ${login} FROM '${arn.replaceAll("'", "''")}'`),
      ...(linked.includes(role) ? [] : [`AWS IAM GRANT ${login} TO '${role}'`]),
    ];
  });
}

if (import.meta.main) {
  const wanted = process.argv.slice(2).map((arg) => arg.split('=', 2) as [string, string]);
  const database = await connect(databaseOf(process.env));
  try {
    for (const sql of await missingLogins(database, Object.fromEntries(wanted))) {
      await database.query(sql);
    }
  } finally {
    await database.close();
  }
}
