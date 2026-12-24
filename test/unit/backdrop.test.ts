import { readdir, readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));

it('has every file for the presets behind the website, and none that were removed', async () => {
  const ids: string[] = (await json('public/backdrop/index.json')).map((p: { id: string }) => p.id);
  const files = ids.flatMap((id) => [`${id}.jpg`, `${id}.milk`, `${id}.mp4`]);
  expect((await readdir('public/backdrop')).sort()).toEqual([...files, 'index.json'].sort());
  const removed = Object.keys(await json('presets/removed.json'));
  expect(ids.filter((id) => removed.includes(id))).toEqual([]);
});
