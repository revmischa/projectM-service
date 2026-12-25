import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';

let dir = '';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'samples-test-'));
  await writeFile(join(dir, 'list.json'), JSON.stringify({ by: { name: 'A' }, samples: [] }));
  await mkdir(join(dir, 'data/presets'), { recursive: true });
  await mkdir(join(dir, 'presets'));
  await writeFile(join(dir, 'data/presets/index.json'), '[]');
  for (const list of ['removed', 'screened-out']) {
    await writeFile(join(dir, `presets/${list}.json`), '{}');
  }
});
afterEach(() => rm(dir, { recursive: true }));

const script = join(import.meta.dirname, '../../scripts/samples.ts');
const make = (out: string) =>
  promisify(execFile)(process.execPath, [script, 'list.json', out], { cwd: dir });

// Starts the script five times, which takes a while on a busy machine.
it('only replaces a folder with nothing but samples in it', { timeout: 20_000 }, async () => {
  const out = join(dir, 'out');
  await mkdir(out);
  const refused = async (...names: string[]) => {
    await expect(make(out)).rejects.toThrow('has other files in it');
    expect((await readdir(out)).toSorted()).toEqual(names);
  };
  await writeFile(join(out, 'song.mp3'), 'mine');
  await refused('song.mp3');
  // Some other program's index.
  await writeFile(join(out, 'index.json'), '{"files":["song.mp3"]}');
  await refused('index.json', 'song.mp3');
  // Samples, and something that isn't one.
  await writeFile(join(out, 'index.json'), '{"by":{"name":"A"},"samples":[{"id":"other"}]}');
  await refused('index.json', 'song.mp3');

  await writeFile(join(out, 'index.json'), '{"by":{"name":"A"},"samples":[{"id":"song"}]}');
  await make(out);
  expect(await readdir(out)).toEqual(['index.json']);
  await make(out);
});

it('leaves a folder alone that is called like its own work', async () => {
  await mkdir(join(dir, 'out.new'));
  await writeFile(join(dir, 'out.new/mine'), '');
  await make(join(dir, 'out'));
  expect(await readdir(join(dir, 'out'))).toEqual(['index.json']);
  expect(await readdir(join(dir, 'out.new'))).toEqual(['mine']);
});
