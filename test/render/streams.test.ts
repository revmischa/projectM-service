import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DockerSandbox } from '../../src/render/sandbox.ts';
import { mainPlaylist, STREAMS, streamArgs, streamName } from '../../src/render/streams.ts';

const sandbox = new DockerSandbox({ image: process.env.RENDERER_IMAGE ?? 'projectm-renderer' });

it('makes streams whose parts start at the same moments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'streams-test-'));
  const run = async (...args: string[]) => {
    const { exitCode, stderr } = await sandbox.run({
      argv: ['ffmpeg', '-v', 'error', '-y', ...args],
      mounts: [{ host: dir, container: '/to', writable: true }],
      timeoutMs: 100_000,
    });
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  };
  const picture = ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=60:duration=9'];
  const sound = ['-f', 'lavfi', '-i', 'sine=duration=9'];
  await run(...picture, ...sound, '-c:v', 'libx264', '-c:a', 'aac', '/to/in.mp4');
  for (const stream of STREAMS) await run(...streamArgs('/to/in.mp4', '/to', 'a', stream));
  const playlists = await Promise.all(
    STREAMS.map((stream) => readFile(join(dir, `${streamName('a', stream)}.m3u8`), 'utf8')),
  );
  for (const playlist of playlists) {
    const lengths = [...playlist.matchAll(/^#EXTINF:([\d.]+)/gm)].map(([, s]) => Number(s));
    expect(lengths.map((seconds) => Math.round(seconds))).toEqual([4, 4, 1]);
    expect(playlist).toContain('#EXT-X-ENDLIST');
  }
  expect(mainPlaylist('a', playlists)).toContain('a-2160.m3u8');
  await rm(dir, { recursive: true, force: true });
}, 120_000);
