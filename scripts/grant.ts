// Lets the login of the public half use the tables: node scripts/grant.ts <login>
// DATABASE_URL has the login that made them.
import { databaseOf } from '../src/config.ts';
import { connect } from '../src/service/database.ts';
import { grantsFor } from '../src/service/rights.ts';

const [login] = process.argv.slice(2);
if (!login) throw new Error('Whose rights? pnpm grant <login>');
const database = await connect(databaseOf(process.env));
try {
  for (const sql of grantsFor(login)) await database.define(sql);
} finally {
  await database.close();
}
