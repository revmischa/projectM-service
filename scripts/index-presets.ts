import { writeFile } from 'node:fs/promises';
import { indexPack } from '../src/presets/pack.ts';

const [dir, output] = process.argv.slice(2);
if (!dir || !output) {
  console.error('Usage: node scripts/index-presets.ts <pack directory> <index.json>');
  process.exit(2);
}
const presets = await indexPack(dir);
await writeFile(output, JSON.stringify(presets));
console.log(`${output}: ${presets.length} presets`);
