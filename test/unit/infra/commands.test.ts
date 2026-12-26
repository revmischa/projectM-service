import { beforeEach, describe, expect, it } from 'vitest';
import { commands, type Files, type Site } from '../../../infra/commands.ts';
import { createRelease, findLosses, foldersOf, type Release } from '../../../infra/release.ts';
import type { Stage } from '../../../infra/stage.ts';
import { LOOP, serve, smallSite } from './cloudfront.ts';

const WITHDRAWN = '000000000001';

/** A stage in memory. What is live answers through our functions, as at CloudFront. */
class FakeSite implements Site {
  readonly stage: Stage;
  isProtected = false;
  readonly ownsFiles: boolean;
  /** The same one for both stages. */
  readonly store: { bucket: Map<string, string> | null };
  live: Release | null = null;
  isStateLost = false;
  domainProblem = '';
  checkProblem = '';
  /** What a deploy says that there is left to do. */
  left: string[] = [];
  /** Stops at this step, as if the program had been interrupted there. */
  stopAt = '';
  steps: string[] = [];
  readonly #built: () => ReadonlyMap<string, string>;

  constructor(built: () => ReadonlyMap<string, string>, stage: Stage = 'prod', shared?: FakeSite) {
    this.#built = built;
    this.stage = stage;
    this.ownsFiles = stage === 'prod';
    this.store = shared?.store ?? { bucket: null };
  }

  get bucket() {
    return this.store.bucket;
  }

  set bucket(bucket) {
    this.store.bucket = bucket;
  }

  #step(name: string) {
    this.steps.push(name);
    if (this.stopAt && name.startsWith(this.stopAt)) throw new Error(`Stopped at ${name}`);
  }

  async checkDomain() {
    if (this.domainProblem) throw new Error(this.domainProblem);
  }

  async preview() {
    this.#step('preview');
  }

  async files(): Promise<Files | null> {
    const { bucket } = this;
    if (!bucket) return null;
    return {
      read: async (key) => bucket.get(key) ?? null,
      write: async (key, text) => void bucket.set(key, text),
      send: async (folder) => {
        for (const [name, content] of this.#built()) {
          if (!name.startsWith(`${folder}/`)) continue;
          this.#step(`send ${name}`);
          if (!bucket.has(name)) bucket.set(name, content);
        }
      },
      names: async (folder) =>
        [...this.#built().keys()]
          .filter((name) => name.startsWith(`${folder}/`))
          .map((name) => name.slice(folder.length + 1)),
      list: async () => [...bucket.keys()],
      removeFolder: async (folder) => {
        if (!this.ownsFiles) throw new Error('Access denied');
        this.#step(`remove ${folder}`);
        for (const key of bucket.keys()) if (key.startsWith(`${folder}/`)) bucket.delete(key);
      },
    };
  }

  async hasState() {
    return !this.isStateLost;
  }

  async deploy(release: Release | null) {
    this.#step(release ? 'deploy' : 'make the bucket');
    this.bucket ??= new Map();
    // Alchemy would delete what the stack no longer has.
    this.live = release;
    return this.left;
  }

  async inspect(release: Release) {
    const isLive = release.id === this.live?.id;
    const problems = [isLive ? '' : 'another release', this.checkProblem].filter(Boolean);
    return { url: 'https://site.test', problems };
  }

  async report() {
    return 'all quiet';
  }

  async destroy() {
    this.#step('destroy');
    this.live = null;
  }

  async status(path: string): Promise<number> {
    if (!this.live || !this.bucket) return 0;
    return (await serve(this.live, this.bucket)(`https://site.test${path}`)).status;
  }
}

let built = smallSite();
let site = new FakeSite(() => built.files);
let said: string[] = [];
const run = (name: keyof typeof commands, allowFewer = false) =>
  commands[name](site, {
    ...{ build: async () => built.release, log: (text) => void said.push(text), allowFewer },
  });

beforeEach(() => {
  built = smallSite();
  site = new FakeSite(() => built.files);
  said = [];
});

