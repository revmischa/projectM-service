import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { type Browser, type CDPSession, chromium, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.ts';
import { fileRoutes, pageRoutes, presetFileRoutes } from '../../src/api/files.ts';
import { REQUESTS_PER_MINUTE } from '../../src/api/requests.ts';
import { FakePayments } from '../../src/payments/fake.ts';
import { RenderError } from '../../src/render/render.ts';
import type { RenderLimits } from '../../src/service/budget.ts';
import type { RenderServiceOptions } from '../../src/service/service.ts';
import type { SignInOptions } from '../../src/service/sign-in.ts';
import { freePort } from '../port.ts';
import { harness, inOrder } from '../unit/service/harness.ts';
import { fakeProvider } from '../unit/service/provider.ts';

/** This machine, by a name that browsers don't trust without HTTPS, unlike localhost. */
const PLAIN_HOST = 'videos.test';

let browser: Browser;
let page: Page;
let device: Device;
let h: Awaited<ReturnType<typeof harness>>;
let stop: (() => Promise<void>) | undefined;
let url: string;
let port: number;
const problems: string[] = [];

beforeAll(async () => {
  browser = await chromium.launch({
    ...(process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: 'chrome' }),
    args: [`--host-resolver-rules=MAP ${PLAIN_HOST} 127.0.0.1`],
  });
});
afterAll(() => browser?.close());

beforeEach(async () => {
  port = await freePort();
  url = `http://localhost:${port}`;

  await start({ creditsForSale: true });
});

interface Device {
  cdp: CDPSession;
  authenticatorId: string;
}

/** Someone else's browser, with a device that makes passkeys without asking. */
async function visit(): Promise<{ page: Page; device: Device }> {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) problems.push(message.text());
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const options = {
    ...({ protocol: 'ctap2', transport: 'internal', hasResidentKey: true } as const),
    ...{ hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  };
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options });
  await page.goto(url);
  return { page, device: { cdp, authenticatorId } };
}

/** As if both belonged to someone whose passkeys are synced. */
async function sync(from: Device, to: Device) {
  const { authenticatorId } = from;
  const { credentials } = await from.cdp.send('WebAuthn.getCredentials', { authenticatorId });
  for (const credential of credentials) {
    const { authenticatorId } = to;
    await to.cdp.send('WebAuthn.addCredential', { authenticatorId, credential });
  }
}

type StartOptions = Partial<RenderServiceOptions> &
  Pick<SignInOptions, 'google'> & { limits?: RenderLimits };

/** Can be called again, for a service with other settings. */
async function start(options: StartOptions) {
  await stop?.();
  h = await harness({ baseUrl: url, ...options });
  h.clock.now = Date.now();
  const { service, signIn, storage, catalog, dir, worker } = h;
  const payments = new FakePayments(url);
  const log = (message: string) => problems.push(message);
  const app = createApp({ service, signIn, payments, log, clientIp: () => '192.0.2.1' });
  const samples = join(dir, 'samples');
  app.route(
    '/',
    fileRoutes(storage, {
      isKnown: async (key) => h.store.isFileKnown(key),
      ownerOf: async (key) => h.store.ownerOf(key),
      samples,
    }),
  );
  app.route('/', presetFileRoutes(catalog, { thumbnails: dir, pack: dir }));
  app.route(
    '/',
    payments.routes(async (purchase) => service.addPurchase(purchase)),
  );
  app.route('/', pageRoutes());
  const server = serve({ fetch: app.fetch, port });
  const stopping = new AbortController();
  const working = worker.run(stopping.signal, 20);

  problems.length = 0;
  ({ page, device } = await visit());

  stop = async () => {
    for (const context of browser.contexts()) await context.close();
    stopping.abort();
    await working;
    await new Promise((done) => server.close(done));
    await h.close();
  };
}
afterEach(async () => {
  await stop?.();
  stop = undefined;
  expect(problems).toEqual([]);
});

