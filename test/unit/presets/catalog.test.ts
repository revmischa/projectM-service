import { describe, expect, it } from 'vitest';
import { type Preset, PresetCatalog } from '../../../src/presets/catalog.ts';

const preset = (
  n: number,
  name: string,
  category = 'Fractal',
  subcategory = 'Spirals',
): Preset => ({
  id: n.toString(16).padStart(12, '0'),
  name,
  category,
  subcategory,
  path: `${category}/${subcategory}/${name}.milk`,
});
const presets = [
  preset(1, 'Geiss - Reaction'),
  preset(2, 'Rovastar - Tunnel', 'Hypnotic'),
  preset(3, 'Geiss - Tunnel of Love', 'Hypnotic'),
  preset(4, 'Flexi - Mindblob'),
];
const ids = (list: Preset[]) => list.map(({ id }) => Number.parseInt(id, 16));

describe('PresetCatalog', () => {
  const catalog = new PresetCatalog(presets);

  it('leaves out blocked presets everywhere', () => {
    const blocked = new PresetCatalog(presets, [presets[1]?.id ?? '']);
    expect(blocked.size).toBe(3);
    expect(blocked.get(presets[1]?.id ?? '')).toBeUndefined();
    expect(ids(blocked.filter({ categories: ['Hypnotic'] }))).toEqual([3]);
    expect(blocked.categories()).toEqual([
      { name: 'Fractal', count: 2 },
      { name: 'Hypnotic', count: 1 },
    ]);
  });

  it.each([
    [{}, [1, 2, 3, 4]],
    [{ categories: [] }, [1, 2, 3, 4]],
    [{ categories: ['Hypnotic'] }, [2, 3]],
    [{ search: 'tunnel GEISS' }, [3]],
    [{ search: 'spirals flexi' }, [4]],
    [{ exclude: [presets[0]?.id ?? ''], search: 'geiss' }, [3]],
    [{ categories: ['Nope'] }, []],
  ])('filters by %j', (filter, expected) => {
    expect(ids(catalog.filter(filter))).toEqual(expected);
  });

  it('picks the same presets for the same seed', () => {
    const many = new PresetCatalog(Array.from({ length: 500 }, (_, i) => preset(i, `p${i}`)));
    expect(many.pick(20, 7)).toEqual(many.pick(20, 7));
    expect(many.pick(20, 7)).not.toEqual(many.pick(20, 8));
  });

  it('uses everything before repeating, and never twice in a row', () => {
    for (let seed = 0; seed < 200; seed++) {
      const picked = ids(catalog.pick(12, seed));
      expect(new Set(picked.slice(0, 4)).size).toBe(4);
      expect(picked.some((id, i) => id === picked[i - 1])).toBe(false);
    }
  });

  it('picks nothing when nothing matches, and repeats a lone match', () => {
    expect(catalog.pick(3, 1, { search: 'nothing like this' })).toEqual([]);
    expect(ids(catalog.pick(3, 1, { search: 'mindblob' }))).toEqual([4, 4, 4]);
  });
});