describe('the first deploy', () => {
  it('sends the files before anything shows them, and is enough', async () => {
    await run('deploy');
    const steps = site.steps.map((step) => step.replace(/^send .*/, 'send'));
    expect([...new Set(steps)]).toEqual(['make the bucket', 'send', 'deploy']);
    expect(await site.status('/')).toBe(200);
    expect(await site.status(`/backdrop/${LOOP}.mp4`)).toBe(200);
    await run('check');
  });

  it('can be repeated after a stop at any point, and never deletes the site', async () => {
    for (const step of ['make the bucket', 'send backdrop', 'send samples', 'deploy']) {
      site = new FakeSite(() => built.files);
      site.stopAt = step;
      await expect(run('deploy')).rejects.toThrow('Stopped');
      site.stopAt = '';
      await run('deploy');
      expect([step, await site.status(`/samples/a-1f-1080.mp4`)]).toEqual([step, 200]);
      site.steps = [];
      await run('deploy');
      expect(site.steps).toEqual(['deploy']);
    }
  });

  it('refuses to start without samples or loops, unless told so', async () => {
    for (const what of [{ songs: [] }, { loops: [] }]) {
      built = smallSite(what);
      await expect(run('deploy')).rejects.toThrow('--allow-fewer');
      await expect(run('preview')).rejects.toThrow('--allow-fewer');
      expect(site.bucket).toBeNull();
    }
    built = smallSite({ songs: [] });
    await run('deploy', true);
    expect(await site.status('/')).toBe(200);
    // Nothing gets lost any more.
    await run('deploy');
  });
});

it('sends a file again that the bucket has lost', async () => {
  await run('deploy');
  const lost = [...built.files.keys()].find((key) => key.endsWith('/a.mp3')) ?? '';
  site.bucket?.delete(lost);
  expect(await site.status('/samples/a.mp3')).toBe(404);
  await run('deploy');
  expect(await site.status('/samples/a.mp3')).toBe(200);
});

it('names the loops and samples that would go, and asks first', async () => {
  built = smallSite({ loops: [LOOP, WITHDRAWN], songs: ['a', 'b'] });
  await run('deploy');
  // As many as before, but others.
  built = smallSite({ loops: [LOOP, '000000000002'], songs: ['a', 'c'] });
  for (const name of ['preview', 'deploy'] as const) {
    await expect(run(name)).rejects.toThrow(`loops would go: ${WITHDRAWN}\n`);
    await expect(run(name)).rejects.toThrow('samples would go: b\n');
  }
  expect(await site.status('/samples/b.mp3')).toBe(200);
  said = [];
  await run('deploy', true);
  expect(said.join('\n')).toContain('2 loops, 2 samples');
  expect(said.join('\n')).toContain('samples would go: b');
  expect(await site.status('/samples/b.mp3')).toBe(404);
});

it('keeps the live samples when DATA_DIR has none', async () => {
  built = smallSite({ songs: ['a', 'b', 'c'] });
  await run('deploy');
  built = smallSite({ songs: ['a'] });
  await expect(run('deploy')).rejects.toThrow('samples would go: b, c');
  expect(await site.status('/samples/b.mp3')).toBe(200);
  await run('deploy', true);
  expect(await site.status('/samples/b.mp3')).toBe(404);
  expect([...(site.bucket?.keys() ?? [])].filter((key) => key.includes('/b/'))).toEqual([]);
});

describe('a withdrawn loop', () => {
  const path = `/backdrop/${WITHDRAWN}.mp4`;
  const isStored = () => [...(site.bucket?.keys() ?? [])].some((key) => key.includes(WITHDRAWN));

  beforeEach(async () => {
    built = smallSite({ loops: [LOOP, WITHDRAWN], text: 'first' });
    await run('deploy');
    expect(await site.status(path)).toBe(200);
    built = smallSite({ text: 'second' });
  });

  it('is gone after the deploy, and after every rollback', async () => {
    await run('deploy', true);
    expect([await site.status(path), isStored()]).toEqual([404, false]);
    const { page } = built.release;
    await run('rollback');
    expect(site.live?.page).not.toBe(page);
    expect([await site.status(path), isStored()]).toEqual([404, false]);
    expect(await site.status(`/backdrop/${LOOP}.mp4`)).toBe(200);
    await expect(run('rollback')).rejects.toThrow('no page before');
  });

  it('stays gone when the check fails and the page goes back', async () => {
    site.checkProblem = 'broken';
    await expect(run('deploy', true)).rejects.toThrow('broken');
    expect(await site.status(path)).toBe(404);
    site.checkProblem = '';
    await run('rollback');
    expect(site.live?.page).not.toBe(built.release.page);
    expect([await site.status(path), isStored()]).toEqual([404, false]);
  });

  it('is gone once an interrupted deploy is repeated or taken back', async () => {
    for (const again of ['deploy', 'rollback'] as const) {
      site.stopAt = 'deploy';
      await expect(run('deploy', true)).rejects.toThrow('Stopped');
      site.stopAt = '';
      await run(again);
      expect([await site.status(path), isStored()]).toEqual([404, false]);
    }
  });

  it('does not come back when only the loops have changed', async () => {
    built = smallSite({ text: 'first' });
    site.checkProblem = 'broken';
    await expect(run('deploy', true)).rejects.toThrow('broken');
    site.checkProblem = '';
    await expect(run('rollback')).rejects.toThrow('deploy again');
    expect(await site.status(path)).toBe(404);
  });
});