const song = { name: 'my <b>song</b>.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('song') };
const button = (name: string | RegExp, exact = false) => page.getByRole('button', { name, exact });
const accountMenu = (tab = page) => tab.getByRole('button', { name: 'Account', exact: true });
const accountId = () =>
  page.evaluate("fetch('/v1/session').then((r) => r.json()).then((it) => it.account?.id)");
/** The account that the page has. */
async function visitor() {
  const account = await h.store.account(String(await accountId()));
  if (!account) throw new Error('There is no account yet');
  return account;
}
const videos = () => page.locator('.video');
const shown = (nth: number) => videos().nth(nth).locator('.shown button').allTextContents();

async function make() {
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await videos().first().locator('video').waitFor();
}

async function buy({ hasKey = false } = {}) {
  await button('Buy credits').click();
  await button('Save with a passkey').click();
  if (hasKey) await button('Go on to payment').click();
  await button('Pay', true).click();
  await page.getByText('Thank you, your payment went through').waitFor();
  expect(page.url()).toBe(`${url}/`);
  await page.getByText('Credits: 5').waitFor();
}

it('only loads videos and covers that are near', async () => {
  await page.setViewportSize({ width: 375, height: 700 });
  h.renderer.cover = Buffer.from('ffd8ffd9', 'hex');
  await make();
  await button('Replace all visuals').click();
  await expect.poll(() => videos().count()).toBe(2);
  await videos().first().locator('video').waitFor();
  await page.reload();
  const last = videos().last().locator('video');
  await last.waitFor();
  const loaded = async () => [
    await last.getAttribute('poster'),
    await last.getAttribute('preload'),
  ];
  // Long enough for the page to have looked at where they are.
  await page.evaluate('new Promise((done) => setTimeout(done, 200))');
  expect(await loaded()).toEqual([null, 'none']);
  await last.scrollIntoViewIfNeeded();
  // The cover is enough until someone presses play.
  await expect.poll(loaded).toEqual([expect.stringMatching(/frame\.jpg$/), 'none']);
});

it('makes a video, replaces one visual and remembers both', async () => {
  await page.getByText('videos left today: 3').waitFor();
  await page.getByLabel('B', { exact: true }).check();
  await make();
  expect(await videos().first().locator('h3').textContent()).toBe('my <b>song</b>.mp3, 720p');
  expect(await videos().first().textContent()).not.toMatch(/null|undefined/);
  const before = await shown(0);
  expect(before).toHaveLength(5);
  expect(before.every((name) => /^p1\d$/.test(name))).toBe(true);

  await videos().first().locator('.shown input').nth(1).uncheck();
  await button('Replace the unticked ones').click();
  await expect.poll(() => videos().count()).toBe(2);
  await videos().first().locator('video').waitFor();
  const after = await shown(0);
  expect(after[1]).not.toBe(before[1]);
  expect(after.toSpliced(1, 1)).toEqual(before.toSpliced(1, 1));

  await page.reload();
  await expect.poll(() => videos().count()).toBe(2);
  await page.getByText('videos left today: 1').waitFor();
});

it('opens with so few requests that a hundred people can share an address', async () => {
  let requests = 0;
  page.on('request', () => requests++);
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByText('videos left today: 3').waitFor();
  expect(requests).toBeGreaterThan(10);
  expect(requests).toBeLessThan(REQUESTS_PER_MINUTE / 100);
});

it('makes a video from chosen presets', async () => {
  await page.getByLabel('Pick my own').check();
  await page.getByLabel('Search presets').fill('p7');
  await page.getByTitle('Add p7').click();
  await page.getByLabel('Search presets').fill('p');
  await page.getByLabel('Kind of preset').selectOption('B');
  await expect.poll(() => page.getByTitle(/^Add /).count()).toBe(10);
  await page.getByTitle('Add p12').click();
  await make();
  expect(await shown(0)).toEqual(['p7', 'p12', 'p7', 'p12', 'p7']);
});

it('does not load a picture of every preset that flies by', async () => {
  let asked = 0;
  const gif = Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAA=', 'base64');
  await page.route('**/picture/*', (route) => {
    asked += 1;
    return route.fulfill({ contentType: 'image/gif', body: gif });
  });
  await page.route('**/v1/presets?*', (route) => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    const presets = Array.from({ length: 60 }, (_, i) => {
      const id = String(offset + i);
      return { id, name: `n${id}`, category: 'A', thumbnailUrl: `/picture/${id}` };
    });
    return route.fulfill({ json: { total: 9000, presets } });
  });
  await page.getByLabel('Pick my own').check();
  const grid = page.locator('#presets');
  /** How many of those in sight have no picture. */
  const missing = () =>
    grid.evaluate((element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return [...element.querySelectorAll('img')].filter((image) => {
        const at = image.getBoundingClientRect();
        return at.bottom > top && at.top < bottom && image.naturalWidth === 0;
      }).length;
    });
  const shown = () => grid.locator('.preset').count();
  await grid.locator('.preset').first().waitFor();
  await expect.poll(missing).toBe(0);

  const before = asked;
  await grid.evaluate(async (element) => {
    for (let i = 0; i < 50; i++) {
      element.scrollTop = element.scrollHeight;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  expect(await shown()).toBeGreaterThan(500);
  expect(asked - before).toBeLessThan((await shown()) / 4);
  await expect.poll(missing).toBe(0);

  // Someone who looks at each screen of them for a moment gets 200 at once, and then 4 in a second.
  await grid.evaluate((element) => element.scrollTo(0, 0));
  const [stopped, started] = [asked, performance.now()];
  await grid.evaluate(async (element) => {
    for (let i = 0; i < 25; i++) {
      element.scrollTop += element.clientHeight;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });
  const most = 200 + (performance.now() - started) / 250;
  expect(asked - stopped).toBeGreaterThan(150);
  expect(asked - stopped).toBeLessThanOrEqual(most);
});

it('shows more presets while scrolling, shuffles them and adds random ones', async () => {
  const limits: string[] = [];
  // Pages of a few, since the test has only a few presets.
  await page.route('**/v1/presets?*', (route) => {
    const asked = new URL(route.request().url());
    if (asked.searchParams.get('limit') !== '1') asked.searchParams.set('limit', '8');
    limits.push(asked.search);
    return route.continue({ url: asked.href });
  });
  const names = () => page.getByTitle(/^Add /).evaluateAll((all) => all.map((one) => one.title));
  await page.getByLabel('Pick my own').check();
  await expect.poll(async () => (await names()).length).toBeGreaterThanOrEqual(8);
  const grid = page.locator('#presets');
  await expect
    .poll(async () => {
      await grid.evaluate((element) => element.scrollBy(0, 200));
      return (await names()).length;
    })
    .toBe(20);
  const all = await names();
  expect(new Set(all).size).toBe(20);
  expect(limits).toHaveLength(3);
  await page.getByText('20 presets').waitFor();

  await page.getByRole('button', { name: 'Shuffle' }).click();
  await expect.poll(async () => (await names()).slice(0, 8)).not.toEqual(all.slice(0, 8));
  expect(await grid.evaluate((element) => element.scrollTop)).toBe(0);

  await page.getByLabel('Kind of preset').selectOption('B');
  await page.getByText('10 presets').waitFor();
  await page.getByRole('button', { name: 'Add a random one' }).click();
  await page.locator('#picked li').waitFor();
  expect(await page.locator('#picked li').textContent()).toMatch(/^p1\d|^p20/);
});

it('offers songs of ours to those without one', async () => {
  const dir = join(h.dir, 'samples');
  await mkdir(dir);
  const sample = (id: string) => ({ id, title: `Song ${id}`, video: `${id}-1`, presets: [] });
  const list = {
    by: { name: 'A Band', url: 'https://example.com' },
    samples: ['a', 'b'].map(sample),
  };
  await writeFile(join(dir, 'index.json'), JSON.stringify(list));
  for (const id of ['a', 'b']) await writeFile(join(dir, `${id}.mp3`), song.buffer);
  await page.reload();
  await page.getByRole('link', { name: 'A Band' }).waitFor();
  await page.getByRole('button', { name: /^No song at hand/ }).waitFor();
  // The player is given a list of qualities. Nothing is loaded before someone plays it.
  const main = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001f,mp4a.40.2"\n';
  const one = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="b-1-720.mp4"\n#EXTINF:4,\n';
  await writeFile(join(dir, 'b-1.m3u8'), `${main}b-1-720.m3u8\n`);
  await writeFile(join(dir, 'b-1-720.m3u8'), `${one}b-1-720.mp4\n#EXT-X-ENDLIST\n`);
  const asked: string[] = [];
  page.on('request', (request) => asked.push(new URL(request.url()).pathname));
  await page.reload();
  const play = page.getByRole('button', { name: 'Play', exact: true });
  await play.waitFor();
  const parts = () => asked.filter((path) => /^\/samples\/.*(m3u8|mp4)$/.test(path));
  expect(parts()).toEqual([]);
  await page.getByRole('button', { name: 'Song b', exact: true }).click();
  await play.waitFor({ state: 'hidden' });
  await expect.poll(parts).toContain('/samples/b-1-720.mp4');
  // It isn't there, so it says so, and playing tries again.
  await page.getByText("We can't play this right now").waitFor({ timeout: 15_000 });
  const tried = parts().length;
  await play.click();
  await expect.poll(() => parts().length).toBeGreaterThan(tried);
  const use = async () => {
    await button('Use this song').click();
    await page.locator('#file-name', { hasText: 'Song b.mp3' }).waitFor();
    await button('Make the video').click();
    await page.getByRole('heading', { name: 'Song b.mp3, 720p' }).first().waitFor();
  };
  await use();
  await videos().first().locator('video').waitFor();
  await button('Save this account').click();
  await button('Save with a passkey').click();
  await accountMenu().waitFor();
  await use();
  await expect.poll(() => videos().count()).toBe(2);
  // The pictures aren't there in this test.
  problems.splice(0, Infinity, ...problems.filter((problem) => !problem.includes('404')));
});

it('shows how far a video is, and says when it is done', async () => {
  await page.addInitScript(`
    window.told = [];
    window.Notification = class {
      static permission = 'default';
      static async requestPermission() { return (this.permission = 'granted'); }
      constructor(title, { body }) { window.told.push(title + ': ' + body); }
    };
    let isHidden = false;
    Object.defineProperty(document, 'hidden', { get: () => isHidden });
    window.look = (away) => {
      isHidden = away;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  `);
  await page.reload();
  // One pixel.
  const jpeg = Buffer.from(
    String(
      await page.evaluate(`(() => {
      const canvas = document.createElement('canvas');
      return canvas.toDataURL('image/jpeg').split(',')[1];
    })()`),
    ),
    'base64',
  );
  const steps = [30, 60, 90].map((seconds) => ({ seconds, seen: Promise.withResolvers<void>() }));
  h.renderer.during = async ({ onProgress }) => {
    const framePath = join(h.dir, 'frame.jpg');
    await writeFile(framePath, jpeg);
    for (const { seconds, seen } of steps) {
      h.clock.now += 20_000;
      await onProgress?.({ seconds, durationSeconds: 90, framePath });
      await seen.promise;
    }
  };
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  const card = videos().first();
  const bar = card.getByRole('progressbar', { name: 'How much of the video is made' });
  const made = async () => Number(await bar.getAttribute('value'));
  await expect.poll(made).toBeGreaterThan(0.33);
  await card.getByText(/^3\d%\. (About \d+|A few) .* left$/).waitFor();
  await expect.poll(() => page.title()).toMatch(/^3\d% - /);
  await card.locator('.frame img').waitFor();
  // It moves on before the server says anything new.
  const before = await made();
  await expect.poll(made).toBeGreaterThan(before);
  await button("Tell me when it's done").click();
  await card.getByText("We'll tell you").waitFor();
  steps[0]?.seen.resolve();
  await expect.poll(made).toBeGreaterThan(0.66);
  await expect.poll(() => card.locator('.frame img').count()).toBe(1);
  steps[1]?.seen.resolve();
  await card.getByText('Checking the video').waitFor();
  await page.evaluate('look(true)');
  steps[2]?.seen.resolve();
  await card.locator('video').waitFor();
  await expect.poll(() => card.locator('video').getAttribute('poster')).toMatch(/frame\.jpg$/);
  await expect.poll(() => page.evaluate('told')).toEqual([`Your video is done: ${song.name}`]);
  await expect.poll(() => page.title()).toMatch(/^Done - /);
  await page.evaluate('look(false)');
  expect(await page.title()).not.toContain('Done');
});

it.each(['is missing', 'does not play'])('plays a sample in H.264 if HEVC %s', async (what) => {
  const dir = join(h.dir, 'samples');
  await mkdir(dir);
  const samples = [{ id: 'a', title: 'Song a', video: 'a-1', presets: [] }];
  await writeFile(join(dir, 'index.json'), JSON.stringify({ by: { name: 'A Band' }, samples }));
  const list = (codec: string, name: string) =>
    `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="${codec}"\n${name}-720.m3u8\n`;
  await writeFile(join(dir, 'a-1.m3u8'), list('avc1.64001f', 'a-1'));
  if (what === 'does not play') {
    const video = 'a-1-hevc-720.mp4';
    const one = `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="${video}"\n#EXTINF:4,\n${video}\n`;
    await writeFile(join(dir, 'a-1-hevc.m3u8'), list('hvc1.1.6.L93.B0', 'a-1-hevc'));
    await writeFile(join(dir, 'a-1-hevc-720.m3u8'), `${one}#EXT-X-ENDLIST\n`);
    await writeFile(join(dir, video), 'not a video');
  }
  const other = await browser.newPage();
  // Says that it plays HEVC, which it doesn't.
  await other.addInitScript(`
    const isSupported = MediaSource.isTypeSupported.bind(MediaSource);
    MediaSource.isTypeSupported = (type) => type.includes('hvc1') || isSupported(type);
    const info = { supported: true, smooth: true, powerEfficient: true, configuration: {} };
    navigator.mediaCapabilities.decodingInfo = async () => info;
  `);
  const asked: string[] = [];
  other.on('request', (request) => asked.push(new URL(request.url()).pathname));
  await other.goto(url);
  await other.getByRole('button', { name: 'Song a', exact: true }).click();
  await expect.poll(() => asked).toContain('/samples/a-1.m3u8');
  expect(asked.indexOf('/samples/a-1-hevc.m3u8')).toBeLessThan(asked.indexOf('/samples/a-1.m3u8'));
  expect(asked).toContain('/samples/a-1-hevc.m3u8');
  expect(asked.includes('/samples/a-1-hevc-720.mp4')).toBe(what === 'does not play');
  await other.close();
});

it('goes on with the next sample when one ends', async () => {
  const dir = join(h.dir, 'samples');
  await mkdir(dir);
  const samples = ['a', 'b'].map((id) => ({
    id,
    title: `Song ${id}`,
    video: `${id}-1`,
    presets: [],
  }));
  await writeFile(join(dir, 'index.json'), JSON.stringify({ by: { name: 'A Band' }, samples }));
  const asked: string[] = [];
  page.on('request', (request) => asked.push(new URL(request.url()).pathname));
  await page.reload();
  const lists = () => asked.filter((path) => path.endsWith('.m3u8')).length;
  const chosen = () => page.locator('#sample-names [aria-pressed="true"]').textContent();
  const end = () => page.locator('#sample').dispatchEvent('ended');
  await page.getByRole('button', { name: 'Song a', exact: true }).click();
  await expect.poll(lists).toBeGreaterThan(0);
  expect(await chosen()).toBe('Song a');
  await end();
  await expect.poll(chosen).toBe('Song b');
  await expect.poll(() => asked.some((path) => /^\/samples\/b-1.*m3u8$/.test(path))).toBe(true);
  // Nothing follows the last one, so it stays.
  await end();
  expect(await chosen()).toBe('Song b');
  problems.splice(0, Infinity, ...problems.filter((problem) => !problem.includes('404')));
});

it('shows samples and nothing to upload before it opens', async () => {
  const dir = join(h.dir, 'samples');
  await mkdir(dir);
  const samples = [{ id: 'a', title: 'Song a', video: 'a-1', presets: [] }];
  await writeFile(join(dir, 'index.json'), JSON.stringify({ by: { name: 'A Band' }, samples }));
  await writeFile(join(dir, 'a-1.m3u8'), '#EXTM3U');
  const other = await browser.newPage();
  const calls: string[] = [];
  other.on('pageerror', (error) => problems.push(error.message));
  await other.route('**/v1/**', (route) => {
    calls.push(route.request().url());
    return route.abort();
  });
  await other.route(`${url}/`, async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace('<html lang="en">', '<html lang="en" data-soon>');
    return route.fulfill({ response, body });
  });
  await other.goto(url);
  await other.getByRole('button', { name: 'Song a' }).waitFor();
  await expect.poll(() => other.locator('#example-name').textContent()).not.toBe('A preset');
  expect(await other.getByRole('heading', { name: 'Opening soon' }).isVisible()).toBe(true);
  for (const id of ['form', 'open-account', 'use-sample', 'account']) {
    expect([id, await other.locator(`#${id}`).isVisible()]).toEqual([id, false]);
  }
  expect(await other.getByRole('button', { name: 'Play', exact: true }).isVisible()).toBe(true);
  expect(calls).toEqual([]);
  await other.close();
});

it('writes the page in the code of the preset that is playing', async () => {
  const code = page.locator('#stage-code');
  const name = page.locator('#stage-name');
  // Any of the loops, and enough of its equations to cover the page.
  await expect.poll(() => code.textContent()).toMatch(/^[^[]*\w ?= ?[^[]{1000}/);
  const first = await name.textContent();
  await button('Next').click();
  await expect.poll(() => name.textContent()).not.toBe(first);

  await mkdir(join(h.dir, 'A'));
  const program = 'per_frame_1=zoom = 1.01 + bass;\nwarp_1=`shader_body { ret = 0; }\n'.repeat(12);
  await writeFile(join(h.dir, 'A/p7.milk'), `[preset00]\nfDecay=0.98\n${program}`);
  await page.getByLabel('Pick my own').check();
  await page.getByLabel('Search presets').fill('p7');
  await page.getByTitle('Add p7').click();
  await make();
  // The fake renderer doesn't make a video that can play.
  await videos().first().locator('video').dispatchEvent('play');
  await expect.poll(() => name.textContent()).toBe('p7');
  await expect.poll(() => code.textContent()).toMatch(/^zoom = 1\.01 \+ bass; shader_body/);
  expect(await code.textContent()).not.toMatch(/fDecay|warp_1/);

  await button('Delete', true).click();
  expect(await videos().count()).toBe(1);
  await button('Really delete it?').click();
  await expect.poll(() => name.textContent()).not.toBe('p7');
});

it('takes advanced settings, and keeps them for the video in higher quality', async () => {
  const asked: unknown[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/v1/renders') && request.method() === 'POST') {
      asked.push(request.postDataJSON());
    }
  });
  await page.getByText('Advanced settings').click();
  await page.getByLabel('60, from 1 credit').check();
  await button('Make the video, 1 credit').waitFor();
  await page.getByLabel('30', { exact: true }).check();
  await page.getByLabel('Strong').check();
  await page.getByLabel('Fade between visuals for').fill('0.5');
  await make();
  await buy();
  await button('4K, 3 credits').click();
  await expect.poll(() => videos().count()).toBe(2);
  for (const spec of asked) {
    expect(spec).toMatchObject({ reaction: 'strong', transitionSeconds: 0.5 });
  }
  expect(asked).toHaveLength(2);
});

it('explains a missing credit, sells some, then renders in 4K', async () => {
  await make();
  await button('4K, 3 credits').click();
  await page.getByText('This costs 3 credits and you have 0').waitFor();
  await buy();
  await button('4K, 3 credits').click();
  await expect.poll(() => videos().count()).toBe(2);
  await page.getByText('Credits: 2').waitFor();
  expect(await shown(1)).toHaveLength(5);
});

it('checks the credits before it uploads anything', async () => {
  const uploads: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT') uploads.push(request.url());
  });
  await page.locator('#file').setInputFiles(song);
  await page.getByLabel('4K, 3 credits').check();
  await button('Make the video, 3 credits').click();
  await page.getByRole('alert').getByText('This costs 3 credits and you have 0. Buy').waitFor();

  const { apiKey } = await h.service.createAccount('192.0.2.1');
  await page.evaluate(`localStorage.setItem('apiKey', '${apiKey}')`);
  h.service.freeRendersLeft = async () => 0;
  await page.reload();
  await page.getByText('videos left today: 0').waitFor();
  await page.locator('#file').setInputFiles(song);
  await page.getByLabel('720p, free').check();
  await button('Make the video').click();
  await page.getByText('You get 3 free videos a day').waitFor();
  expect(uploads).toEqual([]);
});

it('offers what costs credits only to those who have some when nothing is for sale', async () => {
  await start({ creditsForSale: false });
  await page.getByText('1080p and 4K cost more credits than you have').waitFor();
  expect(await page.getByLabel('4K, 3 credits').isDisabled()).toBe(true);
  expect(await page.locator('#account').textContent()).not.toContain('Credits');
  await page.getByText('Up to 6 minutes, and 200 MB. 3 free videos a day.').waitFor();
  await make();
  expect(await button('4K, 3 credits').isVisible()).toBe(false);

  await start({ creditsForSale: false, startingCredits: 1 });
  // The harness made the first account from this address.
  h.clock.now += 365 * 24 * 60 * 60 * 1000;
  await page.reload();
  await page.getByText('Credits: 1').waitFor();
  await page.getByText('Up to 6 minutes, or 15 with credits').waitFor();
  expect(await page.getByLabel('1080p, 1 credit').isDisabled()).toBe(false);
  await page.getByText('4K costs more credits than you have').waitFor();
  expect(await page.getByLabel('4K, 3 credits').isDisabled()).toBe(true);

  // With the last credit gone, there is nothing left to offer.
  await page.getByLabel('1080p, 1 credit').check();
  await make();
  await button('Delete').waitFor();
  expect(await button(/Replace|1080p|4K/).count()).toBe(0);
  expect(await page.getByText('Untick what').isVisible()).toBe(false);
});

it('leaves out a quality that is not on offer', async () => {
  await start({ startingCredits: 5, maxQuality: '1080p' });
  h.clock.now += 365 * 24 * 60 * 60 * 1000;
  await page.reload();
  await page.getByText('Credits: 5').waitFor();
  expect(await page.getByLabel('1080p, 1 credit').isVisible()).toBe(true);
  expect(await page.locator('[name="quality"][value="4k"]').isVisible()).toBe(false);
  expect(await page.locator('#quality-hint').isVisible()).toBe(false);
  await make();
  await button('1080p, 1 credit').waitFor();
  expect(await button(/4K/).count()).toBe(0);
});

it('says what is different about 4K while only a few are made a day', async () => {
  await start({ startingCredits: 10, limits: { perDayIn4k: 5 } });
  h.clock.now += 365 * 24 * 60 * 60 * 1000;
  await page.reload();
  const in4k = page.locator('[name="quality"][value="4k"]');
  const hint = page.getByText(
    'In 4K, a song can have up to 5 minutes. Save the video within 3 days',
  );
  await page.getByLabel('4K, 3 credits').check();
  await hint.waitFor();
  await page.getByText('Advanced settings').click();
  await page.getByLabel('60').check();
  await page.getByText('4K, only at 30 frames per second').waitFor();
  expect(await in4k.isDisabled()).toBe(true);
  expect(await hint.isVisible()).toBe(false);

  // A smooth one can still be had in 4K, at the rate that there is.
  await page.getByLabel('1080p, 1 credit').check();
  await make();
  await button('4K at 30 frames per second, 3 credits').click();
  await expect.poll(() => videos().count()).toBe(2);
  await expect.poll(() => h.rendered.at(-1)?.input.spec).toMatchObject({ quality: '4k', fps: 30 });
  await page.getByText('Credits: 6').waitFor();

  // Nobody has to find out after they have sent it.
  h.renderer.durationSeconds = 301;
  await page.getByLabel('30', { exact: true }).check();
  await page.getByLabel('1080p, 1 credit').check();
  await make();
  await videos().first().getByRole('button', { name: 'Delete' }).waitFor();
  expect(await videos().count()).toBe(3);
  expect(await videos().first().getByRole('button', { name: /^4K/ }).count()).toBe(0);
  expect(await videos().last().getByRole('button', { name: /^4K/ }).count()).toBe(1);
});

it('offers no retry of a quality that is gone', async () => {
  await start({ startingCredits: 10 });
  h.clock.now += 365 * 24 * 60 * 60 * 1000;
  await page.reload();
  await page.getByLabel('4K, 3 credits').check();
  await make();
  await button('Replace all visuals, 3 credits').waitFor();
  Object.assign(h.service, { qualities: ['720p', '1080p'] });
  await page.reload();
  await button('Delete').waitFor();
  expect(await button(/Replace/).count()).toBe(0);
  expect(await page.getByText('Untick what').isVisible()).toBe(false);
  expect(
    await page
      .getByLabel(/^Keep /)
      .first()
      .isVisible(),
  ).toBe(false);
});

const html = { contentType: 'text/html', body: '<h1>Service Unavailable</h1>' };
const off = { 'lambda-web-error-type': 'Platform.EndpointDisabled' };
it.each([
  [
    'that it is off',
    { status: 503, headers: off, ...html },
    /taking a break. Try again after \d+:10/,
  ],
  ['that it crashed', { status: 503, ...html }, /went wrong on our side/],
  [
    'with JSON of its own',
    { status: 502, json: { message: 'Bad Gateway' } },
    /went wrong on our side/,
  ],
  ['with a refusal', { status: 403, json: { Message: null } }, /can't take that right now/],
])('has words of its own when Amazon answers %s', async (_, answer, words) => {
  await page.route('**/v1/**', (route) => route.fulfill(answer));
  await page.reload();
  const message = page.locator('#message');
  await expect.poll(() => message.textContent()).toMatch(words);
  await page.setInputFiles('#file', song);
  await page.locator('#submit').click();
  await expect.poll(() => message.textContent()).toMatch(words);
  await page.unroute('**/v1/**');
  await page.locator('#submit').click();
  await page.locator('.video').waitFor();
});

it('says that a quality is gone if the page could not know before', async () => {
  await start({ maxQuality: '1080p' });
  await page.route('**/v1/offer', (route) => route.abort());
  await page.reload();
  await page.locator('[name="quality"][value="4k"]').check();
  await page.unroute('**/v1/offer');
  await page.setInputFiles('#file', song);
  await page.locator('#submit').click();
  await page.getByText('4k is not on offer at the moment. Choose another quality').waitFor();
  expect(await page.locator('[name="quality"][value="4k"]').isVisible()).toBe(false);
  expect(await page.locator('[name="quality"][value="720p"]').isChecked()).toBe(true);
});

it('offers to choose another file when this one is too big, too long or not a song', async () => {
  await page.getByText('Up to 6 minutes, or 15 with credits').waitFor();
  await page.evaluate(`(() => {
    const files = new DataTransfer();
    const file = new File(['song'], 'big.wav');
    Object.defineProperty(File.prototype, 'size', { configurable: true, get: () => 201 * 1024 * 1024 });
    files.items.add(file);
    document.getElementById('file').files = files.files;
    document.getElementById('file').dispatchEvent(new Event('change'));
    delete File.prototype.size;
  })()`);
  await page.getByText('big.wav is too big. Choose another file, of up to 200 MB').waitFor();
  await page.getByText('Choose a song, or drop it here').waitFor();

  h.renderer.beforeDecoding = () => {
    throw new RenderError('audio_too_long', 'too long');
  };
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await page.getByText('It can be up to 6 minutes, or 15 with credits').waitFor();
  expect(await button('Try other visuals').count()).toBe(0);
  const chooser = page.waitForEvent('filechooser');
  await button('Choose another file').click();
  await chooser;
});

/** Silence, in a format every browser can read. */
function wav(seconds: number) {
  const rate = 8000;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + rate * seconds, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(rate * seconds, 40);
  return Buffer.concat([header, Buffer.alloc(rate * seconds, 128)]);
}

it('refuses a song that is too long before it uploads it', async () => {
  const uploads: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT') uploads.push(request.url());
  });
  const long = { name: 'long.wav', mimeType: 'audio/wav', buffer: wav(400) };
  await page.locator('#file').setInputFiles(long);
  await button('Make the video').click();
  await page.getByText('long.wav is 6:40 long. Choose a song of up to 6 minutes, or 15').waitFor();
  expect(uploads).toEqual([]);

  await buy();
  await page.locator('#file').setInputFiles(long);
  await page.getByLabel('1080p, 1 credit').check();
  await button('Make the video').click();
  await videos().first().locator('video').waitFor();
  expect(uploads).toHaveLength(1);
});

