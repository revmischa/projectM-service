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
import { harness } from '../unit/service/harness.ts';

let browser: Browser;
let page: Page;
let h: Awaited<ReturnType<typeof harness>>;
let stop: () => Promise<void>;
let url: string;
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
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  url = `http://localhost:${port}`;

  h = await harness({ baseUrl: url, creditsForSale: true });
  h.clock.now = Date.now();
  const { service, storage, catalog, dir, worker } = h;
  const payments = new FakePayments(url);
  const log = (message: string) => problems.push(message);
  const app = createApp({ service, payments, log, clientIp: () => '192.0.2.1' });
  app.route('/', fileRoutes(storage));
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
  page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) problems.push(message.text());
  });
  await page.goto(url);

  stop = async () => {
    await page.close();
    stopping.abort();
    await working;
    await new Promise((done) => server.close(done));
    await h.close();
  };
});
afterEach(async () => {
  await stop();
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
  await page.getByLabel('Search presets').fill('p12');
  await page.getByTitle('Add p12').click();
  await make();
  expect(await shown(0)).toEqual(['p7', 'p12', 'p7', 'p12', 'p7']);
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
  await button('Buy credits').click();
  await button('Pay').click();
  await page.getByText('Credits: 5').waitFor();
  await button('4K, 3 credits').click();
  await expect.poll(() => videos().count()).toBe(2);
  await page.getByText('Credits: 2').waitFor();
  expect(await shown(1)).toHaveLength(5);
});

it('asks for a song first, and fits on a phone', async () => {
  await page.setViewportSize({ width: 360, height: 700 });
  await button('Make the video').click();
  await page.getByText('Choose a song first').waitFor();
  const width = await page.evaluate('document.documentElement.scrollWidth');
  expect(width).toBeLessThanOrEqual(360);
});

it('never replaces a key without asking, and can go back to a saved one', async () => {
  await page.getByText('videos left today: 3').waitFor();
  const key = () => page.evaluate("localStorage.getItem('apiKey')");
  await page.evaluate("localStorage.setItem('apiKey', 'pm_unknown')");
  await page.reload();
  await page.getByText('We do not know the key in this browser').waitFor();
  expect(await key()).toBe('pm_unknown');
  await button('Start with a new key').click();
  await page.getByText('videos left today: 3').waitFor();
  const second = await key();
  expect(second).not.toBe('pm_unknown');
  expect(await page.evaluate("localStorage.getItem('oldKeys')")).toBe('["pm_unknown"]');

  const { apiKey } = h.service.createAccount('192.0.2.1');
  await page.getByText('Your key and your data').click();
  expect(await page.getByLabel('Your key').inputValue()).toBe(second);
  await page.getByLabel('A key you saved').fill('pm_wrong');
  await button('Use it').click();
  await page.getByText('Unknown API key').waitFor();
  await page.getByLabel('A key you saved').fill(apiKey);
  await button('Use it').click();
  await expect.poll(key).toBe(apiKey);
});

it('deletes everything after asking twice', async () => {
  await make();
  const before = await page.evaluate("localStorage.getItem('apiKey')");
  await page.getByText('Your key and your data').click();
  await button('Delete everything').click();
  await button('Really delete').click();
  await page.getByText('videos left today: 3').waitFor();
  expect(await videos().count()).toBe(0);
  expect(() => h.service.authenticate(String(before))).toThrow('Unknown API key');
});
