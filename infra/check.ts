import { setTimeout as sleep } from 'node:timers/promises';
import type { z } from 'zod';
import { listsOf, loopsSchema, playlistFiles, samplesSchema } from './build.ts';
import { contentType, SECURITY_HEADERS, securityHeaders } from './headers.ts';
import { hashTexts, type Release, sha256 } from './release.ts';

/** What the page needs before anything moves: itself, its scripts, styles and font. */
export const MAX_PAGE_BYTES = 300_000;

const KEPT = 'public, max-age=31536000, immutable';
const AN_HOUR = 'public, max-age=3600';
const ASKED_AGAIN = 'no-cache';
/** The part of a video or a song that is asked for. All of them would be gigabytes. */
const PART_BYTES = 1024;

export interface Target {
  /** Without a slash at the end. */
  url: string;
  /** The site's own domain, if it has one. */
  domain: string | null;
  release: Release;
  /** Where the page may send songs, once the stage takes any. */
  fileOrigins?: readonly string[];
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const get = (fetcher: Fetch, url: string, headers: Record<string, string> = {}) =>
  fetcher(url, { headers: { 'accept-encoding': 'br, gzip', ...headers }, redirect: 'manual' });

/** A new release takes a moment to get everywhere. */
export async function waitForRelease(
  { url, release }: Target,
  {
    fetcher = fetch,
    tries = 40,
    waitMs = 5000,
  }: Partial<{ fetcher: Fetch; tries: number; waitMs: number }> = {},
): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (i > 0) await sleep(waitMs);
    const response = await get(fetcher, `${url}/release`).catch(() => null);
    if (response?.ok && (await response.text()) === release.id) return true;
  }
  return false;
}

/** Looks at a live site, and collects everything that is wrong with it. */
class Inspection {
  readonly problems: string[] = [];
  readonly #target: Target;
  readonly #fetch: Fetch;

  constructor(target: Target, fetcher: Fetch) {
    this.#target = target;
    this.#fetch = fetcher;
  }

  expect(isRight: boolean, problem: string) {
    if (!isRight) this.problems.push(problem);
  }

