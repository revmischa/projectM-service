import { loadConfig } from '../src/config.ts';
import { restore } from '../src/service/backup.ts';

const [backup] = process.argv.slice(2);
if (!backup) {
  console.error(`Usage: pnpm restore <backup folder>
Copies it into DATA_DIR, which can't have a database yet. Stop the service first.`);
  process.exit(2);
}
const { dataDir } = loadConfig(process.env);
await restore(backup, dataDir);
console.log(`${backup} is restored to ${dataDir}`);
