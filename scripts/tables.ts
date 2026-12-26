// Before each deploy with ROLE: updates the tables, and lets both halves use them.
//   node scripts/tables.ts <login of the public half> <login of the back half>
// DATABASE_URL has a login that may change tables. The logins have to exist.
import { databaseOf } from '../src/config.ts';
import { openDatabase } from '../src/service/database.ts';
import { grantsFor } from '../src/service/rights.ts';

const [visitors, back] = process.argv.slice(2);
if (!visitors || !back) throw new Error('For whom? pnpm tables <public login> <back login>');
const grants = [...grantsFor(visitors, 'public'), ...grantsFor(back, 'back')];
const database = await openDatabase(databaseOf(process.env));
try {
  for (const sql of grants) await database.define(sql);
} finally {
  await database.close();
}
