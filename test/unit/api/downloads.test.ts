import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUCKET_FILES, bucketFileRoutes } from '../../../src/api/bucket-files.ts';
import { type DownloadEnv, type DownloadLimits, Downloads } from '../../../src/api/downloads.ts';
import { fileRoutes, pageRoutes } from '../../../src/api/files.ts';
import { loadConfig } from '../../../src/config.ts';
import { ServiceError } from '../../../src/service/errors.ts';
import { joinNetworks, networksOf } from '../../../src/service/network.ts';
import { Store } from '../../../src/service/store.ts';
import { SignedLinks } from '../../../src/storage/links.ts';
import { LocalStorage } from '../../../src/storage/local.ts';
import { type DownloadOptions, videoKey } from '../../../src/storage/storage.ts';
import { testDatabase } from '../service/database.ts';
import { DAY } from '../service/harness.ts';

const GB = 1e9;
const MB = 1e6;
const LOOP = '/backdrop/c4023e169814.mp4';
const links = new SignedLinks({ baseUrl: 'http://x', secret: 's', path: BUCKET_FILES });
let dir: string;
let storage: LocalStorage;
let clock: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'downloads-test-'));
  storage = new LocalStorage({ dir, baseUrl: 'http://x', secret: 's', keepFreeBytes: 0 });
  clock = DAY * 20_000;
});
afterEach(() => rm(dir, { recursive: true }));

/** Videos are called `<account>-<number>`. */
function start(limits: Partial<DownloadLimits>) {
  const app = new Hono<DownloadEnv>();
  app.onError((error, c) =>
    error instanceof ServiceError ? c.json(error.message, error.status) : c.text('', 500),
  );
  const downloads = new Downloads(limits, () => clock);
  app.use(downloads.middleware((c) => c.req.header('from') ?? 'someone'));
  const ownerOf = async (key: string) => /^videos\/(\w+)-/.exec(key)?.[1];
  app.route('/', fileRoutes(storage, { isKnown: async () => true, ownerOf, now: () => clock }));
  app.get('/v1/something', (c) => c.json('x'.repeat(5000)));
  app.route('/', pageRoutes());

  /** How much of it arrives, or why nothing does. */
  return async (path: string, from = 'someone', init: RequestInit = {}) => {
    const response = await app.request(path, { ...init, headers: { from, ...init.headers } });
    if (!response.ok) return response.text();
    let bytes = 0;
    try {
      for await (const chunk of response.body ?? []) bytes += chunk.byteLength;
    } catch {
      // Cut off at the limit.
    }
    return bytes;
  };
}

async function video(name: string, bytes: number) {
  const key = videoKey(name);
  await storage.receive(key, new Blob([new Uint8Array(bytes)]).stream(), bytes);
  return storage.downloadUrl(key, { filename: 'a.mp4', expiresAt: clock + 2 * DAY });
}

async function until(limit: string, get: () => Promise<number | string>) {
  let bytes = 0;
  for (let i = 0; i < 10_000; i++) {
    const got = await get();
    if (typeof got === 'string') {
      expect(got).toContain(limit);
      return bytes;
    }
    bytes += got;
  }
  throw new Error('Never refused');
}

