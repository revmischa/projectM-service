// Before each deploy with ROLE: updates the tables, and lets both halves use them.
//   node scripts/tables.ts <login of the public half> <login of the back half>
// DATABASE_URL has a login that may change tables. The logins have to exist.
import { databaseOf } from '../src/config.ts';
import { connect } from '../src/service/database.ts';
import { prepareTables } from '../src/service/rights.ts';

const [visitors, back] = process.argv.slice(2);
if (!visitors || !back) throw new Error('For whom? pnpm tables <public login> <back login>');
const database = await connect(databaseOf(process.env));
try {
  await prepareTables(database, { public: visitors, back });
} finally {
  await database.close();
}
