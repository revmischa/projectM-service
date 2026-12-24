// Opens a database at a given moment, for store.test.ts to run several at once.
import { Store } from '../../../src/service/store.ts';

const [path = '', at = '0', migrations] = process.argv.slice(2);
while (Date.now() < Number(at));
new Store(path, migrations ? JSON.parse(migrations) : undefined).close();
