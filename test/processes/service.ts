// The whole service as its own process, with a renderer that only pretends.
// Settings are the usual ones, plus RENDER_MS, LEASE_MS, SLACK_MS and NO_DOCKER.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readParameter } from '../../src/aws.ts';
import { loadConfig } from '../../src/config.ts';
import type { Sandbox, SandboxCommand } from '../../src/render/sandbox.ts';
import { withSecrets } from '../../src/secrets.ts';
import { startServer } from '../../src/server.ts';

const SECONDS = 60;
const say = (message: string, details = {}) => {
  process.stdout.write(`${JSON.stringify({ message, ...details })}\n`);
};
const answer = (stdout: string | Buffer = '') => ({
  ...{ exitCode: 0, stdout: Buffer.from(stdout as string), stderr: '' },
});
let format = { width: 0, height: 0, fps: 0 };

async function run({ argv, mounts, signal, owner }: SandboxCommand) {
  const output = mounts.find((mount) => mount.writable)?.host ?? '';
  const line = argv.join(' ');
  if (argv[0] === 'gst-launch-1.0') {
    const [width = 0, height = 0, fps = 0] =
      /width=(\d+),height=(\d+),framerate=(\d+)/.exec(line)?.slice(1).map(Number) ?? [];
    format = { width, height, fps };
    say('rendering', { owner });
    await sleep(Number(process.env.RENDER_MS ?? 0), undefined, signal ? { signal } : {});
    await writeFile(join(output, 'video.mp4'), 'a video');
    return answer();
  }
  if (argv[0] === 'ffprobe') {
    const { width, height, fps } = format;
    const video = { codec_type: 'video', width, height, nb_frames: SECONDS * fps };
    const streams = [{ codec_type: 'audio' }, ...(line.includes('/in/file') ? [video] : [])];
    return answer(JSON.stringify({ format: { duration: SECONDS }, streams }));
  }
  if (line.includes('rawvideo')) {
    const frames = Array.from({ length: 30 }, (_, i) => Buffer.alloc(64 * 36, 20 + i * 7));
    return answer(Buffer.concat(frames));
  }
  // The commands that only print something get no folder.
  if (output) await writeFile(join(output, 'audio.wav'), 'sound');
  return answer();
}

const sandbox: Sandbox = {
  gpu: false,
  run,
  check: async () => {
    if (process.env.NO_DOCKER) throw new Error('No Docker');
  },
  killOwned: async (owner) => say('killed containers', { owner }),
};
const number = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const config = loadConfig(await withSecrets(process.env, readParameter));
const stop = await startServer(config, sandbox, say, {
  leaseMs: number('LEASE_MS', 3000),
  slackMs: number('SLACK_MS', 60_000),
});
process.once('SIGTERM', () => void stop().then(() => process.exit(0)));
