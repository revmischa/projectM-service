import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerSandbox, dockerArgs, SandboxTimeoutError } from '../../../src/render/sandbox.ts';

const command = { argv: ['tool', '--flag'] as [string, string], mounts: [], timeoutMs: 5000 };

describe('dockerArgs', () => {
  it('locks the container down', () => {
    const args = dockerArgs('job', { image: 'img' }, command);
    expect(args).toEqual(
      expect.arrayContaining([
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--env=LIBGL_ALWAYS_SOFTWARE=true',
      ]),
    );
    expect(args.slice(-3)).toEqual(['img', 'tool', '--flag']);
  });

  it('mounts read-only unless told otherwise, whatever the file is called', () => {
    const args = dockerArgs(
      'job',
      { image: 'img' },
      {
        ...command,
        mounts: [
          { host: '/a, "b"', container: '/in' },
          { host: '/c', container: '/out', writable: true },
        ],
      },
    );
    expect(args.filter((arg) => arg.startsWith('--mount'))).toEqual([
      '--mount=type=bind,"source=/a, ""b""",target=/in,readonly',
      '--mount=type=bind,"source=/c",target=/out',
    ]);
  });

  it('uses the GPU instead of software rendering when asked', () => {
    const args = dockerArgs('job', { image: 'img', gpu: true, cpus: 4 }, command);
    expect(args).toContain('--gpus=all');
    expect(args).toContain('--cpus=4');
    expect(args).not.toContain('--env=LIBGL_ALWAYS_SOFTWARE=true');
  });
});

describe('DockerSandbox', () => {
  let dir: string;
  let dockerPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sandbox-'));
    dockerPath = join(dir, 'docker');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function fakeDocker(script: string) {
    await writeFile(dockerPath, `#!/bin/sh\n${script}\n`);
    await chmod(dockerPath, 0o755);
    return new DockerSandbox({ image: 'img', dockerPath });
  }

  it('returns output and the exit code', async () => {
    const sandbox = await fakeDocker('echo out; echo oops >&2; exit 3');
    const result = await sandbox.run(command);
    expect(result).toEqual({ exitCode: 3, stdout: Buffer.from('out\n'), stderr: 'oops\n' });
  });

  it('kills the container, not just the client, on timeout', async () => {
    const sandbox = await fakeDocker(`
      if [ "$1" = kill ]; then echo "$2" > ${dir}/killed; kill "$(cat ${dir}/pid)"; exit; fi
      echo $$ > ${dir}/pid; exec sleep 30`);
    await expect(sandbox.run({ ...command, timeoutMs: 200 })).rejects.toThrow(SandboxTimeoutError);
    expect(await readFile(join(dir, 'killed'), 'utf8')).toMatch(/^projectm-/);
  });

  it('stops a command that floods its output', async () => {
    const sandbox = await fakeDocker(`
      if [ "$1" = kill ]; then kill "$(cat ${dir}/pid)"; exit; fi
      echo $$ > ${dir}/pid; exec cat /dev/zero`);
    await expect(sandbox.run(command)).rejects.toThrow('Too much output');
  });

  it('fails when docker is missing', async () => {
    const sandbox = new DockerSandbox({ image: 'img', dockerPath: join(dir, 'nope') });
    await expect(sandbox.run(command)).rejects.toThrow('ENOENT');
  });
});
