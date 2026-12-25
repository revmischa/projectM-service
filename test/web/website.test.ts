import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { type Browser, chromium, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.ts';
import { fileRoutes, pageRoutes, presetFileRoutes } from '../../src/api/files.ts';
import { FakePayments } from '../../src/payments/fake.ts';
import { RenderError } from '../../src/render/render.ts';
import type { RenderServiceOptions } from '../../src/service/service.ts';
import { harness } from '../unit/service/harness.ts';

let browser: Browser;
let page: Page;
let h: Awaited<ReturnType<typeof harness>>;
let stop: (() => Promise<void>) | undefined;
let url: string;
let port: number;
const problems: string[] = [];

beforeAll(async () => {
  browser = await chromium.launch(
    process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' },
  );
});
afterAll(() => browser?.close());

beforeEach(async () => {
  const probe = createServer().listen(0);
  await once(probe, 'listening');
  ({ port } = probe.address() as AddressInfo);
  await new Promise((done) => probe.close(done));
  url = `http://localhost:${port}`;

  await start({ creditsForSale: true });
});

/** Can be called again, for a service with other settings. */
async function start(options: Partial<RenderServiceOptions>) {
  await stop?.();
  h = await harness({ baseUrl: url, ...options });
  h.clock.now = Date.now();
  const { service, storage, catalog, dir, worker } = h;
  const payments = new FakePayments(url);
  const log = (message: string) => problems.push(message);
  const app = createApp({ service, payments, log, clientIp: () => '192.0.2.1' });
  const samples = join(dir, 'samples');
  app.route('/', fileRoutes(storage, { isKnown: (key) => h.store.isFileKnown(key), samples }));
  app.route('/', presetFileRoutes(catalog, { thumbnails: dir, pack: dir }));
  app.route(
    '/',
    payments.routes((purchase) => service.addPurchase(purchase)),
  );
  app.route('/', pageRoutes());
  const server = serve({ fetch: app.fetch, port });
  const stopping = new AbortController();
  const working = worker.run(stopping.signal, 20);

  problems.length = 0;
  page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) problems.push(message.text());
  });
  await page.goto(url);

  stop = async () => {
    await page.context().close();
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
const button = (name: string | RegExp) => page.getByRole('button', { name });
const videos = () => page.locator('.video');
const shown = (nth: number) => videos().nth(nth).locator('.shown button').allTextContents();

async function make() {
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await videos().first().locator('video').waitFor();
}

async function buy() {
  await button('Buy credits').click();
  await button('Pay').click();
  await page.getByText('Thank you, your payment went through').waitFor();
  expect(page.url()).toBe(`${url}/`);
  await page.getByText('Credits: 5').waitFor();
}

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
  const sample = (id: string) => ({ id, title: `Song ${id}`, presets: [] });
  const list = {
    by: { name: 'A Band', url: 'https://example.com' },
    samples: ['a', 'b'].map(sample),
  };
  await writeFile(join(dir, 'index.json'), JSON.stringify(list));
  for (const id of ['a', 'b']) await writeFile(join(dir, `${id}.mp3`), song.buffer);
  await page.reload();
  await page.getByRole('link', { name: 'A Band' }).waitFor();
  await page.getByRole('button', { name: /^No song at hand/ }).waitFor();
  await page.getByRole('button', { name: 'Song b', exact: true }).click();
  expect(await page.locator('#sample').getAttribute('src')).toBe('/samples/b.mp4');
  await page.getByRole('button', { name: 'Use this song' }).click();
  await page.locator('#file-name', { hasText: 'Song b.mp3' }).waitFor();
  await make();
  // The pictures aren't there in this test.
  problems.splice(0, Infinity, ...problems.filter((problem) => !problem.includes('404')));
});

