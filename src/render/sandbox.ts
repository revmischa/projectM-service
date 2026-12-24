import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface Mount {
  host: string;
  container: string;
  writable?: boolean;
}

export interface SandboxCommand {
  argv: [string, ...string[]];
  mounts: Mount[];
  timeoutMs: number;
}

export interface SandboxResult {
  exitCode: number;
  stdout: Buffer;
  /** The last few kilobytes, which is where the error is. */
  stderr: string;
}

/** Runs media tools on untrusted files. */
export interface Sandbox {
  readonly gpu: boolean;
  run(command: SandboxCommand): Promise<SandboxResult>;
}

export class SandboxTimeoutError extends Error {
  override name = 'SandboxTimeoutError';
}

export interface DockerSandboxOptions {
  image: string;
  cpus?: number;
  memoryMb?: number;
  /** Space in /tmp, which uses memory. Anything big belongs in a mount. */
  tmpMb?: number;
  /** Render with the host's NVIDIA GPU. Needs the NVIDIA container toolkit. */
  gpu?: boolean;
  dockerPath?: string;
}

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;

/**
 * One throwaway container per command: no network, no capabilities, a read-only
 * root, and only the mounts it is given.
 */
export class DockerSandbox implements Sandbox {
  readonly gpu: boolean;
  readonly #options: DockerSandboxOptions;

  constructor(options: DockerSandboxOptions) {
    this.#options = options;
    this.gpu = options.gpu ?? false;
  }

  async run(command: SandboxCommand): Promise<SandboxResult> {
    const name = `projectm-${randomUUID()}`;
    const docker = this.#options.dockerPath ?? 'docker';
    const child = spawn(docker, dockerArgs(name, this.#options, command), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Killing the docker client leaves the container running, so kill that.
    return collect(child, command.timeoutMs, () => {
      spawn(docker, ['kill', name], { stdio: 'ignore' }).on('error', () => child.kill('SIGKILL'));
    });
  }
}

export function dockerArgs(
  name: string,
  options: DockerSandboxOptions,
  { argv, mounts }: SandboxCommand,
): string[] {
  return [
    'run',
    '--rm',
    '--init',
    `--name=${name}`,
    '--network=none',
    '--read-only',
    `--tmpfs=/tmp:size=${Math.round((options.tmpMb ?? 256) * 1024)}k,mode=1777`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=512',
    `--memory=${options.memoryMb ?? 6144}m`,
    ...(options.cpus ? [`--cpus=${options.cpus}`] : []),
    // Same user as the worker, so it can read and delete what comes out.
    `--user=${process.getuid?.() ?? 65534}:${process.getgid?.() ?? 65534}`,
    ...(options.gpu
      ? ['--gpus=all', '--env=NVIDIA_DRIVER_CAPABILITIES=graphics,video,compute,utility']
      : ['--env=LIBGL_ALWAYS_SOFTWARE=true']),
    ...mounts.map(mountArg),
    options.image,
    ...argv,
  ];
}

/** Docker parses this as CSV, and file names can have commas and quotes. */
function mountArg({ host, container, writable }: Mount): string {
  const source = `"source=${host.replaceAll('"', '""')}"`;
  return `--mount=type=bind,${source},target=${container}${writable ? '' : ',readonly'}`;
}

function collect(child: ChildProcess, timeoutMs: number, kill: () => void): Promise<SandboxResult> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let failure: Error | undefined;
    const fail = (error: Error) => {
      if (failure) return;
      failure = error;
      kill();
    };
    const timer = setTimeout(
      () => fail(new SandboxTimeoutError(`Timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) fail(new Error('Too much output'));
      else stdout.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MAX_STDERR_CHARS);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolve({ exitCode: code ?? -1, stdout: Buffer.concat(stdout), stderr });
    });
  });
}
