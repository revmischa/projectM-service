import { writeFile } from 'node:fs/promises';
import type { Sandbox } from '../src/render/sandbox.ts';

/** Writes a song that is always the same: a beat, a simple melody and some noise. */
export async function writeSong(sandbox: Sandbox, seconds: number, path: string): Promise<void> {
  const beat =
    '0.6*sin(2*PI*55*t)*exp(-6*mod(t,0.5))+0.2*sin(2*PI*(220+110*floor(mod(t,4)))*t)+0.15*(random(0)-0.5)*exp(-20*mod(t+0.25,0.5))';
  const song = await sandbox.run({
    argv: [
      ...(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i'] as const),
      ...[`aevalsrc='${beat}':s=44100:d=${seconds}`, '-f', 'mp3', '-'],
    ],
    mounts: [],
    timeoutMs: 60_000,
  });
  if (song.exitCode !== 0) throw new Error(song.stderr);
  await writeFile(path, song.stdout);
}
