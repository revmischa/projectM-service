import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backUp, restore } from '../../../src/service/backup.ts';
import { openDatabase } from '../../../src/service/database.ts';
import { Store } from '../../../src/service/store.ts';
import { harness } from './harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
let data: string;
let target: string;
let store: Store;
beforeEach(async () => {
  h = await harness();
  data = join(h.dir, 'data');
  target = join(h.dir, 'backup');
  await mkdir(data);
  store = new Store(await openDatabase(join(data, 'service.sqlite')));
  await store.createAccount({ id: 'someone', keyHash: 'hash', ip: 'ip', createdAt: 1 });
});
afterEach(async () => {
  await store.close();
  await h.close();
});

async function write(path: string, content = 'x') {
  await mkdir(join(data, path, '..'), { recursive: true });
  await writeFile(join(data, path), content);
}
const files = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();

describe('backUp', () => {
  it('copies an open database with its latest changes, and the files', async () => {
    await write('files/videos/ren_1.mp4', 'video');
    await write('files/uploads/upl_1.123.partial');
    await write('work/someone/video.mp4');
    await write('presets/pack/.git/config');
    await write('presets/index.json');
    await backUp(data, target);
    expect(await files(target)).toEqual([
      ...['files/videos/ren_1.mp4', 'presets/index.json', 'service.sqlite'],
    ]);
    expect(await readFile(join(target, 'files/videos/ren_1.mp4'), 'utf8')).toBe('video');
    const copy = new Store(await openDatabase(join(target, 'service.sqlite')));
    expect(await copy.account('someone')).toMatchObject({ id: 'someone' });
    await copy.close();
  });

  it('can leave out the files', async () => {
    await write('files/videos/ren_1.mp4');
    await backUp(data, target, { databaseOnly: true });
    expect(await files(target)).toEqual(['service.sqlite']);
  });

  it('never replaces a backup, or puts one where the next would copy it', async () => {
    await expect(backUp(data, join(data, 'backup'))).rejects.toThrow('outside the data folder');
    await backUp(data, target);
    await expect(backUp(data, target)).rejects.toThrow('already exists');
  });

  it('takes a folder with a slash at the end', async () => {
    await backUp(data, `${target}/`);
    expect(await files(target)).toEqual(['service.sqlite']);
  });

  it('follows links to see where the backup would go', async () => {
    await mkdir(join(data, 'files'));
    const link = join(h.dir, 'link');
    await symlink(join(data, 'files'), link);
    await expect(backUp(data, join(link, 'new', 'backup'))).rejects.toThrow('outside');
    const linkedData = join(h.dir, 'linked-data');
    await symlink(data, linkedData);
    await expect(backUp(linkedData, join(data, 'backup'))).rejects.toThrow('outside');
    await symlink(join(data, 'later'), target);
    await expect(backUp(data, target)).rejects.toThrow('already exists');
  });

  it('leaves nothing that looks like a backup when it fails', async () => {
    await expect(backUp(join(h.dir, 'nowhere'), target)).rejects.toThrow();
    expect(await readdir(h.dir)).not.toContain('backup');
  });
});

describe('restore', () => {
  it('refuses to mix with another database', async () => {
    await backUp(data, target);
    await expect(restore(target, data)).rejects.toThrow('already has a database');
    const leftover = join(h.dir, 'leftover');
    await mkdir(leftover);
    await writeFile(join(leftover, 'service.sqlite-wal'), 'old changes');
    await expect(restore(target, leftover)).rejects.toThrow('Move service.sqlite-wal away');
  });

  it('refuses a backup without a good database', async () => {
    await mkdir(target);
    await writeFile(join(target, 'service.sqlite'), '');
    const empty = join(h.dir, 'empty');
    await expect(restore(target, empty)).rejects.toThrow('no accounts table');
    await writeFile(join(target, 'service.sqlite'), 'not a database, but something else');
    await expect(restore(target, empty)).rejects.toThrow('not a database');
    expect(await readdir(h.dir)).not.toContain('empty');
  });
});