it('checks the size of a file that was chosen before the page knew the limit', async () => {
  const held = Promise.withResolvers<void>();
  await page.route('**/v1/offer', async (route) => {
    await held.promise;
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), maxUploadBytes: 3 } });
  });
  await page.reload();
  await page.locator('#file').setInputFiles(song);
  held.resolve();
  await button('Make the video').click();
  await page.getByText('is too big. Choose another file').waitFor();
});

it('lets the keyboard pass the presets with one Tab, and move between them with arrows', async () => {
  await page.getByLabel('Pick my own').check();
  await page.getByTitle('Add p19').waitFor();
  const shuffled = await page.getByTitle(/^Add /).evaluateAll((all) => all.map((one) => one.title));
  const focused = () => page.evaluate('document.activeElement.title');
  await page.getByRole('button', { name: 'Add a random one' }).focus();
  await page.keyboard.press('Tab');
  expect(await focused()).toBe(shuffled[0]);
  await page.keyboard.press('ArrowRight');
  expect(await focused()).toBe(shuffled[1]);
  // Three in a row.
  await page.keyboard.press('ArrowDown');
  expect(await focused()).toBe(shuffled[4]);
  await page.keyboard.press('Enter');
  const name = shuffled[4]?.replace('Add ', '');
  await page.getByRole('button', { name: `Remove ${name}`, exact: true }).waitFor();
  await page.keyboard.press('Tab');
  expect(await page.evaluate('document.activeElement.id')).toBe('seconds');
  await page.keyboard.press('Shift+Tab');
  expect(await focused()).toBe(shuffled[4]);
});

