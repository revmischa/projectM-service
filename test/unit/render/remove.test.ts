import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { removeTree } from '../../../src/render/remove.ts';

it('removes folders nobody may open, without following links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remove-'));
  const [work, ours] = [join(dir, 'work'), join(dir, 'ours')];
  await mkdir(ours);
  await chmod(ours, 0o755);
  await writeFile(join(ours, 'file'), 'keep');
  await mkdir(join(work, 'a/b'), { recursive: true });
  await writeFile(join(work, 'a/b/c'), 'x');
  await symlink(ours, join(work, 'link'));
  await chmod(join(work, 'a/b'), 0);

  await removeTree(work);

  await expect(stat(work)).rejects.toThrow('ENOENT');
  expect(await readFile(join(ours, 'file'), 'utf8')).toBe('keep');
  expect((await stat(ours)).mode & 0o777).toBe(0o755);
  await removeTree(work);
  await rm(dir, { recursive: true });
});
