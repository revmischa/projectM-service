// Opens a database at a given moment, for store.test.ts to run several at once.
import { openDatabase } from '../../../src/service/database.ts';

const [path = '', at = '0', migrations] = process.argv.slice(2);
while (Date.now() < Number(at));
await (await openDatabase(path, migrations ? JSON.parse(migrations) : undefined)).close();
