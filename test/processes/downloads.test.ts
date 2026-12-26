import { mkdtemp, rm } from 'node:fs/promises';
import { Agent, get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { client, killServices, type ServiceProcess, startService } from './client.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'processes-'));
});
afterEach(async () => {
  await killServices();
  await rm(dir, { recursive: true, force: true });
});

it('counts the website and videos toward the limits on downloads', async () => {
  // 10 MB, of which 2 go to one address.
  const service = await startService(dir, { MAX_DOWNLOAD_GB_PER_DAY: '0.01' });
  const user = client(service);
  await user.signUp();
  const id = await user.render();
  await expect.poll(async () => (await user.video(id)).status, { timeout: 20_000 }).toBe('done');
  const { videoUrl } = await user.video(id);
  const get = async (path: string) => {
    const response = await fetch(new URL(path, service.url));
    // Cut off if it gets to the limit halfway.
    await response.arrayBuffer().catch(() => {});
    return response.status;
  };
  expect([await get('/'), await get(videoUrl)]).toEqual([200, 200]);
  for (let i = 0; i < 50; i++) await get('/app.js');
  expect([await get('/'), await get('/openapi.json'), await get(videoUrl)]).toEqual([
    429, 429, 429,
  ]);
  expect(await get('/v1/back/health')).toBe(200);
});

/** The service trusts its proxy to say which address a request is from. */
async function status(service: ServiceProcess, path: string, from: string) {
  const headers = { 'x-forwarded-for': from };
  const response = await fetch(new URL(path, service.url), { headers });
  await response.arrayBuffer();
  return response.status;
}

/** Many requests at the same time. Returns how many bytes came back, and how many answers. */
async function askMany(service: ServiceProcess, path: string, from: string, times: number) {
  const agent = new Agent({ keepAlive: true, maxSockets: 50 });
  const url = new URL(path, service.url);
  let [bytes, answers, left] = [0, 0, times];
  const ask = () =>
    new Promise<void>((done) => {
      const request = httpGet(url, { agent, headers: { 'x-forwarded-for': from } }, (response) => {
        answers++;
        bytes += response.rawHeaders.join('  ').length;
        response.on('data', (chunk) => {
          bytes += chunk.byteLength;
        });
        response.on('close', done);
      });
      request.on('error', () => done());
    });
  const keepAsking = async () => {
    while (left-- > 0) await ask();
  };
  await Promise.all(Array.from({ length: 50 }, keepAsking));
  agent.destroy();
  return { bytes, answers };
}

it('goes on for the others when one address asks for too much', async () => {
  const token = 'a-token-for-the-worker-of-40-characters!';
  const env = { MAX_DOWNLOAD_GB_PER_DAY: '0.01', PROXIES: '1', WORKER_TOKEN: token };
  const service = await startService(dir, env);
  let bytes = 0;
  for (const path of [
    '/v1/back/health',
    '/v1/back/worker/none',
    '/v1/back/webhooks/none',
    '/index.html',
  ]) {
    bytes += (await askMany(service, path, '192.0.2.1', 9000)).bytes;
    const others = [await status(service, '/', '192.0.2.2')];
    others.push(await status(service, '/v1/offer', '192.0.2.2'));
    expect([path, ...others]).toEqual([path, 200, 200]);
  }
  // A fifth of the limit is its share, and then a thousand refusals.
  expect(bytes).toBeLessThan(4e6);
  expect(await status(service, '/v1/back/health', '192.0.2.3')).toBe(200);
});

it('goes on counting after a restart', async () => {
  const env = { MAX_DOWNLOAD_GB_PER_DAY: '0.01', PROXIES: '1' };
  const before = await startService(dir, env);
  for (let i = 1; i <= 6; i++) await askMany(before, '/app.js', `192.0.2.${i}`, 60);
  expect(await status(before, '/', '192.0.2.10')).toBe(503);
  await before.stop('SIGTERM');
  const after = await startService(dir, env);
  expect(await status(after, '/', '192.0.2.10')).toBe(503);
  expect(await status(after, '/v1/back/health', '192.0.2.10')).toBe(200);
});
