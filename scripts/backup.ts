import { parseArgs } from 'node:util';
import { databaseOf } from '../src/config.ts';
import { backUp } from '../src/service/backup.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'database-only': { type: 'boolean', default: false } },
});
const [target] = positionals;
if (!target) {
  console.error(`Usage: pnpm backup <new folder>
  --database-only   leave out uploads, videos and presets
Copies the database and DATA_DIR. Stop the service first, unless it has a DATABASE_URL.`);
  process.exit(2);
}
await backUp(databaseOf(process.env), target, { databaseOnly: values['database-only'] });
console.log(`The backup is in ${target}`);
