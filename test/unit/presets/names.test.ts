import { expect, it } from 'vitest';
import { PresetCatalog } from '../../../src/presets/catalog.ts';
import { shownName } from '../../../src/presets/names.ts';

const id = '83b798ff4cc9';

it.each([
  'Geiss - what the fuck',
  'atom ephexwhore',
  'D_ImFuckedUP_2',
  'nz- ass',
  'EoS_shit_mix',
  'dickhead crumbresum',
  'BULLSHIT 3',
  'taunt, persecute, genocide',
  'when my suicide mind dominates',
  'robot slaves of it',
])('hides %s', (name) => {
  expect(shownName({ id, name })).toBe('Untitled 83b798');
});

it.each([
  ...['Scunthorpe', 'Stained Glass Majesty mix', 'Brownian Bass', 'peacocks', 'schwank'],
  ...[
    'Titanic titanate',
    'push it, pushit',
    'shiitake and shitake',
    'shiter redi jedi',
    'Pissarro',
    'cumin',
    'sparse',
  ],
  ...['circumlocution', 'analysis', 'Hell on earth', 'coarse class', 'drapes', 'Dickens'],
  ...['Slavekov', 'the unfathomable force and terror', 'skill mesh', 'Roadkill Diner'],
])('shows %s', (name) => {
  expect(shownName({ id, name })).toBe(name);
});

it('leaves ids, files and search alone', () => {
  const name = 'Geiss - what the fuck';
  const catalog = new PresetCatalog([{ id, name, category: 'A', path: `A/${name}.milk` }]);
  const shown = { id, name: 'Untitled 83b798', category: 'A', path: `A/${name}.milk` };
  expect(catalog.get(id)).toEqual(shown);
  expect(catalog.filter({ search: 'geiss' })).toEqual([shown]);
  expect(catalog.filter({ search: 'untitled 83b798' })).toEqual([shown]);
});
