import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { build, checkListed, filesOfSample } from '../../../infra/build.ts';
import { withHashedNames, withoutApi } from '../../../infra/page.ts';
import { releaseSchema } from '../../../infra/release.ts';
import { createApp } from '../../../src/api/app.ts';
import { harness } from '../service/harness.ts';
import { smallSite } from './cloudfront.ts';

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

it('refuses to send what is not in a list', async () => {
  const out = await mkdtemp(join(tmpdir(), 'site-test-'));
  const { release, files } = smallSite();
  const write = async (name: string, text: string) => {
    await mkdir(dirname(join(out, name)), { recursive: true });
    await writeFile(join(out, name), text);
  };
  for (const [name, text] of files) await write(name, text);
  await checkListed(out, release);
  const { version } = release.samples.a ?? {};
  for (const [name, problem] of [
    [`backdrop/${release.backdrop}/2b.mp4`, '2b.mp4 is not in the list'],
    [`samples/a/${version}/a-0e.m3u8`, 'a-0e.m3u8 is not a part of a'],
    ['samples/b/000000000000/b.jpg', 'b is not in the list'],
  ] as const) {
    await write(name, '');
    await expect(checkListed(out, release)).rejects.toThrow(problem);
    await rm(join(out, name));
    if (name.startsWith('samples/b')) await rm(join(out, 'samples/b'), { recursive: true });
  }
  await rm(out, { recursive: true });
});

describe('a build', () => {
  const folder = async (samples: object[]) => {
    const dir = await mkdtemp(join(tmpdir(), 'site-test-'));
    const write = async (name: string, text: string) => {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), text);
    };
    const { id } = z
      .object({ id: z.string() })
      .parse(
        z
          .array(z.unknown())
          .parse(JSON.parse(readFileSync('public/backdrop/index.json', 'utf8')))[0],
      );
    const preset = { ...{ id, name: 'One', author: 'A', path: 'one.milk' }, category: 'x' };
    await write('presets/index.json', JSON.stringify([preset]));
    await write('presets/pack/one.milk', 'code');
    await write('samples/index.json', JSON.stringify({ samples }));
    for (const name of ['a.jpg', 'a.mp3', 'b.jpg', 'b.mp3']) await write(`samples/${name}`, name);
    for (const song of ['a', 'b']) {
      for (const list of ['1f', '1f-hevc']) {
        await write(`samples/${song}-${list}.m3u8`, `${song}-1f-9.mp4\n`);
      }
      await write(`samples/${song}-1f-9.mp4`, song);
    }
    return { dir, id };
  };

  it('has the samples in the list and no others', async () => {
    const { dir, id } = await folder([{ id: 'a', video: 'a-1f', presets: [] }]);
    const release = await build(join(dir, 'out'), { DATA_DIR: dir });
    expect(release.loops).toEqual([id]);
    expect(Object.keys(release.samples)).toEqual(['a']);
    expect(release.streams).toEqual(['-9.mp4', '-hevc.m3u8', '.m3u8']);
    const names = await readdir(join(dir, 'out'), { recursive: true });
    expect(names.filter((name) => /(?:^|\/)a[-.]/.test(name))).toHaveLength(5);
    expect(names.filter((name) => /(?:^|\/)b[-.]/.test(name))).toEqual([]);
    await rm(dir, { recursive: true });
  });

  it('has every preset and describes the API, if there is one', async () => {
    const { dir, id } = await folder([]);
    const make = () => build(join(dir, 'out'), { DATA_DIR: dir }, { hasApi: true });
    await expect(make()).rejects.toThrow('thumbnails');
    await mkdir(join(dir, 'presets/thumbnails'));
    await expect(make()).rejects.toThrow(`1 visuals have no picture, such as ${id}`);
    await writeFile(join(dir, `presets/thumbnails/${id}.jpg`), 'picture');
    const release = await make();
    expect(release).toMatchObject({ hasAllPresets: true, presetCount: 1, sources: [] });
    expect(releaseSchema.parse(JSON.parse(JSON.stringify(release)))).toEqual(release);
    const read = (name: string) => readFileSync(join(dir, 'out', name), 'utf8');
    expect(read(`presets/${release.presets}/${id}/thumbnail.jpg`)).toBe('picture');
    expect(read(`presets/${release.presets}/${id}/source.milk`)).toBe('code');
    expect(read(`page/${release.page}/index.html`)).not.toContain('data-soon>');
    expect(release.files).toEqual(expect.arrayContaining(['/openapi.json', '/llms.txt']));

    // The same as from the service.
    const h = await harness();
    const app = createApp({
      ...{ service: h.service, signIn: h.signIn, clientIp: () => '', log: () => {} },
    });
    for (const name of ['openapi.json', 'llms.txt']) {
      expect(read(`page/${release.page}/${name}`)).toBe(
        await (await app.request(`/${name}`)).text(),
      );
    }
    await h.close();
    await rm(dir, { recursive: true });
  });

  it('works without any samples', async () => {
    const { dir } = await folder([]);
    const release = await build(join(dir, 'out'), { DATA_DIR: dir });
    expect([release.samples, release.streams, release.sources]).toEqual([{}, [], []]);
    await rm(dir, { recursive: true });
  });
});