it('goes back when a video is started over, and says when nothing is made', async () => {
  let isPaused = false;
  await start({ isPaused: async () => isPaused });
  const [far, again, over] = [1, 2, 3].map(() => Promise.withResolvers<void>());
  h.renderer.during = async ({ onProgress }) => {
    const report = (seconds: number) => {
      h.clock.now += 20_000;
      return onProgress?.({ seconds, durationSeconds: 90, framePath: '/nothing' });
    };
    await report(80);
    await far?.promise;
    // The page never hears that there was nothing in between.
    await report(20);
    await again?.promise;
    isPaused = true;
    h.clock.now += 20_000;
    await over?.promise;
  };
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  const bar = page.getByRole('progressbar', { name: 'How much of the video is made' });
  const made = async () => Number(await bar.getAttribute('value'));
  await expect.poll(made).toBeGreaterThan(0.88);
  far?.resolve();
  await expect.poll(made).toBeLessThan(0.5);
  again?.resolve();
  await page.getByText("We're taking a break").waitFor();
  over?.resolve();
  await videos().first().locator('video').waitFor();
});

it('says how long it will take while it waits, and shows it on a phone', async () => {
  await page.setViewportSize({ width: 375, height: 700 });
  h.store.claimRender = async () => undefined;
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await page.getByText('You can close this page').waitFor();
  await page.getByText(/^Up next\. Done in about \d min$/).waitFor();
  const inView = await page.evaluate(
    "document.querySelector('.video').getBoundingClientRect().bottom <= innerHeight",
  );
  expect(inView).toBe(true);
});

it('shows an example, which only moves for those who like that', async () => {
  const example = page.locator('#example');
  const playing = () =>
    example.evaluate((video) => !(video as unknown as { paused: boolean }).paused);
  await expect.poll(playing).toBe(true);
  await button('Pause').click();
  expect(await playing()).toBe(false);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const loaded: string[] = [];
  page.on('request', (request) => loaded.push(request.url()));
  await page.reload();
  await expect.poll(() => example.getAttribute('poster')).toMatch(/jpg$/);
  await page.getByText('videos left today').waitFor();
  expect(await playing()).toBe(false);
  expect(loaded.filter((address) => address.endsWith('.mp4'))).toEqual([]);
  await button('Play').click();
  await expect.poll(playing).toBe(true);
});

it('asks for a song first, and fits on a phone', async () => {
  await page.setViewportSize({ width: 360, height: 700 });
  await button('Make the video').click();
  await page.getByText('Choose a song first').waitFor();
  const width = await page.evaluate('document.documentElement.scrollWidth');
  expect(width).toBeLessThanOrEqual(360);
});

it('links to the terms, which fit on a phone and say where to write', async () => {
  await page.setViewportSize({ width: 360, height: 700 });
  await page.getByRole('link', { name: 'Terms, privacy and copyright' }).click();
  await page.getByRole('heading', { name: 'Copyright complaints' }).waitFor();
  const contact = page.getByRole('link', { name: 'contact@trackmelt.com' }).first();
  expect(await contact.getAttribute('href')).toBe('mailto:contact@trackmelt.com');
  const width = await page.evaluate('document.documentElement.scrollWidth');
  expect(width).toBeLessThanOrEqual(360);
  await page.getByRole('link', { name: 'Trackmelt', exact: true }).click();
  await page.locator('#file').waitFor();
});

it('saves the video for YouTube, and has a title and a description for it', async () => {
  await page.setViewportSize({ width: 360, height: 700 });
  await page
    .context()
    .route('https://www.youtube.com/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: 'YouTube' }),
    );
  await make();
  await videos().first().getByText('Put it on YouTube or download it to keep it').waitFor();
  const card = videos().first();
  expect(await card.getByLabel('Title', { exact: true }).isVisible()).toBe(false);
  const [opened, saved] = await Promise.all([
    page.context().waitForEvent('page'),
    page.waitForEvent('download'),
    card.getByRole('link', { name: 'Upload to YouTube' }).click(),
  ]);
  expect(opened.url()).toBe('https://www.youtube.com/upload');
  expect(saved.suggestedFilename()).toMatch(/\.mp4$/);
  await opened.close();
  // YouTube takes no angle brackets.
  expect(await card.getByLabel('Title', { exact: true }).inputValue()).toBe('my bsong/b');
  const description = await card.getByLabel('Description', { exact: true }).inputValue();
  for (const name of await shown(0)) expect(description).toContain(name);
  expect(description).toContain(`projectM on ${url} (${await card.getAttribute('id')})`);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await button('Copy the title').click();
  await card.getByText('Copied').waitFor();
  expect(await page.evaluate('navigator.clipboard.readText()')).toBe('my bsong/b');
  const width = await page.evaluate('document.documentElement.scrollWidth');
  expect(width).toBeLessThanOrEqual(360);
});

it('breaks a long preset name on a phone', async () => {
  await page.setViewportSize({ width: 360, height: 700 });
  // Page and name in one go, since the next example changes it.
  const right = await page.evaluate(`(() => {
    document.querySelector('#example-name').textContent = 'long_'.repeat(20);
    return document.querySelector('.example').getBoundingClientRect().right;
  })()`);
  expect(right).toBeLessThanOrEqual(360);
});

