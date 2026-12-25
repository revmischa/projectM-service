import { databaseOf } from '../src/config.ts';
import { restore } from '../src/service/backup.ts';

const [backup] = process.argv.slice(2);
if (!backup) {
  console.error(`Usage: pnpm restore <backup folder>
Copies it into DATA_DIR and the database, which has to be empty. Stop the service first.`);
  process.exit(2);
}
// It has everyone's songs and videos.
process.umask(0o077);
await restore(backup, databaseOf(process.env));
console.log(`${backup} is restored`);
