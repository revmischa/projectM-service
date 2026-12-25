import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { FLASH_GRID, flashingShare, MAX_FLASHING } from '../../src/render/flashing.ts';
import { DockerSandbox } from '../../src/render/sandbox.ts';

const sandbox = new DockerSandbox({ image: process.env.RENDERER_IMAGE ?? 'projectm-renderer' });
const FPS = 24;

it('has no loop on the website that flashes over a large part of the picture', async () => {
  const loops: { id: string }[] = JSON.parse(await readFile('public/backdrop/index.json', 'utf8'));
  const { width, height } = FLASH_GRID;
  for (const { id } of loops) {
    const filter = `fps=${FPS},scale=${width}:${height}:flags=area,format=rgb24`;
    const { exitCode, stdout } = await sandbox.run({
      argv: ['ffmpeg', '-v', 'error', '-i', '/in/loop', '-vf', filter, '-f', 'rawvideo', '-'],
      mounts: [{ host: resolve(`public/backdrop/${id}.mp4`), container: '/in/loop' }],
      timeoutMs: 30_000,
    });
    expect(exitCode).toBe(0);
    expect(stdout.length).toBeGreaterThan(width * height * 3 * FPS * 5);
    expect(flashingShare(stdout, FPS), id).toBeLessThanOrEqual(MAX_FLASHING);
  }
});