it('turns the keys it used to keep into a session, without losing a video', async () => {
  const accounts = await inOrder([1, 2], () => h.service.createAccount('192.0.2.1'));
  for (const { account } of accounts) {
    const uploadId = await h.upload(account);
    const spec = { quality: '720p', fps: 30, presetSeconds: 30 } as const;
    const selection = { mode: 'random', filter: {} } as const;
    await h.service.createRender({ account, ip: 'x' }, { uploadId, spec, selection });
  }
  const [current, earlier] = accounts.map(({ apiKey }) => apiKey);
  await page.evaluate(`localStorage.setItem('apiKey', '${current}');
    localStorage.setItem('oldKeys', '["${earlier}", "pm_unknown"]')`);
  const keys = async () =>
    JSON.parse(String(await page.evaluate("localStorage.getItem('oldKeys')")));
  await page.reload();
  await expect.poll(() => videos().count()).toBe(1);
  expect((await h.service.authenticate(String(earlier))).id).toBe(accounts[1]?.account.id);
  expect(await keys()).toEqual([earlier, 'pm_unknown']);
  // Moving has a price, so it waits for a click.
  await page.getByText('Free credits stay behind, and its key for scripts stops working').waitFor();
  await button('Move it here').click();
  await expect.poll(() => videos().count()).toBe(2);
  expect(await page.locator('#earlier').isVisible()).toBe(false);
  // Could be our mistake, so it stays.
  expect(await keys()).toEqual(['pm_unknown']);
  expect(await page.evaluate("localStorage.getItem('apiKey')")).toBeNull();
  await page.reload();
  await expect.poll(() => videos().count()).toBe(2);
  expect((await h.service.authenticate(String(current))).id).toBe(accounts[0]?.account.id);
});

it('takes a key that someone wrote down', async () => {
  const { account, apiKey } = await h.service.createAccount('192.0.2.1');
  const use = async (key: string) => {
    await page.getByLabel('A key you saved').fill(key);
    await button('Use it').click();
  };
  await page.getByText('For scripts and agents').click();
  await use('pm_unknown');
  await page.getByText('We do not know this key').waitFor();
  await use(apiKey);
  await button('Revoke the key').waitFor();
  expect((await h.service.authenticate(apiKey)).id).toBe(account.id);

  await button('Sign in').click();
  await button('New here? Create a passkey').click();
  await button('Done').click();
  await accountMenu().click();
  await button('Sign out', true).click();
  await button('Sign in').waitFor();
  await use(apiKey);
  await page.getByText('has a sign-in. Sign in to it instead').waitFor();
});

it('keeps the key of an account that someone has saved elsewhere', async () => {
  const { account, apiKey } = await h.service.createAccount('192.0.2.1');
  await h.store.addIdentity('google', 'someone', account.id, 1);
  await page.evaluate(`localStorage.setItem('apiKey', '${apiKey}')`);
  await page.reload();
  await page.getByText('Sign in to get to the account you have saved').waitFor();
  expect(await page.evaluate("localStorage.getItem('oldKeys')")).toBe(JSON.stringify([apiKey]));
});

it('asks who it is before permanent changes, and then goes on', async () => {
  await button('Sign in').click();
  await button('New here? Create a passkey').click();
  await accountMenu().click();
  await button('Sign out', true).waitFor();
  h.clock.now += 11 * 60 * 1000;
  const signIns: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/v1/session/sign-in')) signIns.push(request.url());
  });
  await button('Close').click();
  await page.getByText('For scripts and agents').click();
  await button('Create a key').click();
  await page.getByText('Copy it now').waitFor();
  expect(signIns).toHaveLength(1);
  await button('Revoke the key').click();
  await button('Create a key').waitFor();

  h.clock.now += 11 * 60 * 1000;
  const id = (await h.store.signIns(String(await accountId())))[0]?.id ?? '';
  await accountMenu().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Delete everything' }).click();
  await dialog.getByRole('button', { name: 'Really delete' }).click();
  await button('Sign in', true).waitFor();
  expect(signIns).toHaveLength(2);
  expect(await h.store.passkey(id)).toBeUndefined();
});

it('does not change an account that another tab has opened since', async () => {
  await make();
  const id = String(await accountId());
  const saved = await h.service.createAccount('192.0.2.1');
  const token = (await h.signIn.exchangeKeys(undefined, [saved.apiKey])).token ?? '';
  // Nobody tells the page.
  await page.context().addCookies([{ name: 'session', value: token, url }]);
  await page.getByText('Your data').click();
  const footer = page.locator('footer');
  await footer.getByRole('button', { name: 'Delete everything' }).click();
  await footer.getByRole('button', { name: 'Really delete' }).click();
  await page.getByText('Another account is open in this browser now').waitFor();
  // Now it shows that one.
  await expect.poll(() => videos().count()).toBe(0);
  expect([await h.store.isClosed(id), await h.store.isClosed(saved.account.id)]).toEqual([
    false,
    false,
  ]);
});

it('does not move an older account into one that it does not show', async () => {
  const [shown, old, other] = await inOrder([1, 2, 3], () => h.service.createAccount('192.0.2.1'));
  if (!shown || !old || !other) throw new Error('No accounts');
  const open = async (key: string) => {
    const value = (await h.signIn.exchangeKeys(undefined, [key])).token ?? '';
    await page.context().addCookies([{ name: 'session', value, url }]);
  };
  await open(shown.apiKey);
  await page.evaluate(`localStorage.setItem('oldKeys', '["${old.apiKey}"]')`);
  await page.reload();
  await page.locator('#earlier').waitFor();
  await open(other.apiKey);
  await page.locator('#move-earlier').click();
  await page.getByText('Another account is open in this browser now').waitFor();
  expect(await h.store.isClosed(old.account.id)).toBe(false);
  // Now it shows that one, and the key is still there.
  await page.locator('#move-earlier').click();
  await expect.poll(async () => h.store.currentAccount(old.account.id)).toBe(other.account.id);
  // It is done once it has asked again which account is open.
  await page.locator('#move-earlier:enabled').waitFor({ state: 'attached' });

  // The same goes for a key that someone enters.
  const written = await h.service.createAccount('192.0.2.1');
  await open(shown.apiKey);
  await page.getByText('For scripts and agents').click();
  await page.getByLabel('A key you saved').fill(written.apiKey);
  await button('Use it').click();
  await page.getByText('Another account is open in this browser now').waitFor();
  expect(await h.store.isClosed(written.account.id)).toBe(false);
});

it('keeps the old key when someone does not confirm a new one', async () => {
  await make();
  await page.getByText('For scripts and agents').click();
  await button('Create a key').click();
  await page.getByText('Copy it now').waitFor();
  const old = await page.locator('#key').inputValue();
  await button('Save this account').click();
  await button('Save with a passkey').click();
  await button('Replace key').waitFor();
  h.clock.now += 11 * 60 * 1000;
  await page.evaluate(
    "navigator.credentials.get = () => Promise.reject(new DOMException('', 'NotAllowedError'))",
  );
  await button('Replace key').click();
  await page.getByText('No passkey was used').waitFor();
  expect((await h.service.authenticate(old)).id).toBe(await accountId());

  // The answer gets lost.
  h.clock.now -= 11 * 60 * 1000;
  await page.route('**/v1/session/key?replace=true', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await button('Replace key').click();
  await page.getByText('the old key may have stopped working').waitFor();
  await expect(h.service.authenticate(old)).rejects.toThrow('Unknown');
  await page.unroute('**/v1/session/key?replace=true');
  await button('Replace key').click();
  await page.getByText('The old key has stopped working').waitFor();
  const key = await page.locator('#dialog-key').inputValue();
  expect((await h.service.authenticate(key)).id).toBe(await accountId());
});

it('says that older accounts stay when another tab opens one during the deletion', async () => {
  const [shown, old, other] = await inOrder([1, 2, 3], () => h.service.createAccount('192.0.2.1'));
  if (!shown || !old || !other) throw new Error('No accounts');
  await page.evaluate(`localStorage.setItem('apiKey', '${shown.apiKey}');
    localStorage.setItem('oldKeys', '["${old.apiKey}"]')`);
  await page.reload();
  await page.locator('#earlier').waitFor();
  await page.route('**/v1/session/exchange', async (route) => {
    const value = (await h.signIn.exchangeKeys(undefined, [other.apiKey])).token ?? '';
    await page.context().addCookies([{ name: 'session', value, url }]);
    await route.continue({ headers: { ...route.request().headers(), cookie: `session=${value}` } });
  });
  await page.getByText('Your data').click();
  const footer = page.locator('footer');
  await footer.getByRole('button', { name: 'Delete everything' }).click();
  await footer.getByRole('button', { name: 'Really delete' }).click();
  await page.getByText('but the older ones were not').waitFor();
  const closed = await inOrder([shown, old, other], ({ account }) => h.store.isClosed(account.id));
  expect(closed).toEqual([true, false, false]);
  expect(await page.locator('#earlier').isVisible()).toBe(true);
});

it('forgets what someone went to Google for when they come back without it', async () => {
  const left = "sessionStorage.getItem('left')";
  const leave = () => page.evaluate("sessionStorage.setItem('left', '{}')");
  await leave();
  await page.reload();
  await expect.poll(() => page.evaluate(left)).toBeNull();
  await leave();
  // The browser shows the page as it was, without loading it again.
  await page.evaluate("dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))");
  expect(await page.evaluate(left)).toBeNull();
});

it('deletes what older keys lead to as well', async () => {
  const [one, two] = await inOrder([1, 2], () => h.service.createAccount('192.0.2.1'));
  if (!one || !two) throw new Error('No accounts');
  await page.evaluate(`localStorage.setItem('apiKey', '${one.apiKey}');
    localStorage.setItem('oldKeys', '["${two.apiKey}"]')`);
  await page.reload();
  await page.locator('#earlier').waitFor();
  await page.getByText('Your data').click();
  const footer = page.locator('footer');
  await footer.getByRole('button', { name: 'Delete everything' }).click();
  await footer.getByRole('button', { name: 'Really delete' }).click();
  await expect.poll(async () => h.store.isClosed(two.account.id)).toBe(true);
  expect(await h.store.isClosed(one.account.id)).toBe(true);
  await expect.poll(accountId).toBeUndefined();
});

it('offers another key when an account that has one is saved, and then goes on to buy', async () => {
  await make();
  await page.getByText('For scripts and agents').click();
  await button('Create a key').click();
  await page.getByText('Copy it now').waitFor();
  const old = await page.locator('#key').inputValue();
  await button('Buy credits').click();
  await button('Save with a passkey').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('can still spend the credits').waitFor();
  expect(page.url()).toBe(`${url}/`);
  await button('Replace key').click();
  await dialog.getByText('The old key has stopped working').waitFor();
  const key = await page.locator('#dialog-key').inputValue();
  expect((await h.service.authenticate(key)).id).toBe(await accountId());
  await expect(h.service.authenticate(old)).rejects.toThrow('Unknown');
  await button('Go on to payment').click();
  await button('Pay', true).click();
  await page.getByText('Credits: 5').waitFor();
});

it('changes nothing when the passkey turns out to be for another account', async () => {
  const other = await visit();
  await other.page.getByRole('button', { name: 'Sign in' }).click();
  await other.page.getByRole('button', { name: 'New here? Create a passkey' }).click();
  await accountMenu(other.page).waitFor();
  await button('Sign in').click();
  await button('New here? Create a passkey').click();
  await accountMenu().click();
  const id = String(await accountId());
  const { cdp, authenticatorId } = device;
  await cdp.send('WebAuthn.clearCredentials', { authenticatorId });
  await sync(other.device, device);
  h.clock.now += 11 * 60 * 1000;
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Delete everything' }).click();
  await dialog.getByRole('button', { name: 'Really delete' }).click();
  await page.getByText('That passkey is for another account').waitFor();
  expect(await accountId()).not.toBe(id);
  expect([await h.store.isClosed(id), await h.store.isClosed(String(await accountId()))]).toEqual([
    false,
    false,
  ]);
});

it('does not lose an account that another tab makes during a sign-in', async () => {
  const other = await page.context().newPage();
  other.setDefaultTimeout(8000);
  await other.goto(url);
  await other.getByText('videos left today: 3').waitFor();
  // The answer with a cookie for the sign-in takes longer than making the account.
  const held = Promise.withResolvers<void>();
  await page.route('**/v1/session/sign-in/options', async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), cookie: '' } });
    await held.promise;
    await route.fulfill({ response });
  });
  const asking = page.waitForRequest('**/v1/session/sign-in/options');
  await button('Sign in').click();
  await button('Sign in with a passkey').click();
  await asking;
  await other.locator('#file').setInputFiles(song);
  await other.getByRole('button', { name: 'Make the video' }).click();
  await other.waitForTimeout(700);
  held.resolve();
  await other.locator('.video video').waitFor();
  await other.reload();
  await other.locator('.video video').waitFor();
});

