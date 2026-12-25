import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { client, killServices, startService } from './client.ts';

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
  for (let i = 0; i < 3; i++) await get('/backdrop/1f349e9a1d41.mp4');
  expect([await get('/'), await get('/openapi.json'), await get(videoUrl)]).toEqual([
    429, 429, 429,
  ]);
  expect(await get('/health')).toBe(200);
});
