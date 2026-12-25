import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { client, killServices, startService } from './client.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backup-'));
});
afterEach(async () => {
  await killServices();
  await rm(dir, { recursive: true, force: true });
});

/** With the address of a public service, but none of the other settings that one needs. */
const script = (name: string, dataDir: string, ...args: string[]) =>
  promisify(execFile)(process.execPath, [`scripts/${name}.ts`, ...args], {
    env: { ...process.env, DATA_DIR: dataDir, PUBLIC_URL: 'https://example.com' },
  });

it('brings the service back in an empty folder', async () => {
  const [data, backup, restored] = ['data', 'backup', 'restored'].map((name) => join(dir, name));
  if (!data || !backup || !restored) throw new Error('No folders');
  const service = await startService(data);
  const user = client(service);
  await user.signUp();
  const id = await user.render();
  await expect.poll(async () => (await user.video(id)).status, { timeout: 20_000 }).toBe('done');

  // Taken while other people keep writing.
  let writes = 0;
  let busy = true;
  const others = (async () => {
    while (busy) {
      const other = client(service);
      await other.signUp();
      for (let i = 0; busy && i < 30; i++, writes++) await other.call('POST', '/v1/uploads');
    }
  })();
  await script('backup', data, backup);
  busy = false;
  await others;
  expect(writes).toBeGreaterThan(0);
  await service.stop('SIGKILL');
  await rm(data, { recursive: true });

  await script('restore', restored, backup);
  user.service = await startService(restored, {}, { presets: false });
  expect(await user.credits()).toBe(2);
  const { status, videoUrl } = await user.video(id);
  expect(status).toBe('done');
  expect(await (await fetch(videoUrl)).text()).toBe('a video');
  const { body: upload } = await user.call('POST', '/v1/uploads');
  await fetch(upload.url, { method: 'PUT', body: 'song' });
  const again = (await user.call('POST', '/v1/renders', { uploadId: upload.id })).body.id;
  await expect.poll(async () => (await user.video(again)).status, { timeout: 20_000 }).toBe('done');
});
