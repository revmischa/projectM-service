import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { startPostgres } from '../postgres.ts';
import { client, killServices, startService } from './client.ts';

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres?.stop());

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backup-'));
});
afterEach(async () => {
  await killServices();
  await rm(dir, { recursive: true, force: true });
});

/** With the address of a public service, but none of the other settings that one needs. */
const script = (name: string, env: NodeJS.ProcessEnv, ...args: string[]) =>
  promisify(execFile)(process.execPath, [`scripts/${name}.ts`, ...args], {
    env: { ...process.env, PUBLIC_URL: 'https://example.com', DATABASE_URL: '', ...env },
  });

it('brings the service back, from a server that is in use to an empty folder', async () => {
  const [data, backup, restored] = ['data', 'backup', 'restored'].map((name) => join(dir, name));
  if (!data || !backup || !restored) throw new Error('No folders');
  const DATABASE_URL = await postgres.createDatabase();
  const service = await startService(data, { DATABASE_URL });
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
      for (let i = 0; busy && i < 30; i++, writes++)
        await other.call('POST', '/v1/uploads', { bytes: 4 });
    }
  })();
  await script('backup', { DATA_DIR: data, DATABASE_URL }, backup);
  busy = false;
  await others;
  expect(writes).toBeGreaterThan(0);
  await service.stop('SIGKILL');
  await rm(data, { recursive: true });

  await script('restore', { DATA_DIR: restored }, backup);
  user.service = await startService(restored, {}, { presets: false });
  expect(await user.credits()).toBe(2);
  const { status, videoUrl } = await user.video(id);
  expect(status).toBe('done');
  expect(await (await fetch(videoUrl)).text()).toBe('a video');
  const { body: upload } = await user.call('POST', '/v1/uploads', { bytes: 4 });
  await fetch(upload.url, { method: 'PUT', body: 'song' });
  const again = (await user.call('POST', '/v1/renders', { uploadId: upload.id })).body.id;
  await expect.poll(async () => (await user.video(again)).status, { timeout: 20_000 }).toBe('done');
});
