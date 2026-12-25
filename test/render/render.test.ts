import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeArgv, probeArgv } from '../../src/render/pipeline.ts';
import { removeTree } from '../../src/render/remove.ts';
import { renderVideo } from '../../src/render/render.ts';
import { DockerSandbox, SandboxLimitError, SandboxTimeoutError } from '../../src/render/sandbox.ts';
import type { RenderSpec } from '../../src/render/spec.ts';
import { parseProbe } from '../../src/render/verify.ts';

const sandbox = new DockerSandbox({ image: process.env.RENDERER_IMAGE ?? 'projectm-renderer' });
/** For checking that nothing puts the video in /tmp, where a long one doesn't fit. */
const tinyTmp = new DockerSandbox({
  image: process.env.RENDERER_IMAGE ?? 'projectm-renderer',
  tmpMb: 0.1,
});
const preset = (name: string) => join(import.meta.dirname, 'presets', `${name}.milk`);
const spec: RenderSpec = { quality: '720p', fps: 30, presetSeconds: 3 };

let dir: string;
let audio: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'render-test-'));
  // The name checks that nothing on the way treats it as shell or CSV.
  audio = join(dir, `it's a "song", $(live) .mp3`);
  const made = await sandbox.run({
    argv: [
      ...(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=110:duration=9'] as const),
      ...['-af', 'tremolo=f=2:d=0.9', '-ac', '1', '-f', 'mp3', '-'],
    ],
    mounts: [],
    timeoutMs: 30_000,
  });
  await writeFile(audio, made.stdout);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** Which of red, green and blue is strongest at a given second, in part of the picture. */
async function colorAt(video: string, second: number, crop = 'iw:ih'): Promise<string | undefined> {
  const { stdout } = await sandbox.run({
    argv: [
      ...(['ffmpeg', '-v', 'error', '-ss', String(second), '-i', '/in/video'] as const),
      ...['-frames:v', '1', '-vf', `crop=${crop},scale=1:1,format=rgb24`, '-f', 'rawvideo', '-'],
    ],
    mounts: [{ host: video, container: '/in/video' }],
    timeoutMs: 30_000,
  });
  const strongest = [...stdout].indexOf(Math.max(...stdout));
  return ['red', 'green', 'blue'][strongest];
}

describe.concurrent('renderVideo', () => {
  it.each([3, 0])(
    'shows the presets in the given order for the given time, with %d s between them',
    async (transitionSeconds) => {
      const outputPath = join(dir, `order-${transitionSeconds}.mp4`);
      const result = await renderVideo(tinyTmp, {
        audioPath: audio,
        choosePresets: () => [preset('green'), preset('blue'), preset('red')],
        outputPath,
        spec: { ...spec, transitionSeconds },
        maxDurationSeconds: 60,
      });

      expect(result.durationSeconds).toBeCloseTo(9, 0);
      const colors = await Promise.all([2, 5, 8].map((second) => colorAt(outputPath, second)));
      expect(colors).toEqual(['green', 'blue', 'red']);
    },
  );

  it('reports how far it is, with a frame of that part', async () => {
    const seen: { seconds: number; frame: Buffer }[] = [];
    let last: unknown;
    const { cover } = await renderVideo(sandbox, {
      ...{ audioPath: audio, outputPath: join(dir, 'progress.mp4'), maxDurationSeconds: 60 },
      choosePresets: () => [preset('green'), preset('blue'), preset('red')],
      spec,
      onProgress: ({ seconds, durationSeconds, framePath }) => {
        expect(durationSeconds).toBeCloseTo(9, 0);
        if (framePath) seen.push({ seconds, frame: readFileSync(framePath) });
        last = { seconds, framePath };
      },
    });
    expect(last).toEqual({ seconds: expect.closeTo(9, 0), framePath: undefined });
    const seconds = seen.map((one) => one.seconds);
    expect(seconds.length).toBeGreaterThan(0);
    expect(seconds).toEqual([...new Set(seconds)].sort((a, b) => a - b));
    for (const frame of [...seen.map((one) => one.frame), cover ?? Buffer.alloc(0)]) {
      // Whole JPEGs, from the first marker to the last.
      expect(frame.subarray(0, 2).toString('hex')).toBe('ffd8');
      expect(frame.subarray(-2).toString('hex')).toBe('ffd9');
      expect(frame.length).toBeLessThan(200_000);
    }
  });

  /** How much the brightness changes in a video of this sound, with a preset that shows the bass. */
  async function spreadOf(name: string, sound: string, reaction: 'normal' | 'strong') {
    const { stdout } = await sandbox.run({
      argv: [
        ...(['ffmpeg', '-v', 'error', '-f', 'lavfi'] as const),
        ...['-i', `aevalsrc='${sound}':d=8`, '-f', 'mp3', '-'],
      ],
      mounts: [],
      timeoutMs: 30_000,
    });
    const [audioPath, outputPath] = [join(dir, `${name}.mp3`), join(dir, `${name}.mp4`)];
    await writeFile(audioPath, stdout);
    await renderVideo(sandbox, {
      ...{ audioPath, outputPath, maxDurationSeconds: 60 },
      choosePresets: () => [preset('bass')],
      spec: { ...spec, reaction, transitionSeconds: 0 },
    });
    const { stdout: frames } = await sandbox.run({
      argv: [
        ...(['ffmpeg', '-v', 'error', '-ss', '3', '-i', '/in/video'] as const),
        ...['-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-'],
      ],
      mounts: [{ host: outputPath, container: '/in/video' }],
      timeoutMs: 30_000,
    });
    const mean = frames.reduce((sum, value) => sum + value, 0) / frames.length;
    return Math.sqrt(frames.reduce((sum, value) => sum + (value - mean) ** 2, 0) / frames.length);
  }

  it('shows the beat of a drum under other sounds when the reaction is strong', async () => {
    const drum = '0.3*sin(2*PI*60*t)*lt(mod(t,0.5),0.15)+0.25*sin(2*PI*2000*t)';
    const [normal, strong] = await Promise.all([
      spreadOf('drum-normal', drum, 'normal'),
      spreadOf('drum-strong', drum, 'strong'),
    ]);
    expect(strong).toBeGreaterThan(normal * 2);
  });

  it('still moves with a quiet song without any lows when the reaction is strong', async () => {
    const notes = '0.12*sin(2*PI*440*t)*exp(-5*mod(t,0.5))';
    const [normal, strong] = await Promise.all([
      spreadOf('quiet-normal', notes, 'normal'),
      spreadOf('quiet-strong', notes, 'strong'),
    ]);
    expect(strong).toBeGreaterThan(normal * 0.7);
    expect(strong).toBeGreaterThan(10);
  });

  it('shows a single preset for the whole song', async () => {
    const outputPath = join(dir, 'single.mp4');
    await renderVideo(sandbox, {
      audioPath: audio,
      choosePresets: () => [preset('blue')],
      outputPath,
      spec: { ...spec, fps: 60 },
      maxDurationSeconds: 60,
    });

    expect(await Promise.all([1, 4, 8].map((s) => colorAt(outputPath, s)))).toEqual([
      'blue',
      'blue',
      'blue',
    ]);
    const probed = await sandbox.run({
      argv: probeArgv('/in/video'),
      mounts: [{ host: outputPath, container: '/in/video' }],
      timeoutMs: 30_000,
    });
    const streams = parseProbe(probed.stdout.toString()).streams;
    expect(streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264']);
  });

  it('is the right way up', async () => {
    const outputPath = join(dir, 'upright.mp4');
    await renderVideo(sandbox, {
      audioPath: audio,
      choosePresets: () => [preset('top-red')],
      outputPath,
      spec,
      maxDurationSeconds: 60,
    });

    expect(await colorAt(outputPath, 4, 'iw:ih/5:0:0')).toBe('red');
    expect(await colorAt(outputPath, 4, 'iw:ih/5:0:ih*4/5')).toBe('blue');
  });

  it('opens the usual kinds of audio, and nothing more', async () => {
    const formats = await mkdtemp(join(dir, 'formats-'));
    const make = async (name: string, ...args: string[]) => {
      const input = ['-f', 'lavfi', '-i', 'sine=duration=2'];
      const made = await sandbox.run({
        argv: ['ffmpeg', '-v', 'error', ...input, ...args, `/out/${name}`],
        mounts: [{ host: formats, container: '/out', writable: true }],
        timeoutMs: 30_000,
      });
      expect(made.stderr).toBe('');
    };
    const decode = async (name: string) => {
      const { exitCode } = await sandbox.run({
        argv: normalizeArgv('/in/upload', '/out/audio.wav', 60),
        mounts: [
          { host: join(formats, name), container: '/in/upload' },
          { host: await mkdtemp(join(formats, 'out-')), container: '/out', writable: true },
        ],
        timeoutMs: 30_000,
      });
      return exitCode === 0;
    };
    await Promise.all([
      ...['a.mp3', 'a.wav', 'a.flac', 'a.aiff', 'a.m4a', 'a.aac', 'a.ogg'].map((name) =>
        make(name),
      ),
      make('a.opus', '-c:a', 'libopus'),
      make('a.webm', '-c:a', 'libopus'),
      make('alac.m4a', '-c:a', 'alac'),
      make('24bit.wav', '-c:a', 'pcm_s24le'),
      make('float.wav', '-c:a', 'pcm_f32le'),
      make('a.wma'),
    ]);
    await writeFile(join(formats, 'list.ffconcat'), "ffconcat version 1.0\nfile '/etc/passwd'\n");
    const names = (await readdir(formats)).filter((name) => !name.startsWith('out-')).sort();
    const opened = await Promise.all(names.map(decode));
    expect(names.filter((_, i) => !opened[i])).toEqual(['a.wma', 'list.ffconcat']);
  });

  it('refuses audio over the limit', async () => {
    const input = {
      audioPath: audio,
      choosePresets: () => [preset('red')],
      spec,
      maxDurationSeconds: 5,
    };
    await expect(
      renderVideo(sandbox, { ...input, outputPath: join(dir, 'long.mp4') }),
    ).rejects.toMatchObject({ code: 'audio_too_long' });
  });

  it('refuses a file that is not audio and leaves nothing behind', async () => {
    const input = { choosePresets: () => [preset('red')], spec, maxDurationSeconds: 60 };
    const junk = await mkdtemp(join(dir, 'junk-'));
    await expect(
      renderVideo(sandbox, {
        ...input,
        audioPath: preset('red'),
        outputPath: join(junk, 'out.mp4'),
      }),
    ).rejects.toMatchObject({ code: 'bad_audio' });
    expect(await readdir(junk)).toEqual([]);
  });
});

describe.concurrent('DockerSandbox', () => {
  it('has no network and a read-only root', async () => {
    const { stdout } = await sandbox.run({
      argv: ['sh', '-c', 'ls /sys/class/net; touch /opt/x 2>/dev/null || echo read-only; id -u'],
      mounts: [],
      timeoutMs: 30_000,
    });
    expect(stdout.toString().trim().split('\n')).toEqual([
      'lo',
      'read-only',
      String(process.getuid?.()),
    ]);
  });

  it('can always clean up after a tool', async () => {
    const out = await mkdtemp(join(dir, 'locked-'));
    const locking = sandbox.run({
      argv: ['sh', '-c', 'mkdir -p /out/a/b && echo x > /out/a/b/c && chmod 0 /out/a/b /out/a'],
      mounts: [{ host: out, container: '/out', writable: true }],
      timeoutMs: 30_000,
    });
    // Stopped for hiding files from us, if that is noticed before it is done.
    await locking.catch((error: unknown) => expect(error).toBeInstanceOf(SandboxLimitError));
    await expect(rm(out, { recursive: true, force: true })).rejects.toThrow('EACCES');
    await removeTree(out);
    await expect(readdir(out)).rejects.toThrow('ENOENT');
  });

  it('kills a command that hangs', async () => {
    const hang = sandbox.run({ argv: ['sleep', '60'], mounts: [], timeoutMs: 1500 });
    await expect(hang).rejects.toThrow(SandboxTimeoutError);
  });
});
