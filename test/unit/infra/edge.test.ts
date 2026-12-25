import { expect, it } from 'vitest';
import { requestFunction, responseFunction } from '../../../infra/edge.ts';
import { SECURITY_HEADERS } from '../../../infra/headers.ts';
import { createRelease } from '../../../infra/release.ts';

interface Answer {
  uri?: string;
  statusCode?: number;
  headers: Record<string, { value: string }>;
}

const release = createRelease({
  ...{
    index: '0'.repeat(64),
    page: 'a'.repeat(12),
    backdrop: 'b'.repeat(12),
    lists: 'f'.repeat(12),
  },
  presets: 'c'.repeat(12),
  samples: { 'my-song': 'd'.repeat(12), my: 'e'.repeat(12) },
  files: ['/index.html', '/app-0123456789.js'],
});

/** Runs one the way CloudFront does. */
const load = (code: string) =>
  new Function(`${code}\nreturn handler;`)() as (event: unknown) => Answer;
const ask = (uri: string, host = 'trackmelt.com', code = requestFunction(release)) =>
  load(code)({ request: { uri, headers: { host: { value: host } } } });

it('finds the files of the current release', () => {
  const id = '83b798ff4cc9';
  const files = {
    '/': `/page/${release.page}/index.html`,
    '/samples/index.json': `/lists/${release.lists}/samples/index.json`,
    '/samples/my-song.m3u8': '/samples/my-song/dddddddddddd/my-song.m3u8',
    '/samples/my-song-1a2b-hevc-2160.mp4':
      '/samples/my-song/dddddddddddd/my-song-1a2b-hevc-2160.mp4',
    '/samples/my.jpg': '/samples/my/eeeeeeeeeeee/my.jpg',
    [`/backdrop/${id}.mp4`]: `/backdrop/bbbbbbbbbbbb/${id}.mp4`,
    [`/v1/presets/${id}/source.milk`]: `/presets/cccccccccccc/${id}/source.milk`,
  };
  for (const [uri, file] of Object.entries(files)) expect(ask(uri).uri).toBe(file);
});

it('answers everything else with a page that says so', () => {
  const others = [
    '/v1/session',
    '/samples/other.mp4',
    '/samples/constructor.mp4',
    '/releases/x.json',
  ];
  for (const uri of [...others, '/page/aaaaaaaaaaaa/index.html', '/sent/page', '//']) {
    const { statusCode, headers } = ask(uri);
    expect(statusCode).toBe(404);
    expect(headers['x-content-type-options']?.value).toBe('nosniff');
  }
  expect(ask('/', 'trackmelt.com', requestFunction()).statusCode).toBe(404);
});

it('sends www to the address without it', () => {
  const { statusCode, headers } = ask('/icon.svg', 'www.trackmelt.com');
  expect([statusCode, headers.location?.value]).toEqual([301, 'https://trackmelt.com/icon.svg']);
});

it('says how long a browser can keep a file', () => {
  const cacheControl = (uri: string) => {
    const event = { request: { uri }, response: { headers: {} } };
    const { headers } = load(responseFunction())(event);
    expect(headers).toMatchObject(
      Object.fromEntries(Object.entries(SECURITY_HEADERS).map(([k, value]) => [k, { value }])),
    );
    return headers['cache-control']?.value;
  };
  for (const uri of ['/', '/page/x/index.html', '/samples/index.json']) {
    expect(cacheControl(uri)).toBe('no-cache');
  }
  expect(cacheControl('/app-0123456789.js')).toContain('immutable');
  expect(cacheControl('/samples/a-1f-1080.mp4')).toContain('immutable');
  expect(cacheControl('/samples/a.jpg')).toBe('public, max-age=3600');
});

it('refuses what is too large for CloudFront', () => {
  const files = Array.from({ length: 500 }, (_, i) => `/some-long-name-${i}.svg`);
  expect(() => requestFunction({ ...release, files })).toThrow('too many');
});
