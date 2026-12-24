import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { type PresetCatalog, type PresetFilter, presetFilterSchema } from '../presets/catalog.ts';

const seed = z.number().int().min(0).max(0xffffffff);
export const newSeed = () => randomInt(0x1_0000_0000);
const presetIds = z.array(z.string()).min(1).max(500);

export const selectionSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('random'),
    filter: presetFilterSchema.default({}),
    /** Pick the same presets again. Chosen for you if left out. */
    seed: seed.optional(),
  }),
  z.strictObject({
    mode: z.literal('list'),
    /** Shown in this order, from the start again if the song is longer. */
    ids: presetIds,
    /** Where a retry looks for replacements. */
    filter: presetFilterSchema.default({}),
  }),
]);
export type PresetSelection = z.infer<typeof selectionSchema>;

/** Turns a selection into the presets to show. Null if there are none to choose from. */
export function resolveSelection(
  catalog: PresetCatalog,
  selection: PresetSelection,
  count: number,
): string[] | null {
  if (selection.mode === 'random') {
    const picked = catalog.pick(count, selection.seed ?? newSeed(), selection.filter);
    return picked.length > 0 ? picked.map(({ id }) => id) : null;
  }
  // Some may have been removed from the catalog since they were chosen.
  const ids = selection.ids.filter((id) => catalog.get(id));
  if (ids.length === 0) return null;
  return Array.from({ length: count }, (_, i) => ids[i % ids.length] as string);
}

/**
 * Replaces presets that came out black or frozen, or that someone didn't like.
 * What stays keeps its place in the song.
 */
export function replacePresets(
  catalog: PresetCatalog,
  presets: string[],
  keep: (id: string) => boolean,
  filter: PresetFilter,
  seed = newSeed(),
): string[] | null {
  const stays = (id: string) => keep(id) && catalog.get(id) !== undefined;
  const missing = presets.filter((id) => !stays(id)).length;
  const exclude = [...(filter.exclude ?? []), ...presets];
  const fresh = catalog.pick(missing, seed, { ...filter, exclude });
  if (fresh.length < missing) return null;
  return presets.map((id) => (stays(id) ? id : (fresh.shift()?.id ?? id)));
}
