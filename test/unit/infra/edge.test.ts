import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  customerFunction,
  nameFunction,
  requestFunction,
  responseFunction,
} from '../../../infra/edge.ts';
import { SECURITY_HEADERS } from '../../../infra/headers.ts';
import { createRelease } from '../../../infra/release.ts';
import { cloudFrontLinks, cloudFrontUploads } from '../../../src/storage/cloudfront.ts';
import { findUnsupported, LOOP, load } from './cloudfront.ts';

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
  expect(findUnsupported(customerFunction())).toEqual([]);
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

it('finds the files of any visual if the release has them all', () => {
  const all = createRelease({ ...release, sources: [], hasAllPresets: true });
  const askAll = (uri: string) =>
    load(requestFunction(all))({ request: { uri, headers: { host: { value: 'trackmelt.com' } } } });
  for (const name of ['thumbnail.jpg', 'source.milk']) {
    const uri = `/presets/000000000000/${name}`;
    expect(askAll(uri).uri).toBe(`/presets/cccccccccccc/000000000000/${name}`);
    expect(ask(uri).statusCode).toBe(404);
  }
  for (const uri of ['/presets/x/source.milk', `/presets/${LOOP}/other.jpg`]) {
    expect(askAll(uri).statusCode).toBe(404);
  }
  expect(findUnsupported(requestFunction(all))).toEqual([]);
});