describe('download limits', () => {
  it('count the files of the website and the answers of the API', async () => {
    const get = start({ total: 10 * MB });
    const bytes = await until('all we can today', () => get('/app.js'));
    expect(bytes).toBeGreaterThan(9 * MB);
    expect(bytes).toBeLessThan(10.1 * MB);
    expect(await get('/v1/something')).toContain('all we can today');
    clock += DAY;
    expect(await until('all we can today', () => get('/v1/something'))).toBeGreaterThan(8 * MB);
  });

  it('count the headers of answers without a body', async () => {
    const get = start({ total: 0.1 * MB });
    for (let i = 0; i < 100; i++) expect(await get(LOOP, '', { method: 'HEAD' })).toBe(0);
    expect(await get('/v1/something')).toContain('all we can today');
  });

  it('are shared by downloads at the same moment', async () => {
    const get = start({ total: 10 * MB });
    const got = await Promise.all(Array.from({ length: 40 }, () => get(LOOP)));
    const bytes = got.reduce<number>((sum, one) => sum + (typeof one === 'number' ? one : 0), 0);
    // What has begun may send one more piece of 64 KB.
    expect(bytes).toBeLessThan(10 * MB + 40 * 65_536);
  });

  it('give one network its share, and the others theirs', async () => {
    const get = start({ total: 100 * MB, perNetwork: 5 * MB });
    const bytes = await until('from this address', () => get(LOOP, 'first'));
    expect(bytes).toBeLessThan(5.1 * MB);
    expect(await get(LOOP, 'second')).toBeGreaterThan(MB / 10);
  });

  it('give the network around some homes three times the share of one', async () => {
    const get = start({ total: 1000 * MB, perNetwork: 5 * MB });
    const from = (address: string) =>
      until('from this address', () => get(LOOP, joinNetworks(networksOf(address))));
    for (const home of ['100', '200', '300']) {
      expect(await from(`2001:db8:1:${home}::1`)).toBeGreaterThan(4 * MB);
    }
    expect(await from('2001:db8:1:400::1')).toBeLessThan(0.5 * MB);
    expect(await from('2001:db8:2:100::1')).toBeGreaterThan(4 * MB);
    expect(await from('192.0.2.1')).toBeGreaterThan(4 * MB);
  });

  it('give one account its share, wherever its videos go', async () => {
    const get = start({ total: 100 * MB, perAccount: 5 * MB });
    const urls = await Promise.all([1, 2, 3].map((n) => video(`ann-${n}`, MB)));
    let n = 0;
    const bytes = await until('Your videos', () => get(urls[n % 3] ?? '', `network ${n++}`));
    // Two of each, and the share.
    expect(bytes).toBeGreaterThanOrEqual(11 * MB);
    expect(bytes).toBeLessThan(11.1 * MB);
    expect(await get(await video('bob-1', MB))).toBe(MB);
  });

  it('always leave room to watch a new video and to save it', async () => {
    const get = start({ total: 100 * MB, perAccount: 2 * MB, perNetwork: 2 * MB });
    const [first, second] = [await video('ann-1', 3 * MB), await video('ann-2', 3 * MB)];
    await until('today', () => get(first));
    expect([await get(second), await get(second)]).toEqual([3 * MB, 3 * MB]);
    expect(await get(second)).toContain('today');
    // The next day they have the share again, but not two more.
    clock += DAY;
    expect(await until('today', () => get(second))).toBeLessThan(2.1 * MB);
  });

  it('do not let one account or address use up the day with new videos', async () => {
    const get = start({ total: 100 * MB, perAccount: MB, perNetwork: MB });
    const next = (account: string) => {
      let made = 0;
      return async (from: string) => get(await video(`${account}-${made++}`, 9 * MB), from);
    };
    const ofAnn = next('ann');
    // The last one is cut off.
    const got = await until('new videos', () => ofAnn('home'));
    expect(got / MB).toBeCloseTo(40, 0);
    // Neither from elsewhere, nor with another account from there.
    expect(await ofAnn('elsewhere')).toContain('new videos');
    expect(await next('bob')('home')).toContain('new videos');
    expect(await next('eve')('elsewhere')).toBe(9 * MB);
  });

  it('only send a new video from CloudFront if all of it fits into the share', () => {
    const downloads = new Downloads({ total: 50 * GB }, () => clock);
    const open = (account: string, from: string, n = 0, size = 9 * GB) =>
      downloads.addWhole(from, { key: videoKey(`${account}-${n}`), size, account });
    open('ann', 'home', 1);
    open('ann', 'home', 2);
    expect(() => open('ann', 'home', 3)).toThrow('new videos');
    expect(() => open('ann', 'elsewhere', 3)).toThrow('new videos');
    expect(() => open('bob', 'home')).toThrow('new videos');
    open('bob', 'elsewhere');
    // One that is larger than the share goes if it is the first.
    clock += DAY;
    open('ann', 'home', 4, 30 * GB);
    expect(() => open('ann', 'home', 5, 1)).toThrow('new videos');
  });

  it('keep the page going when no more videos can be sent', async () => {
    const get = start({ total: 20 * MB, perNetwork: 10 * MB });
    const url = await video('ann-1', 3 * MB);
    await until('from this address', () => get(url));
    expect(await get('/')).toBeGreaterThan(5000);
    for (const from of ['second', 'third']) {
      await until('today', async () => get(await video(`${from}-1`, 3 * MB), from));
    }
    expect(await get(url, 'fourth')).toContain('all we can today');
    expect(await get('/', 'fourth')).toBeGreaterThan(5000);
  });

  it('fit a visitor who comes back all day, with the shares that a total gives', async () => {
    const { downloadLimits } = loadConfig({ MAX_DOWNLOAD_GB_PER_DAY: '20' });
    const downloads = new Downloads(downloadLimits, () => clock);
    const send = (bytes: number, file?: { key: string; size: number; account: string }) => {
      downloads.check('home', file);
      downloads.add(bytes, 'home', file);
    };
    const root = join(import.meta.dirname, '../../../public');
    const names = await readdir(root, { recursive: true });
    const sizes = await Promise.all(names.map(async (name) => (await stat(join(root, name))).size));
    const page = sizes.reduce((sum, size) => sum + size, 0) + 60 * 30_000;
    // Three free videos of four minutes at the highest bit rate, four times each.
    const size = (240 * 8_192_000) / 8;
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 5; i++) send(page);
      for (const key of ['a', 'b', 'c']) send(size, { key, size, account: 'ann' });
    }
    // And a bought one, larger than the longest in 4K60, to watch and to save.
    const long = { key: 'd', size: 9 * GB, account: 'ann' };
    downloads.check('home', long);
    downloads.add(4 * GB, 'home', long);
    send(5 * GB, long);
    send(page);
  });

  it('go on after a restart, and are shared by two copies', { timeout: 30_000 }, async () => {
    const store = new Store(await testDatabase());
    const [before, after] = [0, 1].map(() => {
      const downloads = new Downloads({ total: 10 * MB }, () => clock);
      const save = () => downloads.save((day, bytes) => store.addSent(day, bytes));
      return { downloads, save };
    });
    if (!before || !after) throw new Error('No copies');
    before.downloads.add(4 * MB, 'first');
    await before.save();
    await after.save();
    after.downloads.add(5 * MB, 'second');
    before.downloads.add(1 * MB, 'first');
    await before.save();
    await after.save();
    expect(() => after.downloads.check('third')).toThrow('all we can today');
    // This one hears of it the next time.
    before.downloads.check('third');
    await before.save();
    expect(() => before.downloads.check('third')).toThrow('all we can today');
    clock += DAY;
    await after.save();
    after.downloads.check('third');
    await store.close();
  });

  it('keep what could not be saved for the next time', async () => {
    const downloads = new Downloads({}, () => clock);
    downloads.add(MB, 'someone');
    const full = downloads.save(async () => {
      throw new Error('disk full');
    });
    await expect(full).rejects.toThrow('disk full');
    // Another copy sent 3 MB, and we send 1 MB while saving. The second save waits for the first.
    const saved: number[] = [];
    const addSent = async (_: number, bytes: number) => {
      saved.push(bytes);
      if (saved.length === 1) downloads.add(MB, 'someone');
      return saved.length === 1 ? 4 * MB : 5 * MB;
    };
    await Promise.all([downloads.save(addSent), downloads.save(addSent)]);
    expect(saved).toEqual([MB, MB]);
  });

  it('are counted together by all copies, however they are spread', async () => {
    const database = await testDatabase();
    const store = new Store(database);
    const size = 10 * MB;
    /** Opens each link in a copy of the service that has just started. */
    const open = async (asked: { from: string; video: string }[]) => {
      const statuses: number[] = [];
      for (const { from, video } of asked) {
        const app = new Hono<DownloadEnv>();
        app.onError((error, c) =>
          c.text(error.message, error instanceof ServiceError ? error.status : 500),
        );
        const downloads = new Downloads({ total: 200 * MB }, () => clock, store);
        app.use(downloads.middleware(() => from));
        const ownerOf = async (key: string) => /^videos\/(\w+)-/.exec(key)?.[1];
        const downloadUrl = () => 'https://videos.example/';
        const options = { links, size: async () => size, ownerOf, now: () => clock, downloadUrl };
        app.route('/', bucketFileRoutes(options));
        const link = { method: 'GET', key: videoKey(video), extra: 'a.mp4' } as const;
        statuses.push((await app.request(links.sign({ ...link, expiresAt: clock + DAY }))).status);
      }
      return statuses;
    };
    const today = () => Math.floor(clock / DAY);
    const sent = async () => (await store.addSent(today(), 0)) / MB;
    const times = <T>(n: number, one: (i: number) => T) =>
      Array.from({ length: n }, (_, i) => one(i));

    // The parts that a player asks for.
    expect(await open(times(20, () => ({ from: 'a', video: 'ann-1' })))).toEqual(
      times(20, () => 302),
    );
    expect(await sent()).toBe(10);
    // Everyone else wants it too.
    const others = await open(times(12, (i) => ({ from: `b${i}`, video: 'ann-1' })));
    expect(others).toEqual([...times(9, () => 302), ...times(3, () => 429)]);
    expect(await sent()).toBe(100);
    // Then the 90% that are for files.
    const more = await open(times(10, (i) => ({ from: `c${i}`, video: `bob${i}-1` })));
    expect(more).toEqual([...times(8, () => 302), ...times(2, () => 503)]);
    expect(await sent()).toBe(180);

    clock += DAY;
    await store.forgetDownloads(clock);
    const { rows } = await database.query('SELECT name FROM download_counts');
    // Whether the first copies are used up counts on any day.
    expect(rows.every(({ name }) => String(name).startsWith('first videos/'))).toBe(true);
    expect(await open([{ from: 'c9', video: 'bob9-1' }])).toEqual([302]);
    await store.close();
  });

  it('count a video from CloudFront as a whole, once for all the parts that a player asks for', async () => {
    await video('ann-1', 10 * MB);
    const key = videoKey('ann-1');
    const link = links.sign({ method: 'GET', key, expiresAt: clock + DAY, extra: 'a.mp4' });
    const app = new Hono<DownloadEnv>();
    app.onError((error, c) => c.text(error.message, 429));
    const downloads = new Downloads({ total: 100 * MB }, () => clock);
    app.use(downloads.middleware((c) => c.req.header('from') ?? 'someone'));
    const options = { links, size: (of: string) => storage.size(of), now: () => clock };
    const downloadUrl = (_key: string, { expiresAt, isSaved }: DownloadOptions) =>
      `https://videos.example/?for=${(expiresAt - clock) / 60_000}${isSaved ? '&save' : ''}`;
    let saves = 0;
    const saveCounted = async () => {
      saves++;
    };
    const ownerOf = async () => 'ann';
    app.route('/', bucketFileRoutes({ ...options, downloadUrl, ownerOf, saveCounted }));
    const open = async (url = link, init: RequestInit = {}) => {
      const response = await app.request(url, init);
      return response.headers.get('location') ?? `${response.status} ${await response.text()}`;
    };
    const minutes = (left: number) => `https://videos.example/?for=${left}`;
    let sent = 0;
    const counted = async () => {
      const before = sent;
      await downloads.save(async (_day, bytes) => {
        sent += bytes;
        return sent;
      });
      return Math.round((sent - before) / MB);
    };

    expect(await open()).toBe(minutes(15));
    clock += 14 * 60_000;
    expect(await open()).toBe(minutes(1));
    expect(await open(`${link}&save`)).toBe(`${minutes(1)}&save`);
    expect(await counted()).toBe(10);
    clock += 1000;
    expect(await open()).toBe(minutes(15));
    expect(await open(link, { headers: { from: 'another' } })).toBe(minutes(15));
    expect(await counted()).toBe(20);

    expect(saves).toBe(5);
    // Its size is free, and is all that one gets.
    const head = await app.request(link, { method: 'HEAD' });
    expect([head.status, head.headers.get('location')]).toEqual([200, null]);
    expect(head.headers.get('content-length')).toBe(String(10 * MB));
    expect(await counted()).toBe(0);
    expect(await open(link.replace('ann-1', 'ann-2'))).toContain('not valid');
    expect(await open(link.replace('extra=a', 'extra=b'))).toContain('not valid');
    // 90% of the total is for files, and a video has to fit into what is left of that.
    for (let i = 0; i < 5; i++) await open(link, { headers: { from: `visitor ${i}` } });
    expect(await open(link, { headers: { from: 'one more' } })).toContain('this large today');
    // The page asks this way why nothing plays, and that counts as nothing.
    const refused = { method: 'HEAD', headers: { from: 'one more' } };
    expect((await app.request(link, refused)).status).toBe(429);
    clock += 2 * DAY;
    expect(await open()).toContain('expired');
  });

  it('are never skipped for a video without an owner', async () => {
    const get = start({});
    expect(await get(await video('-gone', 10))).toContain('No such file');
  });
});

describe('the settings of the download limits', () => {
  const GB_PER_DAY = 'MAX_DOWNLOAD_GB_PER_DAY';
  it('are shares of the total unless they are set', () => {
    const none = Number.POSITIVE_INFINITY;
    const limits = { total: none, perAccount: none, perNetwork: none };
    expect(loadConfig({}).downloadLimits).toEqual(limits);
    expect(loadConfig({ [GB_PER_DAY]: '100' }).downloadLimits).toEqual({
      ...{ total: 100 * GB, perAccount: 10 * GB, perNetwork: 20 * GB },
    });
    const own = { [`${GB_PER_DAY}_PER_ACCOUNT`]: '3', [`${GB_PER_DAY}_PER_NETWORK`]: '4' };
    expect(loadConfig({ [GB_PER_DAY]: '100', ...own }).downloadLimits).toEqual({
      ...{ total: 100 * GB, perAccount: 3 * GB, perNetwork: 4 * GB },
    });
  });
});
