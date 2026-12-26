import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { LAUNCH } from '../../src/render/pipeline.ts';
import { DockerSandbox } from '../../src/render/sandbox.ts';

const image = process.env.RENDERER_IMAGE ?? 'projectm-renderer';

it('stops what a killed process left running, and nothing else', async () => {
  const sandboxModule = join(import.meta.dirname, '../../src/render/sandbox.ts');
  const [owner, other] = [randomUUID(), randomUUID()];
  const command = (by: string) =>
    JSON.stringify({ argv: ['sleep', '60'], mounts: [], timeoutMs: 60_000, owner: by });
  const processes = [owner, other].map((by) =>
    spawn(process.execPath, [
      '-e',
      `import(${JSON.stringify(sandboxModule)}).then(({ DockerSandbox }) =>
         new DockerSandbox({ image: ${JSON.stringify(image)} }).run(${command(by)}))`,
    ]),
  );
  const running = (by: string) =>
    execFileSync('docker', ['ps', '-q', `--filter=label=projectm-owner=${by}`])
      .toString()
      .trim();
  const sandbox = new DockerSandbox({ image });
  try {
    for (const by of [owner, other]) {
      await expect.poll(() => running(by), { timeout: 20_000 }).not.toBe('');
    }
    for (const child of processes) child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(running(owner)).not.toBe('');

    await sandbox.killOwned(owner);
    expect(running(owner)).toBe('');
    expect(running(other)).not.toBe('');
  } finally {
    for (const child of processes) child.kill('SIGKILL');
    await sandbox.killOwned(owner);
    await sandbox.killOwned(other);
  }
});

it('limits how big a file can get', async () => {
  const sandbox = new DockerSandbox({ image, maxFileMb: 1 });
  const write = (kilobytes: number) =>
    sandbox.run({
      argv: ['dd', 'if=/dev/zero', 'of=/tmp/file', 'bs=1024', `count=${kilobytes}`],
      mounts: [],
      timeoutMs: 30_000,
    });
  expect((await write(1024)).exitCode).toBe(0);
  expect((await write(1025)).exitCode).not.toBe(0);
});

it('says at once that the renderer crashed', async () => {
  const pipeline = ['videotestsrc', 'is-live=true', '!', 'fakesink'];
  const crash = ['sh', '-c', '"$@" & sleep 2; kill -SEGV $!; wait $!', 'sh'] as const;
  const { exitCode, stderr } = await new DockerSandbox({ image }).run({
    argv: [...crash, ...LAUNCH, ...pipeline],
    mounts: [],
    timeoutMs: 30_000,
  });
  expect(exitCode, stderr).toBe(139);
});

it("doesn't look at all of GStreamer's plugins for each job", async () => {
  const gpu = process.env.RENDERER_GPU === 'true';
  // Only the end of a long stderr is kept, so the lines are picked in the sandbox.
  const list = 'gst-inspect-1.0 projectm 2>&1 >/dev/null | grep "attempt to load plugin"';
  const { exitCode, stdout, stderr } = await new DockerSandbox({ image, gpu }).run({
    argv: ['env', 'GST_DEBUG=GST_PLUGIN_LOADING:5', 'sh', '-c', list],
    mounts: [],
    gpu,
    timeoutMs: 30_000,
  });
  expect(exitCode, stderr).toBe(0);
  const loaded = [...stdout.toString().matchAll(/attempt to load plugin "?([^"\s]+)/g)]
    .map(([, path = '']) => basename(path))
    // Depends on when a folder of the image was unpacked, so it's looked at again after a pull.
    .filter((name) => name !== 'libgstgio.so');
  // NVIDIA's can't be on the saved list, see the Dockerfile. The other one is what we asked for.
  expect(new Set(loaded)).toEqual(new Set(['libgstnvcodec.so', 'libgstprojectm.so']));
});
