import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { checkListed, filesOfSample } from '../../../infra/build.ts';
import { findProblems, waitForRelease } from '../../../infra/check.ts';
import { contentType, SECURITY_HEADERS } from '../../../infra/headers.ts';
import { withHashedNames, withoutApi } from '../../../infra/page.ts';
import {
  createRelease,
  foldersOf,
  outdatedFolders,
  withPageOf,
  withRelease,
} from '../../../infra/release.ts';

describe('names with a hash', () => {
  const page = (stage: string) =>
    withHashedNames(
      new Map(
        Object.entries({
          'index.html': '<script src="/app.js"></script><link href="/llms.txt">',
          'app.js': "import './stage.js'; import('/vendor/hls.js'); fetch('/samples/index.json');",
          'stage.js': stage,
          'vendor/hls.js': 'import "./not-ours.js"',
        }).map(([name, text]) => [name, Buffer.from(text)]),
      ),
    );

  it('change with everything a file refers to', () => {
    const [first, second] = [page('1'), page('2')];
    const app = (files: typeof first) => [...files.keys()].find((name) => name.startsWith('app-'));
    expect(app(first)).not.toBe(app(second));
    const html = first.get('index.html')?.toString();
    expect(html).toBe(`<script src="/${app(first)}"></script><link href="/llms.txt">`);
    expect(first.get(app(first) ?? '')?.toString()).toMatch(
      /^import '\/stage-\w{10}\.js'; import\('\/vendor\/hls-\w{10}\.js'\); fetch\('\/samples\/index\.json'\);$/,
    );
  });

  it('need the files to exist', () => {
    const files = new Map([['app.js', Buffer.from("import './gone.js'")]]);
    expect(() => withHashedNames(files)).toThrow('gone.js');
  });
});

it('tells the real page that there is no API', () => {
  expect(withoutApi(readFileSync('public/index.html', 'utf8'))).toContain('data-soon>');
  expect(() => withoutApi('<html>')).toThrow();
});

it('takes along what the playlists of a sample refer to', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'site-test-'));
  const write = (name: string, text: string) => writeFile(join(dir, name), text);
  const sample = { id: 'a', video: 'a-1f', presets: [] };
  await write('a-1f.m3u8', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na-1f-hevc.m3u8\n');
  await write('a-1f-hevc.m3u8', '#EXT-X-MAP:URI="a-1f-hevc.mp4",BYTERANGE="9@0"\n#EXTINF:4,\n');
  for (const name of ['a.jpg', 'a.mp3', 'a-old.mp4']) await write(name, '');
  await expect(filesOfSample(dir, sample)).rejects.toThrow('needs a-1f-hevc.mp4');
  await write('a-1f-hevc.mp4', '');
  const files = await filesOfSample(dir, sample);
  expect([...files.keys()].sort()).toEqual([
    'a-1f-hevc.m3u8',
    'a-1f-hevc.mp4',
    'a-1f.m3u8',
    'a.jpg',
    'a.mp3',
  ]);
  await write('a-1f.m3u8', '../secret.mp4\n');
  await expect(filesOfSample(dir, sample)).rejects.toThrow("can't belong");
  await rm(dir, { recursive: true });
});

describe('releases', () => {
  const release = (page: string, media: string) =>
    createRelease({
      ...{ index: page.repeat(64), files: [`/${page}.js`], page: page.repeat(12) },
      ...{ lists: media.repeat(12), backdrop: media.repeat(12), presets: media.repeat(12) },
      samples: { [media]: media.repeat(12) },
    });

  it('go back to an older page, but never to older loops and samples', () => {
    expect(withPageOf(release('1', 'a'), release('2', 'b'))).toEqual(release('1', 'b'));
  });

  it('leave no loops and samples behind that were taken out', () => {
    const sent = [...foldersOf(release('1', 'a')), ...foldersOf(release('2', 'b'))];
    const gone = outdatedFolders(sent, release('2', 'b'));
    expect(gone).toEqual(foldersOf(release('1', 'a')).slice(1));
  });

  it('are in the history once', () => {
    expect(withRelease(withRelease(['a'], 'b'), 'b')).toEqual(['a', 'b']);
  });
});

