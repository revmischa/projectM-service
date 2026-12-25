import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import { indexPack } from '../../src/presets/pack.ts';
import { DockerSandbox } from '../../src/render/sandbox.ts';
import { startServer } from '../../src/server.ts';

const sandbox = new DockerSandbox({ image: process.env.RENDERER_IMAGE ?? 'projectm-renderer' });
let dir: string;
let url: string;
let stop: () => Promise<void>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'server-test-'));
  const pack = join(dir, 'presets/pack');
  await mkdir(pack, { recursive: true });
  await cp(join(import.meta.dirname, 'presets'), join(pack, 'Colors'), { recursive: true });
  await writeFile(join(dir, 'presets/index.json'), JSON.stringify(await indexPack(pack)));
  const port = await freePort();
  url = `http://localhost:${port}`;
  const config = loadConfig({ DATA_DIR: dir, PORT: String(port) });
  stop = await startServer(config, sandbox, () => {});
});
afterAll(async () => {
  await stop?.();
  await rm(dir, { recursive: true, force: true });
});

it('turns an upload into a video over HTTP', async () => {
  const { stdout: song } = await sandbox.run({
    argv: [
      ...(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=110:duration=6'] as const),
      ...['-af', 'tremolo=f=2:d=0.9', '-f', 'mp3', '-'],
    ],
    mounts: [],
    timeoutMs: 30_000,
  });

  let key = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(new URL(path, url), {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    // biome-ignore lint/suspicious/noExplicitAny: the assertions below check it
    return (await response.json()) as any;
  };
  key = (await call('POST', '/v1/accounts')).apiKey;
  const upload = await call('POST', '/v1/uploads', { bytes: song.length });
  expect((await fetch(upload.url, { method: 'PUT', body: new Uint8Array(song) })).status).toBe(204);
  const { presets } = await call('GET', '/v1/presets?search=blue');
  const ids = [presets[0].id];
  const created = await call('POST', '/v1/renders', {
    uploadId: upload.id,
    presetSeconds: 3,
    presets: { mode: 'list', ids },
  });
  expect(created).toMatchObject({ id: expect.any(String) });
  const { id } = created;
  await expect
    .poll(() => call('GET', `/v1/renders/${id}`), { timeout: 150_000, interval: 500 })
    .toMatchObject({ status: expect.stringMatching(/done|failed/) });

  const render = await call('GET', `/v1/renders/${id}`);
  expect(render).toMatchObject({ status: 'done', error: null });
  expect(render.presets.map((p: { name: string }) => p.name)).toContain('blue');
  const video = Buffer.from(await (await fetch(render.videoUrl)).arrayBuffer());
  expect(video.subarray(4, 8).toString()).toBe('ftyp');
  expect(video.length).toBeGreaterThan(10_000);
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject);
    probe.listen(0, () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