it('lets nothing through that is not an id, also if the release has all visuals', () => {
  const all = createRelease({ ...release, sources: [], hasAllPresets: true });
  const askAll = (uri: string) =>
    load(requestFunction(all))({ request: { uri, headers: { host: { value: 'trackmelt.com' } } } });
  const odd = [
    ...['..', '.', '../..', '%2e%2e', '%2e%2e%2f%2e%2e', '..%2f..%2fstages', '%2F', '%00', ' ', ''],
    ...[
      '0000000000000',
      '00000000000',
      '00000000000G',
      'ABCDEF000000',
      '0'.repeat(5000),
      `${'0'.repeat(12)}\n`,
    ],
    ...['000000000000%2f..', '000000000000/..', '000000000000/../../page', '000000000000;x', '*'],
  ];
  const paths = [
    ...odd.flatMap((id) => [`/presets/${id}/source.milk`, `/v1/presets/${id}/thumbnail.jpg`]),
    ...[
      '/presets/../stages/dev/live.json',
      '/presets//source.milk',
      '//presets/000000000000/source.milk',
    ],
    ...['/presets/000000000000/', '/presets/000000000000', '/presets/000000000000/source.milk/..'],
    ...['/presets/000000000000/source.milk%2f..', '/PRESETS/000000000000/source.milk'],
  ];
  for (const path of paths) expect([path, askAll(path).statusCode]).toEqual([path, 404]);
  // Whatever does get through is a file of one visual, in the folder of this release.
  for (const name of ['source.milk', 'source-milk', 'thumbnail.jpg', 'thumbnail/jpg']) {
    const uri = askAll(`/presets/000000000000/${name}`).uri ?? '';
    if (uri)
      expect(uri).toMatch(
        new RegExp(`^/presets/${all.presets}/0{12}/(source.milk|thumbnail.jpg)$`),
      );
  }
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

describe('a signed link', () => {
  const ID = `upl_${'aB3-_'.repeat(5).slice(0, 24)}`;
  const UPLOAD = `/videos/upload/${ID}`;
  const VIDEO = '/videos/a1--b2.mp4';
  type Value = { value: string; multiValue?: { value: string }[] };
  const size = (value: string) => ({ bytes: { value } });
  const length = (value: string) => ({ 'content-length': { value } });
  const pass = (
    method: string,
    uri: string,
    querystring: Record<string, Value> = {},
    headers: Record<string, Value> = {},
  ) => load(customerFunction())({ request: { method, uri, querystring, headers } });
  const METHODS = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'];

  it('to a video can only be used to read it', () => {
    for (const method of METHODS) {
      const { uri, statusCode } = pass(method, VIDEO, size('4'), length('4'));
      const isRead = ['GET', 'HEAD'].includes(method);
      expect([method, uri, statusCode]).toEqual([
        method,
        isRead ? VIDEO : undefined,
        isRead ? undefined : 405,
      ]);
    }
  });

  it('for an upload can only be used to send a file', () => {
    for (const method of METHODS) {
      const { uri, statusCode } = pass(method, UPLOAD, size('4'), length('4'));
      const isPut = method === 'PUT';
      expect([method, uri, statusCode]).toEqual([
        method,
        isPut ? `/uploads/${ID}` : undefined,
        isPut ? undefined : 405,
      ]);
    }
  });

  it('for an upload is only good for the size that was signed', async () => {
    const twice = { value: '4', multiValue: [{ value: '4' }, { value: '5' }] };
    const chunked = { 'transfer-encoding': { value: 'chunked' } };
    const answers = [
      pass('PUT', UPLOAD, size('4'), length('5')),
      pass('PUT', UPLOAD, size('4'), length('04')),
      pass('PUT', UPLOAD, {}, length('4')),
      pass('PUT', UPLOAD, { bytes: twice }, length('4')),
      pass('PUT', UPLOAD, size('4')),
      pass('PUT', UPLOAD, size('4'), chunked),
      pass('PUT', UPLOAD, size('4'), { ...length('4'), ...chunked }),
      pass('PUT', UPLOAD, size('4'), { 'content-length': twice }),
    ];
    expect(answers.map(({ statusCode }) => statusCode)).toEqual([
      ...[403, 403, 403, 403],
      ...[411, 411, 411, 411],
    ]);
  });

  it('for an upload can only be written in one way', () => {
    const others = [
      ...[`${UPLOAD}/`, `/${UPLOAD}`, `/videos//upload/${ID}`, `/videos/./upload/${ID}`],
      ...[`/videos/x/../upload/${ID}`, `/videos/%75pload/${ID}`, `/videos/upload%2f${ID}`],
      ...[`/VIDEOS/upload/${ID}`, `${UPLOAD}%00`, `${UPLOAD}\n`, `${UPLOAD}x`, UPLOAD.slice(0, -1)],
      ...['/videos/upload/', '/videos/upload/../../database-name', `/uploads/${ID}`],
    ];
    for (const uri of others) {
      expect([uri, pass('PUT', uri, size('4'), length('4')).statusCode]).toEqual([uri, 405]);
    }
  });

  it('takes nothing to S3 that could make it refuse the file', () => {
    const asked = {
      ...{ ...length('4'), host: { value: 'site.example' }, via: { value: '2.0 x' } },
      ...{ 'cdn-loop': { value: 'x' } },
      ...{ 'if-none-match': { value: '*' }, 'if-match': { value: 'a' } },
      ...{ 'content-md5': { value: 'a' }, 'x-amz-acl': { value: 'public-read' } },
      ...{ 'x-amz-checksum-crc32': { value: 'a' }, expect: { value: '100-continue' } },
      ...{ 'content-type': { value: 'audio/mpeg' }, cookie: { value: 'a=b' } },
    };
    const { headers } = pass('PUT', UPLOAD, size('4'), asked);
    expect(Object.keys(headers).sort()).toEqual(['cdn-loop', 'content-length', 'host', 'via']);
  });

  it('is what the service makes', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const linkTo = cloudFrontUploads({ url: 'https://x.example', keyPairId: 'K1', privateKey });
    const id = `upl_${randomBytes(18).toString('base64url')}`;
    const { pathname, searchParams } = new URL(
      await linkTo(`uploads/${id}`, { bytes: 4, expiresAt: Date.now() + 60_000 }),
    );
    const query = Object.fromEntries([...searchParams].map(([k, value]) => [k, { value }]));
    expect(pass('PUT', pathname, query, length('4')).uri).toBe(`/uploads/${id}`);
  });
});

describe('the name of a video', () => {
  const nameFor = (value?: string) => {
    const querystring = value === undefined ? {} : { 'response-content-disposition': { value } };
    const event = { request: { querystring }, response: { headers: {} } };
    return load(nameFunction())(event).headers['content-disposition']?.value;
  };

  it.each([
    [true, 'attachment'],
    [false, 'inline'],
  ])('is the one in the signed link, with isSaved = %s', (isSaved, how) => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const linkTo = cloudFrontLinks({ url: 'https://x.example', keyPairId: 'K1', privateKey });
    const filename = 'projectm-1a2b 3c4d.mp4';
    const link = linkTo('videos/a.mp4', { filename, isSaved, expiresAt: Date.now() + 60_000 });
    const encoded = /[?&]response-content-disposition=([^&]+)/.exec(link)?.[1] ?? '';
    const wanted = `${how}; filename="${filename}"`;
    // Nobody has seen yet which of the two the function gets.
    expect(encoded).toContain('%');
    expect([nameFor(encoded), nameFor(decodeURIComponent(encoded))]).toEqual([wanted, wanted]);
  });

  it('is left out if there is none, or it is anything else', () => {
    expect(nameFor()).toBeUndefined();
    for (const value of [
      ...['', 'inline', 'attachment; filename=a.mp4', 'attachment; filename=""'],
      ...['form-data; filename="a.mp4"', ' inline; filename="a.mp4"', 'INLINE; filename="a.mp4"'],
      ...[
        'inline; filename="a"; x="b"',
        'inline; filename="a\\"b.mp4"',
        'inline; filename="a.mp4";',
      ],
      ...[
        'inline; filename="a\r\nset-cookie: b"',
        'inline; filename="a\n"',
        'inline; filename="\0"',
      ],
      ...['inline; filename="a\x7f"', 'inline; filename="ä.mp4"', 'inline; filename="a.mp4"\n'],
    ]) {
      expect([value, nameFor(value)]).toEqual([value, undefined]);
      expect([value, nameFor(encodeURIComponent(value))]).toEqual([value, undefined]);
    }
    // Not even with an encoding that isn't one.
    for (const value of ['%', '%E0%A4%A', '%FF', 'inline; filename="%ZZ"x']) {
      expect([value, nameFor(value)]).toEqual([value, undefined]);
    }
  });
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
