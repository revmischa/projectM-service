import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { playlistFiles } from './build.ts';
import { SECURITY_HEADERS } from './headers.ts';
import type { Release } from './release.ts';

/** What the page needs before anything moves: itself, its scripts, styles and font. */
export const MAX_PAGE_BYTES = 300_000;

const KEPT = 'public, max-age=31536000, immutable';
const listSchema = z.object({ samples: z.array(z.object({ video: z.string() })) });

export interface Target {
  /** Without a slash at the end. */
  url: string;
  /** The site's own domain, if it has one. */
  domain: string | null;
  release: Release;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const get = (get: Fetch, url: string, headers: Record<string, string> = {}) =>
  get(url, { headers: { 'accept-encoding': 'br, gzip', ...headers }, redirect: 'manual' });

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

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
    const response = await get(fetcher, `${url}/`).catch(() => null);
    if (response?.ok && sha256(await response.text()) === release.index) return true;
  }
  return false;
}

/** Everything that is wrong with the live site, or nothing. */
export async function findProblems(target: Target, fetcher: Fetch = fetch): Promise<string[]> {
  const { url, domain, release } = target;
  const problems: string[] = [];
  const expect = (isRight: boolean, problem: string) => {
    if (!isRight) problems.push(problem);
  };
  const ask = async (path: string, status: number, headers?: Record<string, string>) => {
    const response = await get(fetcher, `${url}${path}`, headers);
    expect(response.status === status, `${path} answers ${response.status}, not ${status}`);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      const sent = response.headers.get(name);
      expect(sent === value, `${path} has ${name}: ${sent}`);
    }
    return response;
  };
  const cached = (path: string, response: Response, value: string) => {
    const sent = response.headers.get('cache-control');
    expect(sent === value, `${path} has cache-control: ${sent}`);
  };

  const page = await ask('/', 200);
  cached('/', page, 'no-cache');
  expect(page.headers.has('content-encoding'), '/ is not compressed');
  const html = await page.text();
  expect(sha256(html) === release.index, '/ is from another release');

  let bytes = Buffer.byteLength(html);
  for (const file of release.files.filter((name) => /\.(?:js|css|woff2)$/.test(name))) {
    const response = await ask(file, 200);
    cached(file, response, KEPT);
    const size = (await response.arrayBuffer()).byteLength;
    // The player only comes along once someone plays a sample.
    if (!file.startsWith('/vendor/')) bytes += size;
  }
  // Without compression, so the limit is on what we wrote and not on how well it packs.
  expect(bytes <= MAX_PAGE_BYTES, `The page has ${bytes} bytes, more than ${MAX_PAGE_BYTES}`);

  for (const list of ['/samples/index.json', '/backdrop/index.json']) {
    cached(list, await ask(list, 200), 'no-cache');
  }
  await ask('/no-such-page', 404);
  const isMissing = async (path: string) => {
    const { status } = await get(fetcher, `${url}${path}`);
    expect(status === 404, `${path} answers ${status}, but no list has it`);
  };
  for (const path of [
    '/backdrop/000000000000.mp4',
    ...Object.keys(release.samples).map((song) => `/samples/${song}-not-listed.mp4`),
  ]) {
    await isMissing(path);
  }

  const [song] = Object.keys(release.samples);
  if (song) {
    const { samples } = listSchema.parse(await (await ask('/samples/index.json', 200)).json());
    const playlist = async (name: string) => {
      const path = `/samples/${name}`;
      const response = await ask(path, 200);
      const type = response.headers.get('content-type');
      expect(type === 'application/vnd.apple.mpegurl', `${path} is ${type}`);
      cached(path, response, KEPT);
      return playlistFiles(await response.text());
    };
    const [first = ''] = await playlist(`${samples[0]?.video}.m3u8`);
    const [name] = await playlist(first);
    const video = `/samples/${name}`;
    const part = await ask(video, 206, { range: 'bytes=0-1023' });
    const range = part.headers.get('content-range') ?? '';
    expect(/^bytes 0-1023\/\d+$/.test(range), `${video} has content-range: ${range}`);
    expect(part.headers.get('content-type') === 'video/mp4', `${video} is no video`);
    expect(
      (await part.arrayBuffer()).byteLength === 1024,
      `${video} sends more than was asked for`,
    );
  }

  if (domain) {
    const www = await get(fetcher, `https://www.${domain}/samples/index.json`);
    const to = www.headers.get('location');
    expect(
      www.status === 301 && to === `https://${domain}/samples/index.json`,
      `www goes to ${to}`,
    );
    const plain = await get(fetcher, `http://${domain}/`);
    expect(plain.status === 301, `http answers ${plain.status}`);
  }
  return problems;
}
