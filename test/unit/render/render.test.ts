import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { THUMBNAIL_BYTES } from '../../../src/render/pipeline.ts';
import {
  CrashedError,
  type RenderError,
  type RenderInput,
  renderTimeoutMs,
  renderVideo,
} from '../../../src/render/render.ts';
import {
  type Sandbox,
  type SandboxCommand,
  type SandboxResult,
  SandboxTimeoutError,
} from '../../../src/render/sandbox.ts';
import { OURS } from '../../../src/service/troubles.ts';

const ok = (stdout: Buffer | string = ''): SandboxResult => ({
  exitCode: 0,
  stdout: Buffer.from(stdout),
  stderr: '',
});
const slow = () => {
  throw new SandboxTimeoutError('slow');
};
const failed: SandboxResult = { exitCode: 1, stdout: Buffer.alloc(0), stderr: 'it broke' };
const moving = Buffer.concat([0, 40, 80, 120].map((v) => Buffer.alloc(THUMBNAIL_BYTES, v)));

/** Answers like the real tools would for a good ten second song, unless overridden. */
class FakeSandbox implements Sandbox {
  gpu = false;
  commands: SandboxCommand[] = [];
  presetOrder: string[] = [];
  normalize: () => SandboxResult = ok;
  /** Runs after a tool has written its file. */
  tamper: (file: string) => Promise<void> = async () => {};
  duration = 10;
  render: () => SandboxResult = ok;
  probeVideo: () => SandboxResult = () =>
    ok(
      JSON.stringify({
        format: { duration: '10.0' },
        streams: [
          { codec_type: 'video', width: 1280, height: 720, nb_frames: '300' },
          { codec_type: 'audio' },
        ],
      }),
    );
  thumbnails = moving;
  cover: () => SandboxResult = () => ok('a cover');

  async run(command: SandboxCommand): Promise<SandboxResult> {
    this.commands.push(command);
    const host = (container: string) =>
      command.mounts.find((mount) => mount.container === container)?.host ?? '';
    const [tool] = command.argv;
    if (tool === 'gst-launch-1.0') {
      const dir = host('/in/presets');
      for (const name of (await readdir(dir)).sort()) {
        this.presetOrder.push(await readFile(join(dir, name), 'utf8'));
      }
      await writeFile(join(host('/out'), 'video.mp4'), 'the video');
      await this.tamper(join(host('/out'), 'video.mp4'));
      return this.render();
    }
    if (tool === 'ffprobe') {
      return host('/in/file').endsWith('.wav')
        ? ok(JSON.stringify({ format: { duration: String(this.duration) }, streams: [] }))
        : this.probeVideo();
    }
    if (command.argv.includes('mjpeg')) return this.cover();
    if (command.argv.includes('-skip_frame')) return ok(this.thumbnails);
    await writeFile(join(host('/out'), 'audio.wav'), 'the audio');
    await this.tamper(join(host('/out'), 'audio.wav'));
    return this.normalize();
  }
}

let dir: string;
let sandbox: FakeSandbox;
let input: RenderInput;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'render-'));
  sandbox = new FakeSandbox();
  for (const name of ['a', 'b']) await writeFile(join(dir, `${name}.milk`), name);
  input = {
    audioPath: join(dir, 'song'),
    choosePresets: () => ['b', 'a', 'b'].map((name) => join(dir, `${name}.milk`)),
    outputPath: join(dir, 'out.mp4'),
    spec: { quality: '720p', fps: 30, presetSeconds: 5 },
    maxDurationSeconds: 60,
  };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const renderCommand = () => sandbox.commands.find(({ argv }) => argv[0] === 'gst-launch-1.0');

