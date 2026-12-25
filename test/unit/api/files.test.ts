import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { type DownloadEnv, Downloads } from '../../../src/api/downloads.ts';
import { fileRoutes } from '../../../src/api/files.ts';
import { LocalStorage } from '../../../src/storage/local.ts';

// An error that nobody handles fails the whole test run, as it would stop the service.
it('does not mind when a download is given up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'files-test-'));
  const storage = new LocalStorage({ dir, baseUrl: 'http://x', secret: 'secret' });
  const app = new Hono<DownloadEnv>().use(new Downloads().middleware(() => 'ip'));
  app.route('/', fileRoutes(storage, { isKnown: () => true, ownerOf: () => 'a', samples: dir }));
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