it('says what a lost passkey means, and signs out everywhere', async () => {
  await button('Sign in').click();
  await button('New here? Create a passkey').click();
  await accountMenu().click();
  await page.getByText('If you lose this passkey, nobody can get you back in').waitFor();
  const own = page;
  const other = await visit();
  await sync(device, other.device);
  page = other.page;
  await button('Sign in').click();
  await button('Sign in with a passkey').click();
  await accountMenu().waitFor();
  await own.getByRole('button', { name: 'Sign out everywhere' }).click();
  await own.getByRole('button', { name: 'Sign in' }).waitFor();
  await page.reload();
  await button('Sign in').waitFor();
});

it('says where the credits went when another tab changed the account during a payment', async () => {
  // Someone with an account of their own, and a passkey for another one.
  await button('Sign in').click();
  await button('New here? Create a passkey').click();
  await accountMenu().click();
  await button('Sign out', true).click();
  const { cdp, authenticatorId } = device;
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  await cdp.send('WebAuthn.clearCredentials', { authenticatorId });
  await button('Buy credits').click();
  await button('Save with a passkey').click();
  await button('Pay').waitFor();
  const buyer = await page.evaluate("fetch('/v1/account').then((r) => r.json())");

  const other = await page.context().newPage();
  const theirs = await other.context().newCDPSession(other);
  await theirs.send('WebAuthn.enable');
  const options = {
    ...({ protocol: 'ctap2', transport: 'internal', hasResidentKey: true } as const),
    ...{ hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  };
  const added = await theirs.send('WebAuthn.addVirtualAuthenticator', { options });
  for (const credential of credentials) {
    await theirs.send('WebAuthn.addCredential', { ...added, credential });
  }
  await other.goto(url);
  await accountMenu(other).click();
  await other.getByRole('button', { name: 'Sign out', exact: true }).click();
  await other.getByRole('button', { name: 'Sign in' }).click();
  await other.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await accountMenu(other).waitFor();

  await page.bringToFront();
  await button('Pay', true).click();
  await page.getByText('The credits went to the account that you bought them with').waitFor();
  expect(await page.getByText('show up above').isVisible()).toBe(false);
  await page.getByText('Credits: 0').waitFor();
  expect((await h.store.account((buyer as { id: string }).id))?.credits).toBe(5);
});

it('says that credits show up when the account has moved into another during a payment', async () => {
  await page.route('**/v1/session/passkeys/options', (route) => route.abort());
  await make();
  const { id } = (await page.evaluate("fetch('/v1/account').then((r) => r.json())")) as {
    id: string;
  };
  await page.unroute('**/v1/session/passkeys/options');
  const other = await visit();
  await other.page.getByRole('button', { name: 'Sign in' }).click();
  await other.page.getByRole('button', { name: 'New here? Create a passkey' }).click();
  await accountMenu(other.page).waitFor();
  await sync(other.device, device);
  await button('Sign in').click();
  await button('Sign in with a passkey').click();
  await accountMenu().waitFor();
  await page.goto(`${url}/?paid=${id}`);
  await page.getByText('The credits show up above').waitFor();
});

it('saves an account with a passkey, signs out and in again', async () => {
  await page.getByText('videos left today: 3').waitFor();
  const save = button('Save this account');
  expect(await save.isVisible()).toBe(false);
  await make();
  await save.click();
  await button('Save with a passkey').click();
  await accountMenu().waitFor();
  expect(await save.isVisible()).toBe(false);

  await accountMenu().click();
  expect(await button(/^Remove Passkey/).isVisible()).toBe(false);
  await button('Add another passkey').click();
  await page.getByText('This device has a passkey for this account already').waitFor();
  await button('Sign out', true).click();
  await expect.poll(() => videos().count()).toBe(0);
  await page.getByText('videos left today: 3').waitFor();

  await button('Sign in').click();
  await button('Sign in with a passkey').click();
  await expect.poll(() => videos().count()).toBe(1);
  await accountMenu().waitFor();
  await page.reload();
  await expect.poll(() => videos().count()).toBe(1);
  expect(await page.evaluate('document.cookie')).toBe('');
});

it('brings along what another browser had when someone signs in there', async () => {
  await make();
  await buy();
  const own = page;
  const other = await visit();
  await sync(device, other.device);
  page = other.page;
  await make();
  await button('Sign in').click();
  await page.getByText('the credits you bought move there').waitFor();
  await button('Sign in with a passkey').click();
  await expect.poll(() => videos().count()).toBe(2);
  await page.getByText('Credits: 5').waitFor();
  // The names of files never leave the browser they were chosen in.
  expect((await page.locator('.video h3').allTextContents()).sort()).toEqual([
    'Song, 720p',
    'my <b>song</b>.mp3, 720p',
  ]);
  await videos().first().locator('video').waitFor();
  await own.reload();
  await expect.poll(() => own.locator('.video').count()).toBe(2);
});

it('stays usable when someone cancels, or signs in without having a passkey', async () => {
  await button('Sign in').click();
  await device.cdp.send('WebAuthn.setUserVerified', {
    ...{ authenticatorId: device.authenticatorId, isUserVerified: false },
  });
  await button('New here? Create a passkey').click();
  await page.getByText('No passkey was used. You can try again').waitFor();
  await device.cdp.send('WebAuthn.setUserVerified', {
    ...{ authenticatorId: device.authenticatorId, isUserVerified: true },
  });
  await button('New here? Create a passkey').click();
  await accountMenu().waitFor();
});

it('signs in with Google if that is set up, and says when it did not work', async () => {
  await button('Sign in').waitFor();
  expect(await button('Continue with Google').count()).toBe(0);
  const provider = await fakeProvider(`${url}/v1/session/google/callback`);
  try {
    await start({ creditsForSale: true, google: provider.google });
    await make();
    await button('Save this account').click();
    await button('Continue with Google').click();
    await accountMenu().click();
    await page.getByRole('listitem').getByText('Google').waitFor();
    expect(await button('Connect Google').isVisible()).toBe(false);
    await button('Add another passkey').click();
    await button('Remove Google').click();
    await expect.poll(() => button(/^Remove/).count()).toBe(0);
    await button('Connect Google').click();
    await accountMenu().click();
    await button('Sign out', true).click();

    // An old session has to be confirmed, which Google can do as well.
    await button('Sign in').click();
    await button('Continue with Google').click();
    await accountMenu().click();
    await button('Remove Passkey').click();
    await expect.poll(() => button(/^Remove/).count()).toBe(0);
    await button('Close').click();
    h.clock.now += 11 * 60 * 1000;
    await page.getByText('For scripts and agents').click();
    await button('Create a key').click();
    await page.getByText('Now repeat what you wanted to do').waitFor();
    await button('Close').click();
    await page.getByText('For scripts and agents').click();
    await button('Create a key').click();
    await page.getByText('Copy it now').waitFor();
    await button('Revoke the key').click();
    await accountMenu().click();
    await button('Sign out', true).click();

    provider.wrongKey = true;
    await button('Sign in').click();
    await button('Continue with Google').click();
    await page.getByText('Signing in with Google did not work').waitFor();
    expect(page.url()).toBe(`${url}/`);
    provider.wrongKey = false;
    await button('Sign in').click();
    await button('Continue with Google').click();
    await expect.poll(() => videos().count()).toBe(1);
  } finally {
    await provider.close();
  }
});

it('tells other tabs about Google, and goes on with what it was for', async () => {
  const provider = await fakeProvider(`${url}/v1/session/google/callback`);
  try {
    await start({ creditsForSale: true, google: provider.google });
    await make();
    await page.getByText('For scripts and agents').click();
    await button('Create a key').click();
    await page.getByText('Copy it now').waitFor();
    const other = await page.context().newPage();
    other.setDefaultTimeout(8000);
    await other.goto(url);
    await other.locator('.video video').waitFor();
    await button('Buy credits').click();
    await button('Continue with Google').click();
    await page.getByText('can still spend the credits').waitFor();
    expect(page.url()).toBe(`${url}/`);
    await accountMenu(other).waitFor();
    await button('Go on to payment').click();
    await button('Pay', true).click();
    await page.getByText('Credits: 5').waitFor();
    await page.goto(url);

    // Someone new goes straight on.
    provider.subject = 'someone else';
    await accountMenu().click();
    await button('Sign out', true).click();
    await button('Buy credits').click();
    await button('Continue with Google').click();
    await button('Pay', true).click();
    await page.getByText('Credits: 5').waitFor();
  } finally {
    await provider.close();
  }
});

/** Makes a video and buys credits where nobody can sign in, and expects the page to say why. */
async function goWithout(reason: string) {
  await make();
  expect(await button(/Save|passkey/).count()).toBe(0);
  await button('Sign in').click();
  await page.getByRole('dialog').getByText(reason).waitFor();
  expect(await button(/passkey|Google/).count()).toBe(0);
  await button('Close').click();
  await button('Buy credits').click();
  await page.getByText('Your credits will only be in this browser').waitFor();
  await button('Buy without saving').click();
  await button('Pay', true).click();
  await page.getByText('Credits: 5').waitFor();
}

it('works without signing in when the browser has no passkeys', async () => {
  await page.addInitScript('delete window.PublicKeyCredential');
  await page.reload();
  await goWithout('This browser has no passkeys');
  await button('Buy credits').click();
  await page.getByText('If it forgets you, they are gone').waitFor();
});

it('works without signing in on a plain http address', async () => {
  url = `http://${PLAIN_HOST}:${port}`;
  await start({ creditsForSale: true });
  expect(await page.evaluate('isSecureContext')).toBe(false);
  await goWithout('Passkeys need an address that starts with https://');
  await page.getByText('For scripts and agents').click();
  await button('Create a key').click();
  await page.getByText('Copy it now').waitFor();
  await button('Copy', true).click();
  await page.getByText('Copy the selected text yourself').waitFor();
});

it('makes a key for scripts, shows it once and revokes it', async () => {
  await page.getByText('For scripts and agents').click();
  await button('Create a key').click();
  await page.getByText('Copy it now').waitFor();
  const key = await page.locator('#key').inputValue();
  expect(await h.service.authenticate(key)).toMatchObject({ credits: 0 });
  await page.reload();
  await page.getByText('For scripts and agents').click();
  await page.getByText('This account has a key. If you lost it').waitFor();
  expect(await page.locator('#key').isVisible()).toBe(false);
  await button('Revoke the key').click();
  await button('Create a key').waitFor();
  await expect(h.service.authenticate(key)).rejects.toThrow('Unknown API key');
});

it('makes an account only when someone makes a video', async () => {
  await page.getByLabel('A', { exact: true }).waitFor();
  await page.getByText('videos left today: 3').waitFor();
  // The harness has one already.
  const accounts = async () => h.store.accountsSince('192.0.2.1', 0);
  expect(await accounts()).toBe(1);
  await make();
  expect(await accounts()).toBe(2);
});

/** Lets the next request through to the service, and loses the answer. */
async function loseAnswer(path: string) {
  await page.route(
    `${url}${path}`,
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
}

it('pays once when the answer gets lost, for a new video and for a retry', async () => {
  await buy();
  let uploads = 0;
  page.on('request', (request) => {
    if (request.method() === 'PUT') uploads++;
  });
  // The second click has to work although fewer than 3 are left.
  await page.getByLabel('4K, 3 credits').check();
  await page.locator('#file').setInputFiles(song);
  await loseAnswer('/v1/renders');
  await button('Make the video').click();
  await page.getByText('We got no answer').waitFor();
  await button('Make the video').click();
  await videos().first().locator('video').waitFor();
  await page.getByText('Credits: 2').waitFor();
  expect(uploads).toBe(1);

  // That was answered, so this is a new one.
  await page.getByLabel('1080p, 1 credit').check();
  await button('Make the video, 1 credit').click();
  await expect.poll(() => videos().count()).toBe(2);
  await page.getByText('Credits: 1').waitFor();

  await loseAnswer('/v1/renders/*/retry');
  await button('Replace all visuals, 1 credit').click();
  await page.getByText('We got no answer').waitFor();
  await button('Replace all visuals, 1 credit').click();
  await expect.poll(() => videos().count()).toBe(3);
  await page.getByText('Credits: 0').waitFor();
});

it('does not send the same file twice when it is chosen again', async () => {
  const path = join(h.dir, 'song.mp3');
  await writeFile(path, 'song');
  let uploads = 0;
  page.on('request', (request) => {
    if (request.method() === 'PUT') uploads++;
  });
  await page.locator('#file').setInputFiles(path);
  await loseAnswer('/v1/renders');
  await button('Make the video').click();
  await page.getByText('We got no answer').waitFor();
  await page.locator('#file').setInputFiles(path);
  await button('Make the video').click();
  await videos().first().locator('video').waitFor();
  expect(uploads).toBe(1);
  await page.getByText('videos left today: 2').waitFor();
});

it('sends another song that only looks like the same file', async () => {
  const uploads: (string | null)[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT') uploads.push(request.url());
  });
  const choose = (text: string) =>
    page.evaluate(`(() => {
      const files = new DataTransfer();
      files.items.add(new File([${JSON.stringify(text)}], 'take.mp3', { lastModified: 1 }));
      document.getElementById('file').files = files.files;
      document.getElementById('file').dispatchEvent(new Event('change'));
    })()`);
  for (const [text, count] of [
    ['one', 1],
    ['one', 1],
    ['two', 2],
  ] as const) {
    const before = await videos().count();
    await choose(text);
    await button('Make the video').click();
    await expect.poll(() => videos().count()).toBe(before + 1);
    await videos().first().locator('video').waitFor();
    expect(uploads).toHaveLength(count);
  }
});

it('lets the other tabs go on when one gets no answer while it signs up', async () => {
  await page.addInitScript(
    'const { timeout } = AbortSignal; AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms / 15);',
  );
  await page.reload();
  await page.route('**/v1/session', (route) =>
    route.request().method() === 'POST' ? undefined : route.continue(),
  );
  const other = await page.context().newPage();
  other.setDefaultTimeout(8000);
  await other.goto(url);
  await page.locator('#file').setInputFiles(song);
  const asking = page.waitForRequest((request) => request.method() === 'POST');
  await button('Make the video').click();
  await asking;
  await other.locator('#file').setInputFiles(song);
  await other.getByRole('button', { name: 'Make the video' }).click();
  await page.getByText('We got no answer').waitFor();
  await other.locator('.video video').waitFor();
});

it('makes what was asked for, also when the form changes during the upload', async () => {
  const held = Promise.withResolvers<void>();
  await page.route('**/files/uploads/**', async (route) => {
    await held.promise;
    await route.continue();
  });
  await page.locator('#file').setInputFiles(song);
  const sending = page.waitForRequest(/files\/uploads/);
  await button('Make the video').click();
  await sending;
  await page.getByLabel('4K, 3 credits').check();
  await page.locator('#seconds').fill('45');
  expect(await page.locator('#submit').textContent()).toMatch(/^Uploading|^Make the video$/);
  held.resolve();
  await videos().first().locator('video').waitFor();
  expect(await videos().first().locator('h3').textContent()).toMatch(/720p$/);
  expect(await shown(0)).toHaveLength(5);
});

it('asks for an account once when that fails, and again on the next click', async () => {
  let asked = 0;
  await page.route('**/v1/session', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    asked++;
    return asked === 1 ? route.fulfill({ status: 500, body: 'no' }) : route.continue();
  });
  await button('Buy credits').click();
  await button('Save with a passkey').click();
  await expect.poll(() => page.locator('#dialog-message').textContent()).not.toBe('');
  expect(asked).toBe(1);
  await button('Save with a passkey').click();
  await button('Pay').waitFor();
  expect(asked).toBe(2);
});