describe('renderVideo', () => {
  it('renders the presets in order and cleans up', async () => {
    const result = await renderVideo(sandbox, input);
    expect(result.durationSeconds).toBe(10);
    expect(sandbox.presetOrder).toEqual(['b', 'a', 'b']);
    expect(renderCommand()?.argv).toContain('preset-duration=5');
    expect((await readdir(dir)).sort()).toEqual(['a.milk', 'b.milk', 'out.mp4']);
  });

  it('takes a cover, and does without if that fails', async () => {
    expect((await renderVideo(sandbox, input)).cover?.toString()).toBe('a cover');
    for (const cover of [
      () => ({ ...ok('half a cov'), exitCode: 1 }),
      () => ok(''),
      () => {
        throw new SandboxTimeoutError('slow');
      },
    ]) {
      sandbox.cover = cover;
      expect(await renderVideo(sandbox, input)).not.toHaveProperty('cover');
    }
    sandbox.cover = () => {
      throw new Error('Docker is gone');
    };
    await expect(renderVideo(sandbox, input)).rejects.toThrow('Docker is gone');
  });

  it('tells a song that takes too long to decode from a render that does', async () => {
    const slow = () => {
      throw new SandboxTimeoutError('slow');
    };
    sandbox.render = slow;
    await expect(renderVideo(sandbox, input)).rejects.toMatchObject({ code: 'timeout' });
    sandbox.normalize = slow;
    const error = await renderVideo(sandbox, input).catch((it: RenderError) => it);
    expect(error).toMatchObject({ code: 'slow_audio' });
    expect(OURS.has((error as RenderError).code)).toBe(false);
  });

  it('never switches away from a single preset', async () => {
    await renderVideo(sandbox, { ...input, choosePresets: () => [join(dir, 'a.milk')] });
    expect(renderCommand()?.argv).toContain('preset-duration=0');
  });

  it('fades for as long as asked, but not for most of the time', async () => {
    const fade = async (transitionSeconds?: number) => {
      sandbox.commands.length = 0;
      await renderVideo(sandbox, { ...input, spec: { ...input.spec, transitionSeconds } });
      const cut = renderCommand()?.argv.find((arg) => arg.startsWith('soft-cut-duration='));
      return Number(cut?.split('=')[1]);
    };
    expect(await fade(0)).toBe(0);
    expect(await fade(1)).toBe(1);
    expect(await fade(10)).toBeCloseTo(5 / 3);
    expect(await fade()).toBeCloseTo(5 / 3);
  });

  it('changes the sound for the visuals only, and only when asked', async () => {
    await renderVideo(sandbox, input);
    expect(renderCommand()?.argv).not.toContain('equalizer-nbands');
    sandbox.commands.length = 0;
    await renderVideo(sandbox, { ...input, spec: { ...input.spec, reaction: 'strong' } });
    const argv: string[] = renderCommand()?.argv ?? [];
    expect(argv.indexOf('equalizer-nbands')).toBeGreaterThan(argv.lastIndexOf('audio.'));
    expect(argv.indexOf('equalizer-nbands')).toBeLessThan(argv.indexOf('projectm'));
    expect(argv.lastIndexOf('audio.')).toBeGreaterThan(argv.indexOf('avenc_aac'));
  });

  it('encodes on the GPU when there is one', async () => {
    sandbox.gpu = true;
    await renderVideo(sandbox, input);
    expect(renderCommand()?.argv).toContain('nvh264enc');
    // Nothing that opens the upload gets near the driver.
    expect(sandbox.commands.filter(({ gpu }) => gpu)).toEqual([renderCommand()]);
  });

  it.each<[string, () => void]>([
    ['bad_audio', () => (sandbox.normalize = () => failed)],
    ['bad_audio', () => (sandbox.duration = 0.2)],
    ['audio_too_long', () => (sandbox.duration = 61)],
    ['render_failed', () => (sandbox.render = () => failed)],
    ['render_failed', () => (sandbox.probeVideo = () => failed)],
    ['render_failed', () => (input.choosePresets = () => [])],
    ['bad_picture', () => (sandbox.thumbnails = Buffer.alloc(THUMBNAIL_BYTES * 5))],
    [
      'render_failed',
      () => (sandbox.probeVideo = () => ok(JSON.stringify({ format: {}, streams: [] }))),
    ],
    [
      'timeout',
      () => {
        sandbox.render = slow;
      },
    ],
    ['slow_audio', () => (sandbox.normalize = slow)],
    ['timeout', () => (sandbox.probeVideo = slow)],
  ])('fails with %s and leaves nothing behind', async (code, arrange) => {
    arrange();
    await expect(renderVideo(sandbox, input)).rejects.toMatchObject({ code });
    expect((await readdir(dir)).sort()).toEqual(['a.milk', 'b.milk']);
  });

  it.each([
    { exitCode: 139, gpu: true, isCrash: true },
    { exitCode: 134, gpu: true, isCrash: true },
    // Also what the kernel does when memory runs out.
    { exitCode: 137, gpu: true, isCrash: false },
    { exitCode: 1, gpu: true, isCrash: false },
    { exitCode: 139, gpu: false, isCrash: false },
  ])('tells a crash of the GPU from other failures: %o', async ({ exitCode, gpu, isCrash }) => {
    sandbox.gpu = gpu;
    sandbox.render = () => ({ ...failed, exitCode });
    const error = await renderVideo(sandbox, input).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: 'render_failed' });
    expect(error instanceof CrashedError).toBe(isCrash);
  });

  it('takes no crash over an upload for one of the GPU', async () => {
    sandbox.gpu = true;
    sandbox.normalize = () => ({ ...failed, exitCode: 139 });
    const error = await renderVideo(sandbox, input).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: 'bad_audio' });
    expect(error).not.toBeInstanceOf(CrashedError);
  });

  it.each([
    ['audio.wav', 'bad_audio'],
    ['video.mp4', 'render_failed'],
  ])('refuses %s if it is a link or missing', async (name, code) => {
    const secret = join(dir, 'secret');
    await writeFile(secret, 'secret');
    sandbox.tamper = async (file) => {
      if (!file.endsWith(name)) return;
      await rm(file);
      await symlink(secret, file);
    };
    await expect(renderVideo(sandbox, input)).rejects.toMatchObject({ code });
    sandbox.tamper = async (file) => (file.endsWith(name) ? rm(file) : undefined);
    await expect(renderVideo(sandbox, input)).rejects.toMatchObject({ code });
    expect(await readdir(dir)).not.toContain('out.mp4');
  });

  it('passes on failures of the sandbox itself', async () => {
    sandbox.render = () => {
      throw new Error('no docker');
    };
    await expect(renderVideo(sandbox, input)).rejects.toThrow('no docker');
  });
});

describe('renderTimeoutMs', () => {
  it('grows with quality, frame rate and length', () => {
    const spec = { quality: '1080p', fps: 30, presetSeconds: 5 } as const;
    expect(renderTimeoutMs(spec, 10)).toBe(200_000);
    expect(renderTimeoutMs({ ...spec, fps: 60 }, 10)).toBe(280_000);
    expect(renderTimeoutMs({ ...spec, quality: '4k' }, 10)).toBe(440_000);
  });

  it('never lets one video take most of a day', () => {
    const longest: RenderInput['spec'] = { quality: '4k', fps: 60, presetSeconds: 15 };
    expect(renderTimeoutMs(longest, 1200)).toBe(8 * 3_600_000);
    expect(renderTimeoutMs(longest, 1200, true)).toBe(3 * 3_600_000);
  });
});