it('removes what an interrupted deploy had sent in part', async () => {
  await run('deploy');
  built = smallSite({ songs: ['a', 'b'] });
  site.stopAt = 'send samples/b';
  await expect(run('deploy')).rejects.toThrow('Stopped');
  site.bucket?.set('samples/b/000000000000/b.jpg', '');
  built = smallSite();
  site.stopAt = '';
  await run('deploy');
  expect([...(site.bucket?.keys() ?? [])].filter((key) => key.includes('/b/'))).toEqual([]);
});

it('goes back page by page, past releases with the same page', async () => {
  for (const [text, songs] of [
    ['first', ['a']],
    ['second', ['a']],
    ['second', ['a', 'b']],
  ] as const) {
    built = smallSite({ text, songs: [...songs] });
    await run('deploy');
  }
  await run('rollback');
  expect(site.live?.page).toBe(smallSite({ text: 'first' }).release.page);
  expect(await site.status('/samples/b.mp3')).toBe(200);
});

it('changes nothing when the domain leads somewhere else', async () => {
  site.domainProblem = 'somewhere else';
  for (const name of ['preview', 'deploy', 'rollback'] as const) {
    await expect(run(name)).rejects.toThrow('somewhere else');
  }
  expect(site.steps).toEqual([]);
});

it('does not make a second site when the state is lost', async () => {
  site.isStateLost = true;
  await run('deploy');
  const { live, steps } = site;
  await expect(run('deploy')).rejects.toThrow('state is not here');
  expect([site.live, site.steps]).toEqual([live, steps]);
});

it('needs a deploy before anything else, and shows what a preview finds', async () => {
  for (const name of ['check', 'rollback'] as const) {
    await expect(run(name)).rejects.toThrow('not been deployed');
  }
  await run('preview');
  expect([site.steps, site.bucket]).toEqual([['preview'], null]);
  site.bucket = new Map();
  await expect(run('check')).rejects.toThrow('no release yet');
  await expect(run('rollback')).rejects.toThrow('No release has passed');
});

it('reports, and only deletes what is not protected', async () => {
  await run('status');
  expect(said).toEqual(['all quiet']);
  await run('deploy');
  await expect(run('destroy')).rejects.toThrow("can't be deleted");
  site.isProtected = true;
  await expect(run('destroy')).rejects.toThrow("can't be deleted");
  expect(site.live).not.toBeNull();
});

