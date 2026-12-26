import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DockerSandbox,
  dockerArgs,
  SandboxBrokenError,
  SandboxLimitError,
  SandboxStoppedError,
  SandboxTimeoutError,
} from '../../../src/render/sandbox.ts';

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
        '--ulimit=fsize=12884901888',
      ]),
    );
    expect(args.slice(-2)).toEqual(['tool', '--flag']);
  });

  it('gives the container its own time limit, in case nobody is left to stop it', () => {
    const args = dockerArgs('job', { image: 'img' }, { ...command, owner: 'me' });
    expect(args.slice(args.indexOf('img'))).toEqual([
      ...['img', 'timeout', '--kill-after=10', '35', 'tool', '--flag'],
    ]);
    expect(args).toContain('--label=projectm-owner=me');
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
    const args = dockerArgs(
      'job',
      { image: 'img', gpu: true, cpus: 4 },
      {
        ...command,
        gpu: true,
      },
    );
    expect(args).toContain('--gpus=all');
    expect(args).toContain('--cpus=4');
    expect(args).not.toContain('--env=LIBGL_ALWAYS_SOFTWARE=true');
  });

  it('keeps the GPU away from steps that did not ask for it', () => {
    const args = dockerArgs('job', { image: 'img', gpu: true }, command);
    expect(args).not.toContain('--gpus=all');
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

  async function fakeDocker(script: string, security = '["name=seccomp,profile=builtin"]') {
    const setup = `
      if [ "$1" = context ]; then cat ${dir}/context 2>/dev/null || echo unix:///first; exit; fi
      host=$1; shift
      if [ "$1" = info ]; then echo '${security}'; exit; fi`;
    await writeFile(dockerPath, `#!/bin/sh\n${setup}\n${script}\n`);
    await chmod(dockerPath, 0o755);
    return new DockerSandbox({ image: 'img', dockerPath, killGraceMs: 1500 });
  }

  it('returns output and the exit code', async () => {
    const sandbox = await fakeDocker('echo out; echo oops >&2; exit 3');
    const result = await sandbox.run(command);
    expect(result).toEqual({ exitCode: 3, stdout: Buffer.from('out\n'), stderr: 'oops\n' });
  });

  it('runs tools as the user who runs Docker', async () => {
    const user = async (security?: string) => {
      const sandbox = await fakeDocker('echo "$@"', security);
      expect(await sandbox.isRootless()).toBe(security !== undefined);
      return (await sandbox.run(command)).stdout.toString().match(/--user=(\S+)/)?.[1];
    };
    expect(await user()).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
    expect(await user('["name=seccomp","name=rootless"]')).toBe('0:0');
  });

  it('stays with the Docker it started with', async () => {
    const sandbox = await fakeDocker('echo "$host"', '["name=rootless"]');
    const host = async () => (await sandbox.run(command)).stdout.toString().trim();
    expect(await host()).toBe('--host=unix:///first');
    await writeFile(join(dir, 'context'), 'unix:///second');
    await sandbox.check();
    expect(await host()).toBe('--host=unix:///first');
  });

  it('can insist on a rootless Docker', async () => {
    await fakeDocker('echo ran');
    const strict = new DockerSandbox({ image: 'img', dockerPath, rootlessOnly: true });
    await expect(strict.check()).rejects.toThrow('Docker runs as root');
    await expect(strict.run(command)).rejects.toThrow('Docker runs as root');
    await fakeDocker('echo ran', '["name=rootless"]');
    await strict.check();
    expect((await strict.run(command)).stdout.toString()).toBe('ran\n');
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

  it('stops a command that floods its messages, or writes too many or too large files', async () => {
    const script = (work: string) => `
      if [ "$1" = kill ]; then kill "$(cat ${dir}/pid)"; exit; fi
      echo $$ > ${dir}/pid; ${work}`;
    const flood = await fakeDocker(script('exec cat /dev/zero >&2'));
    await expect(flood.run(command)).rejects.toThrow('Too many messages');

    const mounts = [{ host: join(dir, 'out'), container: '/out', writable: true }];
    await mkdir(join(dir, 'out/sub'), { recursive: true });
    const large = 'head -c 3000000 /dev/zero > out/sub/a; exec sleep 30';
    await fakeDocker(script(`cd ${dir}; ${large}`));
    const small = new DockerSandbox({
      image: 'img',
      dockerPath,
      killGraceMs: 1500,
      maxOutputMb: 2,
    });
    await expect(small.run({ ...command, mounts })).rejects.toThrow(SandboxLimitError);

    const many = 'for i in $(seq 200); do : > out/$i; done; exec sleep 30';
    const sandbox = await fakeDocker(script(`cd ${dir}; ${many}`));
    await expect(sandbox.run({ ...command, mounts })).rejects.toThrow(SandboxLimitError);
  });

  it('is broken, not done, when something kills the docker client', async () => {
    const sandbox = await fakeDocker(`
      if [ "$1" = kill ]; then echo "$2" > ${dir}/killed; exit; fi
      kill -9 $$`);
    await expect(sandbox.run(command)).rejects.toThrow(SandboxBrokenError);
    await expect
      .poll(() => readFile(join(dir, 'killed'), 'utf8').catch(() => ''))
      .toMatch(/^projectm-/);
  });

  it('removes containers that are past their time', async () => {
    const sandbox = await fakeDocker(`
      echo "$@" >> ${dir}/calls
      if [ "$1" = ps ]; then echo "old 1000"; echo "new 99999999999"; fi`);
    await sandbox.killExpired();
    const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n');
    expect(calls.slice(1)).toEqual(['rm -f old']);
  });

  it('stops waiting for a docker client that hangs', async () => {
    const sandbox = await fakeDocker('[ "$1" = kill ] && exit 1; exec sleep 30');
    const started = Date.now();
    await expect(sandbox.run({ ...command, timeoutMs: 200 })).rejects.toThrow(SandboxBrokenError);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('stops when told to, even if the container took a moment to exist', async () => {
    const sandbox = await fakeDocker(`
      if [ "$1" = kill ]; then
        [ -e ${dir}/tried ] || { touch ${dir}/tried; exit 1; }
        kill "$(cat ${dir}/pid)"; exit
      fi
      echo $$ > ${dir}/pid; touch ${dir}/running; exec sleep 30`);
    const stop = new AbortController();
    const running = sandbox.run({ ...command, signal: stop.signal });
    await expect.poll(() => readFile(join(dir, 'running')).then(Boolean, () => false)).toBe(true);
    stop.abort();
    await expect(running).rejects.toThrow(SandboxStoppedError);
    await expect(sandbox.run({ ...command, signal: stop.signal })).rejects.toThrow('Stopped');
  });

  it("tells a failure of docker's own from one of the tool", async () => {
    const sandbox = await fakeDocker('echo "no such image" >&2; exit 125');
    await expect(sandbox.run(command)).rejects.toThrow(SandboxBrokenError);
    await expect(sandbox.check()).rejects.toThrow('docker image failed');
    const missing = new DockerSandbox({ image: 'img', dockerPath: join(dir, 'nope') });
    await expect(missing.run(command)).rejects.toThrow('docker context failed');
  });

  it('removes the containers of one owner', async () => {
    const sandbox = await fakeDocker(`
      echo "$@" >> ${dir}/calls
      if [ "$1" = ps ] && ! [ -e ${dir}/gone ]; then echo one; echo two; fi
      if [ "$1" = rm ]; then touch ${dir}/gone; exit 1; fi`);
    await sandbox.killOwned('me');
    const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n');
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe('ps -aq --filter=label=projectm-owner=me');
    expect(calls[1]).toBe('rm -f one two');
  });

  it('says so when old containers stay', async () => {
    const sandbox = await fakeDocker('[ "$1" = ps ] && echo one; exit 0');
    await expect(sandbox.killOwned('me')).rejects.toThrow('Could not stop old containers');
  });

  it('goes on when Docker lists a container that is not there anymore', async () => {
    const ghost = (answer: string) =>
      fakeDocker(`
        if [ "$1" = ps ]; then echo 395bb54c774a; exit; fi
        if [ "$1" = rm ]; then exit; fi
        echo '${answer}' >&2; exit 1`);
    await (await ghost('Error response from daemon: No such container: 395bb54c774a')).killOwned(
      'me',
    );
    await expect((await ghost('permission denied')).killOwned('me')).rejects.toThrow('failed');
  });
});