  /** Status and headers of one address. */
  async ask(
    path: string,
    expected: { status?: number; type?: string; cache?: string } = {},
    headers?: Record<string, string>,
  ): Promise<Response> {
    const response = await get(this.#fetch, `${this.#target.url}${path}`, headers);
    const { status = 200, type = contentType(path), cache = AN_HOUR } = expected;
    this.expect(response.status === status, `${path} answers ${response.status}, not ${status}`);
    const isPage = status !== 404;
    const security = isPage ? securityHeaders(this.#target.fileOrigins) : SECURITY_HEADERS;
    const wanted = { ...security, 'content-type': type, 'cache-control': cache };
    for (const [name, value] of Object.entries(wanted)) {
      const sent = response.headers.get(name);
      this.expect(sent?.toLowerCase() === value.toLowerCase(), `${path} has ${name}: ${sent}`);
    }
    return response;
  }

  /** The start of a file that can be large, asked for as players do. */
  async askPart(path: string) {
    const range = { range: `bytes=0-${PART_BYTES - 1}` };
    const response = await this.ask(path, { status: 206 }, range);
    const sent = response.headers.get('content-range') ?? '';
    const isPart = new RegExp(`^bytes 0-${PART_BYTES - 1}/\\d+$`).test(sent);
    this.expect(isPart, `${path} has content-range: ${sent}`);
    // Anything longer isn't read, or a wrong answer could be gigabytes.
    const length = response.headers.get('content-length');
    if (length && Number(length) > PART_BYTES) {
      await response.body?.cancel();
      this.expect(false, `${path} sends ${length} bytes, more than was asked for`);
    } else {
      await response.arrayBuffer();
    }
  }

  async page() {
    const { release } = this.#target;
    const page = await this.ask('/', { type: contentType('.html'), cache: ASKED_AGAIN });
    this.expect(page.headers.has('content-encoding'), '/ is not compressed');
    const html = await page.text();
    this.expect(sha256(html) === release.index, '/ is from another release');
    let bytes = Buffer.byteLength(html);
    for (const file of release.files.filter((name) => !name.endsWith('.html'))) {
      const hash = /-([0-9a-f]{10})\.(?:js|css|woff2)$/.exec(file)?.[1];
      const cache = hash ? KEPT : file.endsWith('.json') ? ASKED_AGAIN : AN_HOUR;
      const content = Buffer.from(await (await this.ask(file, { cache })).arrayBuffer());
      this.expect(!hash || sha256(content).startsWith(hash), `${file} has other content`);
      // The player only comes along once someone plays a sample.
      if (hash && !file.startsWith('/vendor/')) bytes += content.byteLength;
    }
    // Without compression, so the limit is on what we wrote and not on how well it packs.
    this.expect(
      bytes <= MAX_PAGE_BYTES,
      `The page has ${bytes} bytes, more than ${MAX_PAGE_BYTES}`,
    );
  }

  /** The lists of loops and samples, or null if they aren't those of the release. */
  async lists() {
    const names = ['backdrop/index.json', 'samples/index.json'] as const;
    const texts: Record<string, string> = {};
    for (const name of names) {
      texts[name] = await (await this.ask(`/${name}`, { cache: ASKED_AGAIN })).text();
    }
    if (hashTexts(texts) !== this.#target.release.lists) {
      this.expect(false, 'The lists of loops and samples are from another release');
      return null;
    }
    return {
      loops: loopsSchema.parse(JSON.parse(texts[names[0]] ?? '')),
      samples: samplesSchema.parse(JSON.parse(texts[names[1]] ?? '')).samples,
    };
  }

  async loop(id: string) {
    await this.askPart(`/backdrop/${id}.mp4`);
    for (const ending of ['jpg', 'milk']) {
      await (await this.ask(`/backdrop/${id}.${ending}`)).arrayBuffer();
    }
  }

  async sample({ id, video, presets }: z.infer<typeof samplesSchema>['samples'][number]) {
    await (await this.ask(`/samples/${id}.jpg`)).arrayBuffer();
    await this.askPart(`/samples/${id}.mp3`);
    const names = new Set(listsOf(video));
    // Grows while it goes on: playlists name other playlists and videos.
    for (const name of names) {
      if (!name.endsWith('.m3u8')) {
        await this.askPart(`/samples/${name}`);
        continue;
      }
      const response = await this.ask(`/samples/${name}`);
      const files = response.ok ? playlistFiles(await response.text()) : [];
      this.expect(files.length > 0, `/samples/${name} is no playlist`);
      for (const file of files) names.add(file);
    }
    for (const preset of presets) {
      if (!this.#target.release.sources.includes(preset.id)) continue;
      const { hasAllPresets } = this.#target.release;
      for (const name of ['source.milk', ...(hasAllPresets ? ['thumbnail.jpg'] : [])]) {
        await (await this.ask(`/presets/${preset.id}/${name}`)).arrayBuffer();
      }
    }
  }

  /** What no list has must not be there, even if it once was. */
  async nothingElse() {
    const videos = Object.values(this.#target.release.samples).map(({ video }) => video);
    for (const path of [
      ...['/no-such-page', '/backdrop/000000000000.mp4', '/samples/not-listed.mp4'],
      // With all presets, S3 answers that one.
      ...(this.#target.release.hasAllPresets ? [] : ['/presets/000000000000/source.milk']),
      ...videos.map((video) => `/samples/${video}-not-listed.mp4`),
    ]) {
      const expected = { status: 404, type: contentType('.html'), cache: ASKED_AGAIN };
      await (await this.ask(path, expected)).arrayBuffer();
    }
  }

  async domain(domain: string) {
    const www = await get(this.#fetch, `https://www.${domain}/samples/index.json`);
    const to = www.headers.get('location');
    const isRight = www.status === 301 && to === `https://${domain}/samples/index.json`;
    this.expect(isRight, `www goes to ${to}`);
    const plain = await get(this.#fetch, `http://${domain}/`);
    this.expect(plain.status === 301, `http answers ${plain.status}`);
  }
}

/** Everything that is wrong with the live site, or nothing. */
export async function findProblems(target: Target, fetcher: Fetch = fetch): Promise<string[]> {
  const inspection = new Inspection(target, fetcher);
  await inspection.page();
  const lists = await inspection.lists();
  for (const { id } of lists?.loops ?? []) await inspection.loop(id);
  for (const sample of lists?.samples ?? []) await inspection.sample(sample);
  await inspection.nothingElse();
  if (target.domain) await inspection.domain(target.domain);
  return inspection.problems;
}
