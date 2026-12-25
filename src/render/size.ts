import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * What a folder takes on the disk, with everything in it. Stops once there are more files than
 * `maxFiles`, which is also what it says about a folder that it can't look into.
 */
export async function folderSize(
  folder: string,
  maxFiles: number,
): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const count = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      // It may just be gone again. Otherwise something is being hidden from us.
      if (error.code !== 'ENOENT') files = Number.POSITIVE_INFINITY;
      return [];
    });
    files += entries.length;
    if (files > maxFiles) return;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await count(path);
      else
        bytes += await lstat(path).then(
          ({ blocks }) => blocks * 512,
          () => 0,
        );
    }
  };
  await count(folder);
  return { bytes, files };
}
