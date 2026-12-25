import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { type DownloadEnv, Downloads } from '../../../src/api/downloads.ts';
import { fileRoutes, pageRoutes } from '../../../src/api/files.ts';
import { PresetCatalog } from '../../../src/presets/catalog.ts';
import { LocalStorage } from '../../../src/storage/local.ts';

// An error that nobody handles fails the whole test run, as it would stop the service.
it('does not mind when a download is given up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'files-test-'));
  const storage = new LocalStorage({ dir, baseUrl: 'http://x', secret: 'secret' });
  const app = new Hono<DownloadEnv>().use(new Downloads().middleware(() => 'ip'));
  app.route(
    '/',
    fileRoutes(storage, { isKnown: async () => true, ownerOf: async () => 'a', samples: dir }),
  );
  // At the first two sizes the file has been read to the end before anyone takes the last of it.
  for (const [kilobytes, reads] of [
    [200, 0],
    [300, 1],
    [5000, 1],
  ] as const) {
    await writeFile(join(dir, 'a.mp4'), Buffer.alloc(kilobytes * 1024));
    const { body } = await app.request('/samples/a.mp4');
    const reader = body?.getReader();
    for (let i = 0; i < reads; i++) await reader?.read();
    await sleep(50);
    await reader?.cancel();
    await sleep(20);
  }
  const whole = await (await app.request('/samples/a.mp4')).arrayBuffer();
  expect(whole.byteLength).toBe(5000 * 1024);
  await rm(dir, { recursive: true });
});

it('shows loops of our own instead of those in the repository, without removed presets', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'files-test-'));
  const catalog = new PresetCatalog([{ id: 'kept', name: 'Kept', path: 'a.milk', category: 'A' }]);
  const app = pageRoutes({ catalog, dataDir });
  app.onError((_, c) => c.body(null, 404));
  const list = async () => (await app.request('/backdrop/index.json')).json();
  const ours = await list();
  expect(ours).toHaveLength(4);

  const folder = join(dataDir, 'backdrop');
  await mkdir(folder);
  const write = (ids: string[]) =>
    writeFile(join(folder, 'index.json'), JSON.stringify(ids.map((id) => ({ id, name: id }))));
  await write(['kept', 'gone']);
  await writeFile(join(folder, 'kept.jpg'), 'a picture');
  expect(await list()).toEqual([{ id: 'kept', name: 'kept' }]);
  expect(await (await app.request('/backdrop/kept.jpg')).text()).toBe('a picture');
  await writeFile(join(folder, 'gone.jpg'), 'a picture');
  expect((await app.request('/backdrop/gone.jpg')).status).toBe(404);
  expect((await app.request('/backdrop/kept.jpg')).headers.get('cache-control')).toContain(
    'max-age',
  );
  await writeFile(join(folder, 'index.json'), '[');
  expect(await list()).toEqual(ours);
  await write(['gone']);
  expect(await list()).toEqual(ours);
  await rm(dataDir, { recursive: true });
});

it('counts the loops with the samples, and still sends the page without them', async () => {
  const app = new Hono<DownloadEnv>();
  app.use(new Downloads({ total: 2_000_000 }).middleware(() => 'ip'));
  app.route('/', pageRoutes());
  app.onError((_, c) => c.body(null, 503));
  const loops = await (await app.request('/backdrop/index.json')).json();
  const [loop] = loops as [{ id: string }];
  const status = async (path: string) => {
    const response = await app.request(path);
    await response.arrayBuffer().catch(() => {});
    return response.status;
  };
  await status(`/backdrop/${loop.id}.mp4`);
  expect(await status(`/backdrop/${loop.id}.mp4`)).toBe(503);
  expect(await status(`/backdrop/${loop.id}.jpg`)).toBe(200);
  expect(await status('/index.html')).toBe(200);
});
