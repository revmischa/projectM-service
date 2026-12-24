import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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
