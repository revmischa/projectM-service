import { createHash } from 'node:crypto';
import { glob, readFile } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { z } from 'zod';
import { type Preset, PresetCatalog, presetSchema } from './catalog.ts';

/** Made for blending between presets, dull on their own. */
const SKIPPED_CATEGORIES = new Set(['! Transition']);

/**
 * In bytes. An encrypted home folder can't store longer names, and git then leaves the files out. The service and
 * its worker have to know the same presets, so nobody gets them.
 */
const MAX_NAME = 143;

/** Lists a pack laid out as Category/Subcategory/Name.milk, leaving out exact duplicates. */
export async function indexPack(dir: string): Promise<Preset[]> {
  const paths = await Array.fromAsync(glob('**/*.milk', { cwd: dir }));
  const presets = new Map<string, Preset>();
  for (const path of paths.sort()) {
    const [category = '', ...rest] = path.split(sep);
    if (rest.length === 0 || SKIPPED_CATEGORIES.has(category)) continue;
    if (Buffer.byteLength(basename(path)) > MAX_NAME) continue;
    const id = presetId(await readFile(join(dir, path)));
    if (presets.has(id)) continue;
    presets.set(id, {
      id,
      name: basename(path, '.milk'),
      category,
      ...(rest.length > 1 ? { subcategory: rest.slice(0, -1).join('/') } : {}),
      path,
    });
  }
  return [...presets.values()];
}

export function presetId(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

const blocklistSchema = z.record(presetSchema.shape.id, z.string());

/** Loads the index and leaves out every preset in the given lists of id to reason. */
export async function loadCatalog(indexFile: string, blocklists: string[]): Promise<PresetCatalog> {
  const read = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
  const blocked = await Promise.all(
    blocklists.map(async (file) => Object.keys(blocklistSchema.parse(await read(file)))),
  );
  return new PresetCatalog(z.array(presetSchema).parse(await read(indexFile)), blocked.flat());
}