it('shares one account between tabs', async () => {
  await page.getByText('videos left today: 3').waitFor();
  const first = page;
  const other = await page.context().newPage();
  other.setDefaultTimeout(8000);
  await other.goto(url);
  await other.getByText('videos left today: 3').waitFor();
  const accounts = async () => h.store.accountsSince('192.0.2.1', 0);
  const before = await accounts();
  const click = "document.getElementById('create-key').click()";
  await Promise.all([first.evaluate(click), other.evaluate(click)]);
  await expect.poll(accounts).toBe(before + 1);

  // Browsers only make passkeys for the tab in front.
  await first.bringToFront();
  await buy({ hasKey: true });
  await other.getByText('Credits: 5').waitFor();
  await other.bringToFront();
  await accountMenu(other).click();
  await other.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByText('Credits: 0').waitFor();
  await button('Sign in').waitFor();
});

it('says what replacing costs, and replaces a preset everywhere it is shown', async () => {
  await buy();
  await page.getByLabel('Pick my own').check();
  for (const name of ['p7', 'p12']) {
    await page.getByLabel('Search presets').fill(name);
    await page.getByTitle(`Add ${name}`).click();
  }
  await page.getByLabel('4K, 3 credits').check();
  await make();
  await button('Replace all visuals, 3 credits').waitFor();
  const ticks = videos().first().locator('.shown input');
  const ticked = () =>
    ticks.evaluateAll((inputs) =>
      inputs.map((i) => (i as unknown as { checked: boolean }).checked),
    );
  await ticks.nth(2).uncheck();
  expect(await ticked()).toEqual([false, true, false, true, false]);
  await button('Replace the unticked ones, 3 credits').waitFor();
  await ticks.nth(4).check();
  expect(await ticked()).toEqual([true, true, true, true, true]);
});