it('writes the page in the code of the preset that is playing', async () => {
  const code = page.locator('#stage-code');
  const name = page.locator('#stage-name');
  await expect.poll(() => code.textContent()).toMatch(/GetBlur1.*GetBlur1/s);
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

  await button('Delete').click();
  await expect.poll(() => name.textContent()).not.toBe('p7');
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

  const { apiKey } = h.service.createAccount('192.0.2.1');
  await page.evaluate(`localStorage.setItem('apiKey', '${apiKey}')`);
  h.service.freeRendersLeft = () => 0;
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
  await page.getByText('Up to 6 minutes, or 20 with credits').waitFor();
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

it('offers to choose another file when this one is too big, too long or not a song', async () => {
  await page.getByText('Up to 6 minutes, or 20 with credits').waitFor();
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
  await page.getByText('It can be up to 6 minutes, or 20 with credits').waitFor();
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
  await page.getByText('long.wav is 6:40 long. Choose a song of up to 6 minutes, or 20').waitFor();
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

it('says how long it has been working, and shows it on a phone', async () => {
  await page.setViewportSize({ width: 375, height: 700 });
  h.store.claimRender = () => undefined;
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await page.getByText('You can close this page').waitFor();
  const time = page.locator('.video time');
  await expect.poll(() => time.textContent(), { timeout: 8000 }).toMatch(/^0:0[1-9]$/);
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

it('never replaces a key without asking, and can go back to an earlier one', async () => {
  await page.getByText('videos left today: 3').waitFor();
  const key = () => page.evaluate("localStorage.getItem('apiKey')");
  await page.evaluate("localStorage.setItem('apiKey', 'pm_unknown')");
  await page.reload();
  await page.getByText('We do not know the key in this browser').waitFor();
  expect(await key()).toBe('pm_unknown');
  await button('Start with a new key').click();
  await page.getByText('videos left today: 3').waitFor();
  expect(await key()).toBeNull();
  expect(await page.evaluate("localStorage.getItem('oldKeys')")).toBe('["pm_unknown"]');

  const { apiKey } = h.service.createAccount('192.0.2.1');
  await page.getByText('Your key and your data').click();
  expect(await page.getByLabel('Earlier key').inputValue()).toBe('pm_unknown');
  await page.getByLabel('A key you saved').fill('pm_wrong');
  await button('Use it').click();
  await page.getByText('Unknown API key').waitFor();
  await page.getByLabel('A key you saved').fill(apiKey);
  await button('Use it').click();
  await expect.poll(key).toBe(apiKey);
  expect(await page.getByLabel('Your key').inputValue()).toBe(apiKey);

  const second = h.service.createAccount('192.0.2.1').apiKey;
  await page.getByLabel('A key you saved').fill(second);
  await button('Use it').click();
  await expect.poll(key).toBe(second);
  await button('Switch to it').nth(1).click();
  await expect.poll(key).toBe(apiKey);
});

it('makes an account only when someone makes a video', async () => {
  await page.getByLabel('A', { exact: true }).waitFor();
  await page.getByText('videos left today: 3').waitFor();
  // The harness has one already.
  const accounts = () => h.store.accountsSince('192.0.2.1', 0);
  expect(accounts()).toBe(1);
  await make();
  expect(accounts()).toBe(2);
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
  await page.route('**/v1/accounts', (route) => {
    asked++;
    return asked === 1 ? route.fulfill({ status: 500, body: 'no' }) : route.continue();
  });
  await button('Buy credits').click();
  await expect.poll(() => page.locator('#message').textContent()).not.toBe('');
  expect(asked).toBe(1);
  await button('Buy credits').click();
  await button('Pay').waitFor();
  expect(asked).toBe(2);
});

it('shares one account between tabs', async () => {
  await page.getByText('videos left today: 3').waitFor();
  const other = await page.context().newPage();
  // This one hears nothing from the first, as if it had been asleep.
  await other.addInitScript(
    "addEventListener('storage', (event) => event.stopImmediatePropagation())",
  );
  other.setDefaultTimeout(8000);
  await other.goto(url);
  await other.getByText('videos left today: 3').waitFor();
  const accounts = () => h.store.accountsSince('192.0.2.1', 0);
  const before = accounts();
  const buyIn = (tab: Page) => tab.getByRole('button', { name: 'Buy credits' }).click();
  await Promise.all([buyIn(page), buyIn(other)]);
  await button('Pay').click();
  await page.getByText('Credits: 5').waitFor();
  await other.getByRole('button', { name: 'Pay' }).click();
  await other.getByText('Credits: 10').waitFor();
  expect(accounts()).toBe(before + 1);

  // The first one does hear about it.
  const key = h.service.createAccount('192.0.2.1').apiKey;
  await other.getByText('Your key and your data').click();
  await other.getByLabel('A key you saved').fill(key);
  await other.getByRole('button', { name: 'Use it' }).click();
  await page.getByText('Credits: 0').waitFor();
  await page.getByText('Your key and your data').click();
  expect(await page.getByLabel('Your key').inputValue()).toBe(key);
  expect(await page.getByLabel('Earlier key').count()).toBe(1);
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

it('gets new links when the old ones have expired', async () => {
  await make();
  const video = videos().first().locator('video');
  const old = await video.getAttribute('src');
  h.clock.now += 2 * 60 * 60 * 1000;
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByText('Download').click(),
  ]);
  expect(await download.failure()).toBeNull();
  expect(download.url()).not.toBe(old);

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

it('keeps the focus on Cancel while it waits', async () => {
  h.store.claimRender = () => undefined;
  await page.locator('#file').setInputFiles(song);
  await button('Make the video').click();
  await button('Cancel').focus();
  for (let i = 0; i < 2; i++) await page.waitForResponse(/\/v1\/renders\/ren_/);
  const focused = () => page.evaluate('document.activeElement.textContent');
  expect(await focused()).toBe('Cancel');
  await page.keyboard.press('Enter');
  await page.getByText('You canceled this').waitFor();
});

it('works when the browser stores nothing, and says that the key will be gone', async () => {
  await page.addInitScript(`Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Blocked', 'SecurityError'); },
  })`);
  await page.reload();
  await make();
  await page.getByText("This browser doesn't let us store the key").waitFor();
  const key = await page.getByLabel('Your key').inputValue();
  expect(h.service.authenticate(key)).toMatchObject({ credits: 0 });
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

it('deletes everything after asking twice, also what belongs to earlier keys', async () => {
  const earlier = h.service.createAccount('192.0.2.1').apiKey;
  await page.evaluate(`localStorage.setItem('oldKeys', '["${earlier}", "pm_gone"]')`);
  await page.reload();
  await make();
  const before = await page.evaluate("localStorage.getItem('apiKey')");
  await page.getByText('Your key and your data').click();
  await button('Delete everything').click();
  await button('Really delete').click();
  await page.getByText('videos left today: 3').waitFor();
  expect(await videos().count()).toBe(0);
  expect(await page.evaluate('localStorage.length')).toBe(0);
  expect(() => h.service.authenticate(earlier)).toThrow('Unknown API key');
  expect(() => h.service.authenticate(String(before))).toThrow('Unknown API key');
});

it('keeps the picture behind the page until the next one is there', async () => {
  const name = page.locator('#stage-name');
  await expect.poll(() => name.textContent()).not.toBe('');
  const shown = () =>
    page.evaluate("['stage-loop', 'example'].map((id) => document.getElementById(id).src)");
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
  expect(await shown()).not.toEqual(before);
});
