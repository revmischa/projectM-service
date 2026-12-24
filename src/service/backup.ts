import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATABASE = 'service.sqlite';

/**
 * Copies a data folder, also while the service is using it. The database comes
 * first, so every file it knows is copied after it, unless it was deleted since.
 */
export async function backUp(
  dataDir: string,
  target: string,
  { databaseOnly = false }: { databaseOnly?: boolean } = {},
): Promise<void> {
  if (!relative(resolve(dataDir), resolve(target)).startsWith('..')) {
    throw new Error('The backup has to go outside the data folder');
  }
  if (await exists(target)) throw new Error(`${target} already exists`);
  // So that an interrupted backup doesn't look like a complete one.
  const partial = `${target}.partial`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true });

  const db = new DatabaseSync(join(dataDir, DATABASE), { readOnly: true, timeout: 5000 });
  try {
    // Copying the file would miss recent changes, which are in a second file next to it.
    db.prepare('VACUUM INTO ?').run(join(partial, DATABASE));
  } finally {
    db.close();
  }
  checkDatabase(join(partial, DATABASE));
  if (!databaseOnly) await copyFolder(dataDir, partial);
  await rename(partial, target);
}

/** Puts a backup into a data folder that has no database yet. The service must not be running. */
export async function restore(backup: string, dataDir: string): Promise<void> {
  checkDatabase(join(backup, DATABASE));
  await mkdir(dataDir, { recursive: true });
  // The extra files of an old database would be applied to the new one.
  const old = (await readdir(dataDir)).filter(isDatabase);
  if (old.length > 0) {
    throw new Error(`${dataDir} already has a database. Move ${old.join(', ')} away first`);
  }
  await copyFolder(backup, dataDir);
  const partial = join(dataDir, 'restoring.partial');
  await copyFile(join(backup, DATABASE), partial);
  await rename(partial, join(dataDir, DATABASE));
}

function checkDatabase(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const { integrity_check: result } = db.prepare('PRAGMA integrity_check').get() ?? {};
    const tables = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'accounts'").all();
    if (result !== 'ok') throw new Error(`${path} is damaged: ${result}`);
    if (tables.length === 0) throw new Error(`${path} has no accounts table`);
  } finally {
    db.close();
  }
}

const isDatabase = (name: string) => name.startsWith(DATABASE);

/** Everything but the database, half-done work and half-done uploads. */
async function copyFolder(from: string, to: string): Promise<void> {
  for (const name of await readdir(from)) {
    if (isDatabase(name) || name === 'work') continue;
    await copy(join(from, name), join(to, name));
  }
}

async function copy(from: string, to: string): Promise<void> {
  // The preset pack is a git checkout, and its history is of no use here.
  if (from.endsWith('.partial') || basename(from) === '.git') return;
  try {
    if ((await stat(from)).isDirectory()) {
      await mkdir(to, { recursive: true });
      for (const name of await readdir(from)) await copy(join(from, name), join(to, name));
    } else {
      // Shares the space on file systems that can.
      await copyFile(from, to, constants.COPYFILE_FICLONE);
    }
  } catch (error) {
    // The service deletes files that are past their time.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (await exists(from))) throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}