describe('two stages with one bucket', () => {
  let prod: FakeSite;
  let dev: FakeSite;
  const runOn = (target: FakeSite, name: keyof typeof commands, allowFewer = true) => {
    site = target;
    return run(name, allowFewer);
  };
  const stored = (song: string) =>
    [...(prod.bucket?.keys() ?? [])].some((key) => key.startsWith(`samples/${song}/`));
  const isWhole = ({ live, bucket }: FakeSite) =>
    live !== null &&
    foldersOf(live).every((folder) =>
      [...(bucket?.keys() ?? [])].some((key) => key.startsWith(`${folder}/`)),
    );

  beforeEach(async () => {
    prod = new FakeSite(() => built.files, 'prod');
    dev = new FakeSite(() => built.files, 'dev', prod);
    built = smallSite({ songs: ['a', 'b'] });
    await runOn(prod, 'deploy');
  });

  it('need prod first, which has the bucket', async () => {
    prod.bucket = null;
    await expect(runOn(dev, 'deploy')).rejects.toThrow('Deploy prod first');
    expect([dev.steps, prod.bucket]).toEqual([[], null]);
  });

  it('say what a deploy has left to do', async () => {
    dev.left = ['Deploy again tomorrow'];
    await runOn(dev, 'deploy');
    expect(said).toContain('Deploy again tomorrow');
  });

  it('send what both show only once', async () => {
    await runOn(dev, 'deploy');
    expect(dev.steps).toEqual(['deploy']);
    expect([await dev.status('/samples/b.mp3'), await prod.status('/samples/b.mp3')]).toEqual([
      200, 200,
    ]);
  });

  it('dev never deletes a file, whatever it does', async () => {
    const before = [...(prod.bucket ?? [])].filter(([key]) => !key.startsWith('stages/'));
    for (const songs of [['c'], ['a'], []]) {
      built = smallSite({ songs, text: songs.join() });
      await runOn(dev, 'deploy');
    }
    await runOn(dev, 'rollback');
    await runOn(dev, 'destroy');
    for (const [key, content] of before) expect(prod.bucket?.get(key)).toBe(content);
    expect(isWhole(prod)).toBe(true);
    expect(dev.live).toBeNull();
    await runOn(prod, 'check');
  });

  it('prod keeps what dev shows, and removes it once dev has stopped', async () => {
    built = smallSite({ songs: ['a', 'b', 'c'] });
    await runOn(dev, 'deploy');
    built = smallSite({ songs: ['a'] });
    await runOn(prod, 'deploy');
    expect([stored('b'), stored('c'), isWhole(dev)]).toEqual([true, true, true]);
    expect(await prod.status('/samples/b.mp3')).toBe(404);
    expect(said.join('\n')).toMatch(/Keeping samples\/b\/\w+, which the other stage shows/);
    await runOn(dev, 'deploy');
    expect(stored('b')).toBe(true);
    await runOn(prod, 'deploy');
    expect([stored('a'), stored('b'), stored('c')]).toEqual([true, false, false]);
    expect([isWhole(prod), isWhole(dev)]).toEqual([true, true]);
  });

  it('prod changes nothing with code that is too old for what dev shows', async () => {
    await runOn(dev, 'deploy');
    const id = dev.live?.id;
    const before = JSON.stringify({ ...dev.live, somethingNew: true });
    prod.bucket?.set(`stages/dev/releases/${id}.json`, before);
    built = smallSite({ songs: ['a'] });
    const files = [...(prod.bucket ?? [])];
    prod.steps = [];
    await expect(runOn(prod, 'deploy')).rejects.toThrow(`too old for release ${id} of dev`);
    expect([prod.steps, [...(prod.bucket ?? [])]]).toEqual([[], files]);
  });

  it('prod removes what only a deleted dev had shown', async () => {
    built = smallSite({ songs: ['a', 'c'] });
    await runOn(dev, 'deploy');
    dev.stopAt = 'destroy';
    await expect(runOn(dev, 'destroy')).rejects.toThrow('Stopped');
    dev.stopAt = '';
    await runOn(dev, 'destroy');
    built = smallSite({ songs: ['a', 'b'] });
    await runOn(prod, 'deploy');
    expect([stored('a'), stored('b'), stored('c')]).toEqual([true, true, false]);
    built = smallSite({ songs: ['a', 'c'] });
    await runOn(dev, 'deploy');
    expect(isWhole(dev)).toBe(true);
  });

  it('prod keeps what dev is just sending, and what it had sent before a stop', async () => {
    built = smallSite({ songs: ['a', 'c', 'd'] });
    dev.stopAt = 'send samples/d';
    await expect(runOn(dev, 'deploy')).rejects.toThrow('Stopped');
    built = smallSite({ songs: ['a', 'b'] });
    await runOn(prod, 'deploy');
    expect([stored('b'), stored('c')]).toEqual([true, true]);
    dev.stopAt = '';
    built = smallSite({ songs: ['a'] });
    await runOn(dev, 'deploy');
    await runOn(prod, 'deploy');
    expect([stored('b'), stored('c')]).toEqual([false, false]);
  });

  it('prod keeps what dev still shows when a deploy of dev stops', async () => {
    built = smallSite({ songs: ['a', 'c'] });
    await runOn(dev, 'deploy');
    for (const step of ['send samples/d', 'deploy']) {
      built = smallSite({ songs: ['a', 'd'] });
      dev.stopAt = step;
      await expect(runOn(dev, 'deploy')).rejects.toThrow('Stopped');
      built = smallSite({ songs: ['a'] });
      await runOn(prod, 'deploy');
      expect([step, stored('b'), stored('c'), isWhole(dev)]).toEqual([step, false, true, true]);
    }
    dev.stopAt = '';
    built = smallSite({ songs: ['a', 'd'] });
    await runOn(dev, 'deploy');
    built = smallSite({ songs: ['a'] });
    await runOn(prod, 'deploy');
    expect([stored('c'), stored('d'), isWhole(dev)]).toEqual([false, true, true]);
  });

  it('prod keeps what dev shows after several deploys that went wrong', async () => {
    built = smallSite({ songs: ['a'] });
    await runOn(dev, 'deploy');
    built = smallSite({ songs: ['a', 'c'] });
    dev.checkProblem = 'broken';
    await expect(runOn(dev, 'deploy')).rejects.toThrow('broken');
    for (const step of ['send samples/d', 'deploy']) {
      built = smallSite({ songs: ['a', 'd'] });
      dev.stopAt = step;
      await expect(runOn(dev, 'deploy')).rejects.toThrow('Stopped');
      built = smallSite({ songs: ['a'] });
      await runOn(prod, 'deploy');
      expect([step, stored('c'), await dev.status('/samples/c.mp3')]).toEqual([step, true, 200]);
    }
    dev.stopAt = dev.checkProblem = '';
    await runOn(dev, 'deploy');
    await runOn(prod, 'deploy');
    expect([stored('a'), stored('c'), stored('d')]).toEqual([true, false, false]);
  });

  it('removes nothing when it is not clear what the other stage shows', async () => {
    built = smallSite({ songs: ['a', 'c'] });
    await runOn(dev, 'deploy');
    for (const [note, text] of [
      ['stages/dev/history.json', 'half'],
      ['stages/dev/history.json', '["000000000000"]'],
      ['stages/dev/tried.json', '{}'],
      ['stages/dev/tried.json', '["000000000000"]'],
    ] as const) {
      const good = prod.bucket?.get(note) ?? '';
      prod.bucket?.set(note, text);
      prod.steps = [];
      built = smallSite({ songs: ['a'] });
      await expect(runOn(prod, 'deploy')).rejects.toThrow();
      expect(prod.steps.filter((step) => step.startsWith('remove'))).toEqual([]);
      prod.bucket?.set(note, good);
    }
    await runOn(prod, 'deploy');
    expect([stored('b'), stored('c'), isWhole(dev)]).toEqual([false, true, true]);
  });

  it('go back each by themselves', async () => {
    built = smallSite({ songs: ['a', 'b'], text: 'second' });
    await runOn(prod, 'deploy');
    built = smallSite({ songs: ['a'], text: 'on dev' });
    await runOn(dev, 'deploy');
    await expect(runOn(dev, 'rollback')).rejects.toThrow('no page before');
    await runOn(prod, 'rollback');
    expect(prod.live?.page).toBe(smallSite({ songs: ['a', 'b'] }).release.page);
    expect(dev.live?.page).toBe(built.release.page);
    expect([isWhole(prod), isWhole(dev)]).toEqual([true, true]);
  });
});

it('notices when some of the visuals are missing', () => {
  const { release } = smallSite();
  const { id: _, ...parts } = release;
  const withVisuals = (presetCount: number) =>
    createRelease({ ...parts, hasAllPresets: true, presetCount });
  expect(findLosses(withVisuals(8), withVisuals(9))).toEqual(['1 of 9 visuals would go']);
  expect(findLosses(release, withVisuals(9))).toEqual(['9 of 9 visuals would go']);
  expect(findLosses(withVisuals(9), withVisuals(9))).toEqual([]);
  expect(findLosses(withVisuals(9), release)).toEqual([]);
});
