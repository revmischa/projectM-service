import { createHash, generateKeyPairSync } from 'node:crypto';
import { expect, it } from 'vitest';
import { nameFunction, requestFunction, responseFunction } from '../../../infra/edge.ts';
import { SECURITY_HEADERS } from '../../../infra/headers.ts';
import { createRelease } from '../../../infra/release.ts';
import { cloudFrontLinks } from '../../../src/storage/cloudfront.ts';
import { findUnsupported, LOOP, load } from './cloudfront.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const release = createRelease({
  ...{ index: '0'.repeat(64), page: 'a'.repeat(12), lists: 'f'.repeat(12) },
  ...{ backdrop: 'b'.repeat(12), loops: [LOOP], presets: 'c'.repeat(12), sources: [LOOP] },
  samples: {
    'my-song': { version: 'd'.repeat(12), video: 'my-song-1a2b' },
    my: { version: 'e'.repeat(12), video: 'my-3c4d' },
  },
  streams: ['.m3u8', '-2160.mp4'],
  files: ['/index.html', '/app-0123456789.js'],
});

const ask = (uri: string, host = 'trackmelt.com') =>
  load(requestFunction(release))({ request: { uri, headers: { host: { value: host } } } });

it('only uses what CloudFront says that its runtime has', () => {
  expect(findUnsupported(requestFunction(release))).toEqual([]);
  expect(findUnsupported(responseFunction())).toEqual([]);
  expect(findUnsupported(nameFunction())).toEqual([]);
  const others = {
    'function handler({ request }) { return request; }': 'ObjectPattern',
    'function handler(event) { const { a } = event; return a; }': 'ObjectPattern',
    'function handler(event) { return { ...event }; }': 'SpreadElement',
    'function handler(a = 1) { return a; }': 'AssignmentPattern',
    'function handler(event) { return event?.request; }': 'ChainExpression',
    'function handler(event) { for (const a of event) return a; }': 'ForOfStatement',
    'function handler(event) { return event.list.at(-1); }': 'at()',
    'function handler(event) { return /(?<=a)b/.test(event); }': '/(?<=a)b/',
  };
  for (const [code, name] of Object.entries(others)) expect(findUnsupported(code)).toContain(name);
});

it('finds the files of the current release', () => {
  const files = {
    '/': `/page/${release.page}/index.html`,
    '/samples/index.json': `/lists/${release.lists}/samples/index.json`,
    '/samples/my-song-1a2b.m3u8': '/samples/my-song/dddddddddddd/my-song-1a2b.m3u8',
    '/samples/my-song-1a2b-2160.mp4': '/samples/my-song/dddddddddddd/my-song-1a2b-2160.mp4',
    '/samples/my.jpg': '/samples/my/eeeeeeeeeeee/my.jpg',
    [`/backdrop/${LOOP}.mp4`]: `/backdrop/bbbbbbbbbbbb/${LOOP}.mp4`,
    [`/presets/${LOOP}/source.milk`]: `/presets/cccccccccccc/${LOOP}/source.milk`,
    [`/v1/presets/${LOOP}/source.milk`]: `/presets/cccccccccccc/${LOOP}/source.milk`,
  };
  for (const [uri, file] of Object.entries(files)) expect(ask(uri).uri).toBe(file);
});

it('says which release it shows', () => {
  expect(ask('/release')).toMatchObject({ statusCode: 200, body: { data: release.id } });
});

it('answers everything else itself, so that S3 is never asked for it', () => {
  const others = [
    ...['/v1/session', '/releases/x.json', '/page/aaaaaaaaaaaa/index.html', '/sent/page', '//'],
    ...['/samples/other.mp4', '/samples/constructor.mp4', '/samples/my-song-1a2b-1.mp4'],
    ...['/samples/my-song.mp4', '/samples/my-3c4d', `/backdrop/${LOOP}.gif`],
    ...['/backdrop/000000000000.mp4', '/presets/000000000000/source.milk'],
  ];
  for (const uri of others) {
    const { statusCode, headers } = ask(uri);
    expect([uri, statusCode]).toEqual([uri, 404]);
    expect(headers['x-content-type-options']?.value).toBe('nosniff');
  }
});

it('sends www to the address without it', () => {
  const { statusCode, headers } = ask('/icon.svg', 'www.trackmelt.com');
  expect([statusCode, headers.location?.value]).toEqual([301, 'https://trackmelt.com/icon.svg']);
});

it('says what a video is called, as its signed link does', () => {
  const url = new URL(
    cloudFrontLinks({ url: 'https://x.example', keyPairId: 'K1', privateKey })('videos/a.mp4', {
      ...{ filename: 'projectm-1a2b3c4d.mp4', isSaved: true, expiresAt: Date.now() + 60_000 },
    }),
  );
  const raw = /response-content-disposition=([^&]+)/.exec(url.search)?.[1] ?? '';
  const nameFor = (value?: string) => {
    const querystring = value === undefined ? {} : { 'response-content-disposition': { value } };
    const event = { request: { querystring }, response: { headers: {} } };
    return load(nameFunction())(event).headers['content-disposition']?.value;
  };
  const wanted = 'attachment; filename="projectm-1a2b3c4d.mp4"';
  // CloudFront doesn't say whether it decodes this.
  expect([nameFor(raw), nameFor(decodeURIComponent(raw))]).toEqual([wanted, wanted]);
  expect(nameFor()).toBeUndefined();
  expect(nameFor('inline; filename="a"; x="b"')).toBeUndefined();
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
  // These can be withdrawn.
  for (const uri of ['/samples/a-1f-1080.mp4', '/samples/a-1f.m3u8', '/backdrop/1a.mp4']) {
    expect(cacheControl(uri)).toBe('public, max-age=3600');
  }
});

it('has room for the visuals of twenty songs', () => {
  const id = (i: number) => createHash('sha256').update(`${i}`).digest('hex').slice(0, 12);
  const ids = Array.from({ length: 700 }, (_, i) => id(i));
  const samples = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [
      `a-song-with-a-long-name-${i}`,
      { version: id(i), video: `a-song-with-a-long-name-${i}-1a2b3c4d` },
    ]),
  );
  const large = { ...release, samples, sources: ids, loops: ids.slice(0, 55) };
  const answer = load(requestFunction(large));
  for (const source of ids) {
    const uri = `/presets/${source}/source.milk`;
    const request = { uri, headers: { host: { value: 'trackmelt.com' } } };
    expect(answer({ request }).uri).toBe(`/presets/cccccccccccc/${source}/source.milk`);
  }
});

it('refuses what is too large for CloudFront', () => {
  const files = Array.from({ length: 500 }, (_, i) => `/some-long-name-${i}.svg`);
  expect(() => requestFunction({ ...release, files })).toThrow('too many');
});