it('still shows a video, and all others, when one of its presets was taken out', async () => {
  await make();
  const [gone] = (await h.service.listRenders(await visitor(), 1))[0]?.presets ?? [];
  const find = h.catalog.get.bind(h.catalog);
  h.catalog.get = (id) => (id === gone ? undefined : find(id));
  await page.reload();
  const card = videos().first();
  await card.getByRole('button', { name: 'Removed preset' }).first().waitFor();
  expect(await card.innerHTML()).not.toMatch(/null|undefined/);
});

it('hides one that failed once its song is gone', async () => {
  h.renderer.before = () => {
    throw new RenderError('render_failed', 'broken');
  };
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  const failed = page.getByText('Rendering failed');
  await failed.waitFor();
  await page.reload();
  await failed.waitFor();
  await page.addInitScript('const later = Date.now() + 3 * 86_400_000; Date.now = () => later');
  await page.reload();
  await page.getByText('videos left today').waitFor();
  await page.waitForLoadState('networkidle');
  expect(await videos().count()).toBe(0);
});

it('fits fingers on a phone, and says nothing about dropping files', async () => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 700 },
    ...{ isMobile: true, hasTouch: true },
  });
  page = await context.newPage();
  await page.goto(url);
  await page.getByText('Choose a song', { exact: true }).waitFor();
  await make();
  for (const control of [
    videos().first().locator('.shown input').first(),
    page.getByRole('link', { name: 'Download' }),
  ]) {
    expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(24);
  }
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(375);
});

it('says so when a video can not be sent anymore today', async () => {
  await page.setViewportSize({ width: 375, height: 700 });
  // With a cover, the page loads nothing of the video by itself.
  h.renderer.cover = Buffer.from('ffd8ff00ffd9', 'hex');
  await make();
  await page.route(/\/files\/videos\//, (route) => route.fulfill({ status: 503 }));
  const said = page.getByRole('alert').getByText("can't send this video again today");
  await page.getByRole('link', { name: 'Download' }).click();
  await said.waitFor();
  await page.reload();
  const video = videos().first().locator('video');
  await video.waitFor();
  expect(await said.isVisible()).toBe(false);
  await video.dispatchEvent('error');
  await said.waitFor();
  await expect
    .poll(() => said.evaluate((it) => it.getBoundingClientRect().top))
    .toBeGreaterThan(-1);
});

it('says so when there were only too many requests in a minute', async () => {
  await make();
  await page.route(/\/files\/videos\//, (route) =>
    route.fulfill({ status: 429, headers: { 'retry-after': '20' } }),
  );
  await page.getByRole('link', { name: 'Download' }).click();
  await page.getByRole('alert').getByText('Too many requests. Wait a minute').waitFor();
});

it('says that the service is off, also if the answer to a download says when to try again', async () => {
  await make();
  await page.route(/\/files\/videos\//, (route) =>
    route.fulfill({ status: 503, headers: { ...off, 'retry-after': '20' } }),
  );
  await page.getByRole('link', { name: 'Download' }).click();
  await page
    .getByRole('alert')
    .getByText(/taking a break/)
    .waitFor();
});

it('gets new links when the old ones have expired', async () => {
  await make();
  const video = videos().first().locator('video');
  const old = await video.getAttribute('src');
  h.clock.now += 2 * 60 * 60 * 1000;
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download' }).click(),
  ]);
  expect(await download.failure()).toBeNull();
  expect(download.url()).toMatch(/&save$/);
  expect(download.url()).not.toContain(old);
  const saved = await fetch(download.url());
  expect(saved.headers.get('content-disposition')).toMatch(/^attachment; filename="projectm-/);

  // As if it had been playing. The fake renderer doesn't make a video that can.
  await page.evaluate('const later = Date.now() + 7_200_000; Date.now = () => later');
  await video.dispatchEvent('error');
  await expect.poll(() => video.getAttribute('src')).not.toBe(old);
  // The new one can't be played either, and that has to be the end of it.
  let asked = 0;
  page.on('request', (request) => {
    if (request.url().includes('/v1/')) asked++;
  });
  await video.dispatchEvent('error');
  await page.waitForTimeout(300);
  expect(asked).toBe(0);
});

it('asks less often about a video that waits than about one in the making', async () => {
  const asked: number[] = [];
  page.on('request', (request) => {
    if (/\/v1\/renders\/ren_/.test(request.url())) asked.push(Date.now());
  });
  const gaps = () => asked.slice(1).map((at, i) => at - (asked[i] ?? 0));
  const { claimRender } = h.store;
  h.store.claimRender = async () => undefined;
  const isDone = Promise.withResolvers<void>();
  h.renderer.during = () => isDone.promise;
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(3);
  for (const gap of gaps()) expect(gap).toBeGreaterThan(4500);
  // It shows at once that it was canceled, and not with the next answer.
  await button('Cancel').click();
  await page.getByText('You canceled this').waitFor({ timeout: 2000 });

  h.store.claimRender = claimRender;
  await button('Make the video').click();
  await page.getByRole('progressbar').waitFor({ timeout: 15_000 });
  asked.length = 0;
  await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(4);
  for (const gap of gaps()) expect(gap).toBeLessThan(3000);
  isDone.resolve();
  await page.getByRole('link', { name: 'Download' }).waitFor();
});

it('keeps the focus on Cancel while it waits', async () => {
  h.store.claimRender = async () => undefined;
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await button('Cancel').focus();
  for (let i = 0; i < 2; i++) await page.waitForResponse(/\/v1\/renders\/ren_/);
  const focused = () => page.evaluate('document.activeElement.textContent');
  expect(await focused()).toBe('Cancel');
  await page.keyboard.press('Enter');
  await page.getByText('You canceled this').waitFor();
});

it('works when the page can store nothing, and says when it needs a cookie', async () => {
  await page.addInitScript(`Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Blocked', 'SecurityError'); },
  })`);
  await page.reload();
  await make();
  await page.reload();
  await expect.poll(() => videos().count()).toBe(1);

  await page.context().clearCookies();
  await page.route(`${url}/v1/session`, async (route) => {
    const response = await route.fetch();
    await page.context().clearCookies();
    await route.fulfill({ response, headers: { 'content-type': 'application/json' } });
  });
  await page.reload();
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await page.getByText('This browser blocks cookies').waitFor();
});

it('takes a file that is dropped beside the box', async () => {
  const canceled = await page.evaluate(`(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['song'], 'dropped.mp3'));
    const options = { dataTransfer, bubbles: true, cancelable: true };
    return ['dragover', 'drop'].map((type) => !document.body.dispatchEvent(new DragEvent(type, options)));
  })()`);
  expect(canceled).toEqual([true, true]);
  await page.getByText('dropped.mp3').waitFor();
});

it('deletes everything after asking twice', async () => {
  await make();
  await page.getByText('Your data', { exact: true }).click();
  await button('Delete everything').click();
  await button('Really delete').click();
  await page.getByText('videos left today: 3').waitFor();
  expect(await videos().count()).toBe(0);
  expect(await page.evaluate('localStorage.length')).toBe(0);

  // The same in the dialog, for an account that was saved.
  await make();
  await button('Save this account').click();
  await button('Save with a passkey').click();
  await accountMenu().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Delete everything' }).click();
  await dialog.getByRole('button', { name: 'Really delete' }).click();
  await button('Sign in').click();
  await button('Sign in with a passkey').click();
  await page.getByText('We do not know this passkey').waitFor();
});

it('keeps the picture behind the page until the next one is there', async () => {
  const name = page.locator('#stage-name');
  await expect.poll(() => name.textContent()).not.toBe('');
  const shown = () =>
    page.evaluate("['stage-loop', 'example'].map((id) => document.getElementById(id).src)");
  // The loop comes after its name.
  await expect.poll(shown).toEqual([expect.stringMatching(/^blob:/), expect.anything()]);
  const [before, title] = [await shown(), await name.textContent()];
  const refused: string[] = [];
  await page.route('**/backdrop/*', (route) => {
    refused.push(route.request().url());
    return route.abort();
  });
  await page.click('#stage-next');
  await expect.poll(() => refused.length).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  expect([await shown(), await name.textContent()]).toEqual([before, title]);

  await page.unroute('**/backdrop/*');
  await page.click('#stage-next');
  await expect.poll(() => name.textContent()).not.toBe(title);
  await expect.poll(shown).not.toEqual(before);
});

it('loads each loop once, and shows its picture if it does not arrive', async () => {
  const other = await page.context().newPage();
  const asked: string[] = [];
  let refuse = false;
  await other.route('**/backdrop/*.mp4', (route) => {
    asked.push(route.request().url());
    return refuse ? route.fulfill({ status: 503 }) : route.continue();
  });
  await other.goto(page.url());
  const sources = () =>
    other.evaluate("['stage-loop', 'example'].map((id) => document.getElementById(id).src)");
  await expect.poll(sources).toEqual([expect.stringMatching(/^blob:/), expect.anything()]);
  const name = other.locator('#example-name');
  const first = await name.textContent();
  refuse = true;
  await other.click('#stage-next');
  await expect.poll(() => name.textContent()).not.toBe(first);
  await expect.poll(sources).toEqual(['', '']);
  refuse = false;
  // Around once, and once more.
  const count = 4;
  for (let i = 0; i < count * 2; i++) {
    const before = await name.textContent();
    await other.click('#stage-next');
    await expect.poll(() => name.textContent()).not.toBe(before);
    await expect.poll(sources).toEqual([expect.stringMatching(/^blob:/), expect.anything()]);
  }
  // All of them once, and again the one that was refused.
  expect(asked).toHaveLength(count + 1);
  await other.close();
});
