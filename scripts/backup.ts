import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.ts';
import { backUp } from '../src/service/backup.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'database-only': { type: 'boolean', default: false } },
});
const [target] = positionals;
if (!target) {
  console.error(`Usage: pnpm backup <new folder>
  --database-only   leave out uploads, videos and presets
Copies DATA_DIR. The service can keep running.`);
  process.exit(2);
}
const { dataDir } = loadConfig(process.env);
await backUp(dataDir, target, { databaseOnly: values['database-only'] });
console.log(`${dataDir} is backed up in ${target}`);
