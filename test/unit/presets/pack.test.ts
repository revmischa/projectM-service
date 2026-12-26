import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { indexPack, loadCatalog, presetId } from '../../../src/presets/pack.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pack-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function write(path: string, content: string) {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), content);
}

describe('indexPack', () => {
  it('indexes presets by content', async () => {
    await write('Fractal/Spirals/B & c.milk', 'one');
    await write('Fractal/top.milk', 'two');
    await write('Hypnotic/Copy/same as b.milk', 'one');
    await write('! Transition/Fade/x.milk', 'three');
    await write('loose.milk', 'four');
    await write('Fractal/readme.txt', 'five');

    expect(await indexPack(dir)).toEqual([
      {
        id: presetId(Buffer.from('one')),
        name: 'B & c',
        category: 'Fractal',
        subcategory: 'Spirals',
        path: 'Fractal/Spirals/B & c.milk',
      },
      {
        id: presetId(Buffer.from('two')),
        name: 'top',
        category: 'Fractal',
        path: 'Fractal/top.milk',
      },
    ]);
  });

  it('leaves out names that not every computer can store, for the same list on all of them', async () => {
    await write(`Fractal/${'a'.repeat(138)}.milk`, 'fits');
    await write(`Fractal/${'b'.repeat(139)}.milk`, 'too long');
    await write(`Fractal/${'é'.repeat(70)}.milk`, 'too long in bytes');
    expect((await indexPack(dir)).map(({ id }) => id)).toEqual([presetId(Buffer.from('fits'))]);
  });
});

describe('loadCatalog', () => {
  it('applies every blocklist', async () => {
    for (const name of ['a', 'b', 'c']) await write(`pack/Fractal/${name}.milk`, name);
    const [a, b, c] = await indexPack(join(dir, 'pack'));
    await write('index.json', JSON.stringify([a, b, c]));
    await write('removed.json', JSON.stringify({ [a?.id ?? '']: 'author asked' }));
    await write('screened.json', JSON.stringify({ [b?.id ?? '']: 'mostly black' }));

    const catalog = await loadCatalog(join(dir, 'index.json'), [
      join(dir, 'removed.json'),
      join(dir, 'screened.json'),
    ]);
    expect(catalog.filter().map(({ name }) => name)).toEqual(['c']);
  });

  it('refuses a malformed blocklist rather than showing a removed preset', async () => {
    await write('index.json', '[]');
    await write('removed.json', JSON.stringify({ 'Some preset.milk': 'author asked' }));
    await expect(
      loadCatalog(join(dir, 'index.json'), [join(dir, 'removed.json')]),
    ).rejects.toThrow();
  });
});
