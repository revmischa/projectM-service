import { beforeEach, describe, expect, it } from 'vitest';
import { commands, type Files, type Site } from '../../../infra/commands.ts';
import type { Release } from '../../../infra/release.ts';
import { LOOP, serve, smallSite } from './cloudfront.ts';

const WITHDRAWN = '000000000001';

/** A stage in memory. What is live answers through our functions, as at CloudFront. */
class FakeSite implements Site {
  readonly stage = 'dev';
  isProtected = false;
  bucket: Map<string, string> | null = null;
  live: Release | null = null;
  domainProblem = '';
  checkProblem = '';
  /** Stops at this step, as if the program had been interrupted there. */
  stopAt = '';
  steps: string[] = [];
  readonly #built: () => ReadonlyMap<string, string>;

  constructor(built: () => ReadonlyMap<string, string>) {
    this.#built = built;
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
          bucket.set(name, content);
        }
      },
      names: async (folder) =>
        [...this.#built().keys()]
          .filter((name) => name.startsWith(`${folder}/`))
          .map((name) => name.slice(folder.length + 1)),
      list: async () => [...bucket.keys()],
      removeFolder: async (folder) => {
        for (const key of bucket.keys()) if (key.startsWith(`${folder}/`)) bucket.delete(key);
      },
    };
  }

  async deploy(release: Release | null) {
    this.#step(release ? 'deploy' : 'make the bucket');
    this.bucket ??= new Map();
    // Alchemy would delete what the stack no longer has.
    this.live = release;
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
    this.bucket = this.live = null;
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
  site.isProtected = true;
  await expect(run('destroy')).rejects.toThrow("can't be deleted");
  expect(site.live).not.toBeNull();
  site.isProtected = false;
  await run('destroy');
  expect(site.live).toBeNull();
});
