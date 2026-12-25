import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { backUp, NOT_IN_BACKUPS, restore, TABLES } from '../../../src/service/backup.ts';
import { connect, openDatabase } from '../../../src/service/database.ts';
import { MIGRATIONS } from '../../../src/service/migrations.ts';
import { Store } from '../../../src/service/store.ts';

const COUNT = 1200;
let dir: string;
let data: string;
let target: string;
/** A data folder with accounts in its database, made once since that takes a while. */
let original: string;
beforeAll(async () => {
  original = await mkdtemp(join(tmpdir(), 'backup-original-'));
  const database = await openDatabase({ dataDir: original });
  await database.query(
    `INSERT INTO accounts (id, key_hash, ip, area, created_at)
     SELECT 'acc_' || n, 'hash' || n, '', '', n FROM generate_series(1, ${COUNT}) AS n`,
  );
  const store = new Store(database);
  await store.addCredits('acc_7', 3, 'gift', 5);
  await store.addIdentity('google', 'some"one', 'acc_7', 6);
  const publicKey = new Uint8Array([0, 255, 7]);
  const passkey = { id: 'key', accountId: 'acc_7', publicKey, counter: 1, transports: ['usb'] };
  await store.addPasskey(passkey, 7);
  await store.close();
  return () => rm(original, { recursive: true, force: true });
}, 60_000);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backup-'));
  data = join(dir, 'data');
  target = join(dir, 'backup');
  await mkdir(data);
  await symlink(join(original, 'database'), join(data, 'database'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function write(path: string, content = 'x') {
  await mkdir(join(data, path, '..'), { recursive: true });
  await writeFile(join(data, path), content);
}
const files = async (folder: string) =>
  (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1))
    .sort();

describe('a backup', { timeout: 60_000 }, () => {
  it('has all tables, each after the ones it refers to', () => {
    const made = MIGRATIONS.flatMap(
      (sql) => /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql)?.[1] ?? [],
    );
    expect([...Object.keys(TABLES), ...NOT_IN_BACKUPS].sort()).toEqual(made.sort());
    const known = new Set<string>();
    for (const table of Object.keys(TABLES)) {
      known.add(table);
      const sql = MIGRATIONS.find((each) =>
        each.startsWith(`CREATE TABLE IF NOT EXISTS ${table} `),
      );
      for (const [, other] of sql?.matchAll(/REFERENCES (\w+)/g) ?? []) {
        expect(known).toContain(other);
      }
    }
  });

  it('brings back every row and file, but no work in progress', async () => {
    await write('files/videos/ren_1.mp4', 'video');
    await write('files/uploads/upl_1.123.partial');
    await write('work/someone/video.mp4');
    await write('presets/pack/.git/config');
    await write('presets/index.json');
    await backUp({ dataDir: data }, target);
    expect(await files(target)).toEqual([
      ...['database.jsonl', 'files/videos/ren_1.mp4', 'presets/index.json'],
    ]);

    const dataDir = join(dir, 'restored');
    await restore(target, { dataDir });
    expect(await readFile(join(dataDir, 'files/videos/ren_1.mp4'), 'utf8')).toBe('video');
    const store = new Store(await openDatabase({ dataDir }));
    expect(await store.accountsSince('', 0)).toBe(COUNT);
    expect(await store.account('acc_7')).toEqual({ id: 'acc_7', credits: 3, creditsOwed: 0 });
    expect(await store.identityOwner('google', 'some"one')).toBe('acc_7');
    expect((await store.passkey('key'))?.publicKey).toEqual(new Uint8Array([0, 255, 7]));
    await store.close();
    await expect(restore(target, { dataDir })).rejects.toThrow('already has a database');
  });

  it('can leave out the files', async () => {
    await write('files/videos/ren_1.mp4');
    await backUp({ dataDir: data }, `${target}/`, { databaseOnly: true });
    expect(await files(target)).toEqual(['database.jsonl']);
    await expect(backUp({ dataDir: data }, target)).rejects.toThrow('already exists');
  });

  it('never goes where the next would copy it, also through links', async () => {
    const backUpTo = (path: string) => backUp({ dataDir: data }, path);
    await expect(backUpTo(join(data, 'backup'))).rejects.toThrow('outside the data folder');
    await mkdir(join(data, 'files'));
    const link = join(dir, 'link');
    await symlink(join(data, 'files'), link);
    await expect(backUpTo(join(link, 'new', 'backup'))).rejects.toThrow('outside');
    const linkedData = join(dir, 'linked-data');
    await symlink(data, linkedData);
    await expect(backUp({ dataDir: linkedData }, join(data, 'backup'))).rejects.toThrow('outside');
    await symlink(join(data, 'later'), target);
    await expect(backUpTo(target)).rejects.toThrow('already exists');
  });

  it('leaves nothing that looks like a backup when it fails', async () => {
    const nowhere = { dataDir: join(dir, 'nowhere') };
    await expect(backUp(nowhere, target)).rejects.toThrow('has no database');
    const service = await openDatabase({ dataDir: data });
    await expect(backUp({ dataDir: data }, target)).rejects.toThrow('Another process is using');
    await service.close();
    expect(await readdir(dir)).not.toContain('backup');
  });

  it('is only restored if it is complete', async () => {
    const dataDir = join(dir, 'empty');
    const restoring = (lines: unknown[]) =>
      mkdir(target, { recursive: true })
        .then(() =>
          writeFile(
            join(target, 'database.jsonl'),
            lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
          ),
        )
        .then(() => restore(target, { dataDir }));
    await expect(restore(target, { dataDir })).rejects.toThrow('There is no');
    const sent = ['sent', { day: 1, bytes: 2 }];
    await expect(restoring([])).rejects.toThrow('not complete');
    await expect(restoring([{ version: 1 }, sent])).rejects.toThrow('not complete');
    await expect(restoring([{ version: 1 }, sent, { rows: 2 }])).rejects.toThrow('not complete');
    await expect(restoring([{ version: 1 }, ['x', {}], { rows: 1 }])).rejects.toThrow('damaged');
    await expect(restoring([{ version: 999 }, { rows: 0 }])).rejects.toThrow('newer code');
    expect(await readdir(dir)).not.toContain('empty');

    // This one only fails once it is under way.
    await expect(restoring([{ version: 1 }, sent, { rows: 1 }])).rejects.toThrow('sent');
    await expect(openDatabase({ dataDir })).rejects.toThrow('only restored in part');
    // The lock is free again.
    await (await connect({ dataDir, waitMs: 0 })).close();
  });
});