it('refuses to send a loop that is not in the list', async () => {
  const out = await mkdtemp(join(tmpdir(), 'site-test-'));
  const [lists, backdrop] = ['a'.repeat(12), 'b'.repeat(12)];
  const parts = { index: '0'.repeat(64), files: [], page: lists, presets: lists, samples: {} };
  const release = createRelease({ ...parts, lists, backdrop });
  for (const dir of [`lists/${lists}/backdrop`, `lists/${lists}/samples`, `backdrop/${backdrop}`]) {
    await mkdir(join(out, dir), { recursive: true });
  }
  await writeFile(join(out, `lists/${lists}/backdrop/index.json`), '[{"id":"1a","name":""}]');
  await writeFile(join(out, `lists/${lists}/samples/index.json`), '{"samples":[]}');
  await writeFile(join(out, `backdrop/${backdrop}/1a.mp4`), '');
  await checkListed(out, release);
  await writeFile(join(out, `backdrop/${backdrop}/2b.mp4`), '');
  await expect(checkListed(out, release)).rejects.toThrow('2b.mp4 is not in the list');
  await rm(out, { recursive: true });
});

describe('the check after a deploy', () => {
  const html = '<!doctype html>';
  const release = createRelease({
    ...{
      page: 'a'.repeat(12),
      backdrop: 'b'.repeat(12),
      lists: 'e'.repeat(12),
      presets: 'c'.repeat(12),
    },
    index: createHash('sha256').update(html).digest('hex'),
    files: ['/index.html', '/app-0123456789.js'],
    samples: { a: 'd'.repeat(12) },
  });
  const target = { url: 'https://site.test', domain: null, release };

  function site(changed: Record<string, string | null> = {}) {
    const app = new Hono();
    app.use(async (c, next) => {
      await next();
      const isPage = !/\.(js|mp4|m3u8)$/.test(c.req.path);
      if (!isPage) c.header('cache-control', 'public, max-age=31536000, immutable');
      if (isPage) c.header('cache-control', 'no-cache');
      const all = { ...SECURITY_HEADERS, 'content-encoding': 'br', ...changed };
      for (const [name, value] of Object.entries(all)) c.header(name, value ?? undefined);
    });
    app.get('/', (c) => c.html(html));
    app.get('/samples/index.json', (c) => c.json({ samples: [{ video: 'a-1f' }] }));
    app.get('/samples/:name{.+\\.m3u8}', (c) =>
      c.body(c.req.path.includes('1080') ? 'a-1f-1080.mp4' : '#EXTM3U\na-1f-1080.m3u8\n', 200, {
        'content-type': contentType('.m3u8'),
      }),
    );
    app.get('/samples/a-1f-1080.mp4', (c) =>
      c.body(new Uint8Array(1024), 206, {
        ...{ 'content-type': 'video/mp4', 'content-range': 'bytes 0-1023/9999' },
      }),
    );
    app.get('/no-such-page', (c) => c.notFound());
    app.get('/backdrop/000000000000.mp4', (c) => c.notFound());
    app.get('/samples/a-not-listed.mp4', (c) => c.notFound());
    app.get('/*', (c) => c.text('{}'));
    return async (url: string, init?: RequestInit) => app.request(url, init);
  }

  it('is happy with a site that works', async () => {
    expect(await findProblems(target, site())).toEqual([]);
    expect(await waitForRelease(target, { fetcher: site() })).toBe(true);
  });

  it('notices a missing header, a video without ranges and an older release', async () => {
    expect((await findProblems(target, site({ 'referrer-policy': null }))).join()).toContain(
      '/ has referrer-policy: null',
    );
    expect(await findProblems(target, site({ 'content-range': null }))).toEqual([
      '/samples/a-1f-1080.mp4 has content-range: ',
    ]);
    const newer = { ...target, release: { ...release, index: '0'.repeat(64) } };
    expect(await findProblems(newer, site())).toEqual(['/ is from another release']);
    expect(await waitForRelease(newer, { fetcher: site(), tries: 2, waitMs: 1 })).toBe(false);
  });
});
