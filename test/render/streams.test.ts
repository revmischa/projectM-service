import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DockerSandbox } from '../../src/render/sandbox.ts';
import { CODECS, STREAMS, streamArgs, streamName } from '../../src/render/streams.ts';

// Without a GPU, 4K takes so long that the other tests run out of time.
const gpu = process.env.RENDERER_GPU === 'true';
const streams = STREAMS.filter(({ height }) => gpu || height < 2160);
const image = process.env.RENDERER_IMAGE ?? 'projectm-renderer';
const sandbox = new DockerSandbox({ image, gpu });
let dir: string;

async function run(tool: string, ...args: string[]) {
  const mounts = [{ host: dir, container: '/to', writable: true }];
  const argv: [string, ...string[]] = [tool, '-v', 'error', ...args];
  const { exitCode, stderr, stdout } = await sandbox.run({ argv, mounts, gpu, timeoutMs: 100_000 });
  // x265 also writes there that the sandbox doesn't let it pin its memory.
  expect(exitCode, stderr).toBe(0);
  return stdout.toString();
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'streams-test-'));
  const picture = ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=60:duration=5'];
  const sound = ['-f', 'lavfi', '-i', 'sine=duration=5'];
  await run('ffmpeg', ...picture, ...sound, '-c:v', 'libx264', '-c:a', 'aac', '/to/in.mp4');
}, 60_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

it.each(CODECS)(
  'makes streams in %s whose parts start at the same moments',
  async (codec) => {
    // In one run, as with a GPU.
    const outputs = streams.flatMap((stream) =>
      streamArgs({ folder: '/to', id: 'a', codec, stream, gpu }),
    );
    await run('ffmpeg', '-i', '/to/in.mp4', ...outputs);
    for (const stream of streams) {
      const name = streamName('a', codec, stream);
      const playlist = await readFile(join(dir, `${name}.m3u8`), 'utf8');
      const lengths = [...playlist.matchAll(/^#EXTINF:([\d.]+)/gm)].map(([, s]) => Number(s));
      expect(lengths.map((seconds) => Math.round(seconds))).toEqual([4, 1]);
      expect(playlist).toContain('#EXT-X-ENDLIST');
      const show = ['-select_streams', 'v', '-show_entries', 'stream=codec_tag_string,level'];
      const [tag, level] = (await run('ffprobe', ...show, '-of', 'csv=p=0', `/to/${name}.mp4`))
        .trim()
        .split(',');
      // The list says what they are, and browsers go by that. HEVC counts levels in steps of 30.
      const [wanted] = stream[codec];
      expect(tag).toBe(codec === 'avc' ? 'avc1' : 'hvc1');
      expect(Number(level) / (codec === 'avc' ? 10 : 30)).toBeCloseTo(Number(wanted), 5);
    }
  },
  120_000,
);
