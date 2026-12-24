import { createHash } from 'node:crypto';
import { z } from 'zod';
import { shownName } from './names.ts';

export const presetSchema = z.object({
  /** Start of the file's SHA-256, so it survives renames and pack updates. */
  id: z.string().regex(/^[0-9a-f]{12}$/),
  name: z.string(),
  category: z.string(),
  subcategory: z.string().optional(),
  /** Relative to the pack's directory. */
  path: z.string(),
});
export type Preset = z.infer<typeof presetSchema>;

export const presetFilterSchema = z.strictObject({
  /** Capital letters and spaces around a name don't matter. */
  categories: z.array(z.string()).max(20).optional(),
  /** Every word has to appear in the name or the subcategory. */
  search: z.string().max(100).optional(),
  exclude: z.array(z.string()).max(1000).optional(),
});
export type PresetFilter = z.infer<typeof presetFilterSchema>;

const plain = (name: string) => name.trim().toLowerCase();

/** The presets on offer: everything in the pack that isn't blocked. */
export class PresetCatalog {
  readonly #presets: Map<string, Preset>;
  /** The same for everyone who has the same presets on offer. */
  readonly version: string;
  /** What a search looks at, prepared once because there are thousands. */
  readonly #text: Map<string, string>;

  constructor(presets: Preset[], blocked: Iterable<string> = []) {
    const skip = new Set(blocked);
    const kept = presets.filter((preset) => !skip.has(preset.id));
    this.#presets = new Map(kept.map((p) => [p.id, { ...p, name: shownName(p) }]));
    const ids = [...this.#presets.keys()].sort().join();
    this.version = createHash('sha256').update(ids).digest('hex').slice(0, 12);
    this.#text = new Map(
      // By the author's name for it as well, if we show another one.
      kept.map((preset) => [
        preset.id,
        `${preset.name} ${shownName(preset)} ${preset.subcategory ?? ''}`.toLowerCase(),
      ]),
    );
  }

  get size(): number {
    return this.#presets.size;
  }

  get(id: string): Preset | undefined {
    return this.#presets.get(id);
  }

  categories(): { name: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const { category } of this.#presets.values()) {
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
    return [...counts].map(([name, count]) => ({ name, count }));
  }

  filter({ categories, search, exclude }: PresetFilter = {}): Preset[] {
    const names = categories?.map(plain).filter(Boolean) ?? [];
    const wanted = names.length > 0 ? new Set(names) : undefined;
    const words = search?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const excluded = new Set(exclude);
    return [...this.#presets.values()].filter((preset) => {
      if (excluded.has(preset.id) || (wanted && !wanted.has(plain(preset.category)))) return false;
      const text = this.#text.get(preset.id) ?? '';
      return words.every((word) => text.includes(word));
    });
  }

  /** One page of what matches, in the order of the pack or shuffled. */
  page(
    filter: PresetFilter,
    { offset, limit, seed }: { offset: number; limit: number; seed?: number | undefined },
  ): { total: number; presets: Preset[] } {
    const found = this.filter(filter);
    const total = found.length;
    const ordered = seed === undefined ? found : this.pick(total, seed, filter);
    return { total, presets: ordered.slice(offset, offset + limit) };
  }

  /**
   * Picks presets at random. The same seed gives the same presets for as long as
   * the catalog doesn't change, so store the ids and not just the seed. Repeats
   * only once everything that matches has been used.
   */
  pick(count: number, seed: number, filter: PresetFilter = {}): Preset[] {
    const pool = this.filter(filter);
    if (pool.length === 0) return [];
    const random = mulberry32(seed);
    const picked: Preset[] = [];
    for (let i = 0; picked.length < count; i = (i + 1) % pool.length) {
      // On a new round the last pick sits at the end. Leave it out of the first draw.
      const justShown = i === 0 && picked.length > 0 && pool.length > 1 ? 1 : 0;
      const j = i + Math.floor(random() * (pool.length - i - justShown));
      const [a, b] = [pool[i], pool[j]] as [Preset, Preset];
      [pool[i], pool[j]] = [b, a];
      picked.push(b);
    }
    return picked;
  }
}

/** Small seeded generator. Fine for shuffling, useless for secrets. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
