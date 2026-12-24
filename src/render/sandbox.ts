import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export interface Mount {
  host: string;
  container: string;
  writable?: boolean;
}

export interface SandboxCommand {
  argv: [string, ...string[]];
  mounts: Mount[];
  timeoutMs: number;
  /** Hand over the GPU, if there is one. Not for steps that open an upload. */
  gpu?: boolean;
  /** Stops the command early. */
  signal?: AbortSignal;
  /** Who started it, for `killOwned`. */
  owner?: string;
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
  /** Throws if commands can't run at the moment. */
  check?(): Promise<void>;
  /** Stops what a process that died has left running. */
  killOwned?(owner: string): Promise<void>;
  /** Stops whatever is still running after its time. */
  killExpired?(): Promise<void>;
}

export class SandboxTimeoutError extends Error {
  override name = 'SandboxTimeoutError';
}

export class SandboxStoppedError extends Error {
  override name = 'SandboxStoppedError';
}

/** The tool wrote more than any tool should. */
export class SandboxLimitError extends Error {
  override name = 'SandboxLimitError';
}

/** The sandbox itself doesn't work. The files and the tool have nothing to do with it. */
export class SandboxBrokenError extends Error {
  override name = 'SandboxBrokenError';
}

/** What the sandbox has to know about the job its commands belong to. */
export interface SandboxJob {
  owner: string;
  signal: AbortSignal;
  /** Called with how long the next step may take. */
  allow: (ms: number) => void;
}

/** The same sandbox, for the commands of one job. */
export function sandboxFor(sandbox: Sandbox, { owner, signal, allow }: SandboxJob): Sandbox {
  return {
    gpu: sandbox.gpu,
    run: async (command) => {
      allow(command.timeoutMs);
      const result = await sandbox.run({ ...command, owner, signal });
      allow(0);
      return result;
    },
  };
}

export interface DockerSandboxOptions {
  image: string;
  cpus?: number;
  memoryMb?: number;
  /** Space in /tmp, which uses memory. Anything big belongs in a mount. */
  tmpMb?: number;
  /** The largest file a tool can write. The longest video in the best quality is about 9 GB. */
  maxFileMb?: number;
  /** All files of a tool together. A video is written twice, to put its index at the front. */
  maxOutputMb?: number;
  /** Render with the host's NVIDIA GPU. Needs the NVIDIA container toolkit. */
  gpu?: boolean;
  /** Refuse to work if getting out of a container would mean being root on this machine. */
  rootlessOnly?: boolean;
  dockerPath?: string;
  /** How long Docker gets to stop a container before we stop waiting for it. */
  killGraceMs?: number;
}

const OWNER_LABEL = 'projectm-owner';
/** When it should be gone, in seconds since 1970. */
const UNTIL_LABEL = 'projectm-until';
/** Any other Docker command is done in a moment, or something is wrong. */
const DOCKER_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 4 * 1024 * 1024;
const KEPT_STDERR_CHARS = 8 * 1024;
const MAX_FILES = 100;
const WATCH_MS = 1000;

/**
 * One throwaway container per command: no network, no capabilities, a read-only
 * root, and only the mounts it is given.
 */
export class DockerSandbox implements Sandbox {
  readonly gpu: boolean;
  readonly #options: DockerSandboxOptions;
  #host: Promise<string> | undefined;
  #rootless: Promise<boolean> | undefined;

  constructor(options: DockerSandboxOptions) {
    this.#options = options;
    this.gpu = options.gpu ?? false;
  }

  async run(command: SandboxCommand): Promise<SandboxResult> {
    if (command.signal?.aborted) throw new SandboxStoppedError('Stopped before it started');
    const name = `projectm-${randomUUID()}`;
    const docker = this.#options.dockerPath ?? 'docker';
    const rootless = await this.#checkedRootless();
    const host = await this.#hostArg();
    if (command.signal?.aborted) throw new SandboxStoppedError('Stopped before it started');
    const args = dockerArgs(name, { ...this.#options, rootless }, command);
    const child = spawn(docker, [host, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Killing the docker client leaves the container running, so kill that.
    const kill = () => {
      const options = {
        stdio: 'ignore',
        timeout: DOCKER_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      } as const;
      spawn(docker, [host, 'kill', name], options).on('error', () => {});
    };
    const maxBytes = (this.#options.maxOutputMb ?? 24_576) * 1024 * 1024;
    const result = await collect(child, command, {
      kill,
      graceMs: this.#options.killGraceMs ?? 5000,
      tooMuch: () => writtenTooMuch(command.mounts, maxBytes),
    });
    // Docker's own codes: it failed, or the tool can't be started or isn't in the image.
    if (result.exitCode >= 125 && result.exitCode <= 127) {
      throw new SandboxBrokenError(`Docker exited with ${result.exitCode}: ${result.stderr}`);
    }
    return result;
  }

  /**
   * Which Docker to talk to, looked up once. Every command would otherwise choose again, and
   * what is right for one Docker can be wrong for another.
   */
  #hostArg(): Promise<string> {
    this.#host ??= this.#execute('context', 'inspect', '--format={{.Endpoints.docker.Host}}').then(
      (host) => `--host=${host.trim()}`,
      (error: unknown) => {
        this.#host = undefined;
        throw error;
      },
    );
    return this.#host;
  }

  async #checkedRootless(): Promise<boolean> {
    const rootless = await this.isRootless();
    if (this.#options.rootlessOnly && !rootless) {
      throw new SandboxBrokenError(
        'Docker runs as root. See "Rendering on another machine" in docs/OPERATIONS.md',
      );
    }
    return rootless;
  }

  /** Whether Docker itself runs as a normal user. Then so does `root` in a container. */
  isRootless(): Promise<boolean> {
    this.#rootless ??= this.#docker('info', '--format={{json .SecurityOptions}}').then(
      (options) => options.includes('name=rootless'),
      (error: unknown) => {
        this.#rootless = undefined;
        throw error;
      },
    );
    return this.#rootless;
  }

  async check(): Promise<void> {
    this.#rootless = undefined;
    await this.#checkedRootless();
    await this.#docker('image', 'inspect', '--format={{.Id}}', this.#options.image);
  }

  async killOwned(owner: string): Promise<void> {
    const list = async () =>
      (await this.#docker('ps', '-aq', `--filter=label=${OWNER_LABEL}=${owner}`))
        .split('\n')
        .filter(Boolean);
    const ids = await list();
    if (ids.length === 0) return;
    // Fails if one of them ends by itself just now, so what counts is what is left.
    await this.#docker('rm', '-f', ...ids).catch(() => {});
    if ((await list()).length > 0) throw new SandboxBrokenError('Could not stop old containers');
  }

  async killExpired(): Promise<void> {
    const format = `--format={{.ID}} {{.Label "${UNTIL_LABEL}"}}`;
    const lines = await this.#docker('ps', '-a', `--filter=label=${UNTIL_LABEL}`, format);
    const expired = lines
      .split('\n')
      .map((line) => line.split(' '))
      .filter(([id, until]) => id && Number(until) < Date.now() / 1000)
      .map(([id]) => id as string);
    if (expired.length > 0) await this.#docker('rm', '-f', ...expired);
  }

  async #docker(...args: string[]): Promise<string> {
    return this.#execute(await this.#hostArg(), ...args);
  }

  async #execute(...args: string[]): Promise<string> {
    const options = { timeout: DOCKER_TIMEOUT_MS, killSignal: 'SIGKILL' } as const;
    try {
      return (await promisify(execFile)(this.#options.dockerPath ?? 'docker', args, options))
        .stdout;
    } catch (error) {
      throw new SandboxBrokenError(`docker ${args.find((arg) => !arg.startsWith('--'))} failed`, {
        cause: error,
      });
    }
  }
}

export function dockerArgs(
  name: string,
  options: DockerSandboxOptions & { rootless?: boolean },
  { argv, mounts, owner, timeoutMs, gpu }: SandboxCommand,
): string[] {
  return [
    'run',
    '--rm',
    '--init',
    `--name=${name}`,
    ...(owner ? [`--label=${OWNER_LABEL}=${owner}`] : []),
    `--label=${UNTIL_LABEL}=${Math.ceil((Date.now() + timeoutMs) / 1000) + 60}`,
    // Everything a tool says would otherwise also go to a file that nothing limits.
    '--log-driver=none',
    '--network=none',
    '--read-only',
    `--tmpfs=/tmp:size=${Math.round((options.tmpMb ?? 256) * 1024)}k,mode=1777`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=512',
    `--memory=${options.memoryMb ?? 6144}m`,
    `--memory-swap=${options.memoryMb ?? 6144}m`,
    `--ulimit=fsize=${Math.round((options.maxFileMb ?? 12_288) * 1024 * 1024)}`,
    ...(options.cpus ? [`--cpus=${options.cpus}`] : []),
    // Same user as the worker, so it can read and delete what comes out. That is what 0 means in
    // rootless Docker, where any other number is a user who can't read our files.
    options.rootless
      ? '--user=0:0'
      : `--user=${process.getuid?.() ?? 65534}:${process.getgid?.() ?? 65534}`,
    ...(options.gpu && gpu
      ? [
          '--gpus=all',
          '--env=NVIDIA_DRIVER_CAPABILITIES=graphics,video,compute,utility',
          // Fail when the driver doesn't work. Otherwise OpenGL quietly draws on the CPU.
          '--env=__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json',
        ]
      : ['--env=LIBGL_ALWAYS_SOFTWARE=true']),
    ...mounts.map(mountArg),
    options.image,
    // `collect` keeps the time. This one is for when our process is gone.
    ...['timeout', '--kill-after=10', String(Math.ceil(timeoutMs / 1000) + 30)],
    ...argv,
  ];
}

/** Docker parses this as CSV, and file names can have commas and quotes. */
function mountArg({ host, container, writable }: Mount): string {
  const source = `"source=${host.replaceAll('"', '""')}"`;
  return `--mount=type=bind,${source},target=${container}${writable ? '' : ',readonly'}`;
}

/** A tool can write many files that are each small enough. */
async function writtenTooMuch(mounts: Mount[], maxBytes: number): Promise<boolean> {
  let bytes = 0;
  let files = 0;
  const count = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      // It may just be gone again. Otherwise something is being hidden from us.
      if (error.code !== 'ENOENT') files = Number.POSITIVE_INFINITY;
      return [];
    });
    files += entries.length;
    if (files > MAX_FILES) return;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await count(path);
      else
        bytes += await lstat(path).then(
          ({ blocks }) => blocks * 512,
          () => 0,
        );
    }
  };
  for (const { host, writable } of mounts) if (writable) await count(host);
  return files > MAX_FILES || bytes > maxBytes;
}

interface Watch {
  kill: () => void;
  /** How long Docker gets to stop the container. */
  graceMs: number;
  tooMuch: () => Promise<boolean>;
}

function collect(
  child: ChildProcess,
  { timeoutMs, signal }: SandboxCommand,
  { kill, graceMs, tooMuch }: Watch,
): Promise<SandboxResult> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let stderrBytes = 0;
    let failure: Error | undefined;
    let killing: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const fail = (error: Error) => {
      if (failure) return;
      failure = error;
      kill();
      // Again, since the container may not have existed yet the first time.
      killing = setInterval(kill, 1000);
      grace = setTimeout(() => {
        done();
        child.kill('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(new SandboxBrokenError('Docker did not stop the container', { cause: error }));
      }, graceMs);
    };
    const stop = () => fail(new SandboxStoppedError('Stopped'));
    const timer = setTimeout(
      () => fail(new SandboxTimeoutError(`Timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    signal?.addEventListener('abort', stop);
    const watching = setInterval(async () => {
      if (await tooMuch()) fail(new SandboxLimitError('Too many or too large files'));
    }, WATCH_MS);
    const done = () => {
      clearTimeout(timer);
      clearInterval(watching);
      clearInterval(killing);
      clearTimeout(grace);
      signal?.removeEventListener('abort', stop);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) fail(new SandboxLimitError('Too much output'));
      else stdout.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-KEPT_STDERR_CHARS);
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_STDERR_BYTES) fail(new SandboxLimitError('Too many messages'));
    });
    child.on('error', (error) => {
      done();
      reject(new SandboxBrokenError(`Could not run Docker: ${error.message}`, { cause: error }));
    });
    child.on('close', (code) => {
      done();
      if (failure) return reject(failure);
      if (code === null) {
        // Something killed the docker client. The container doesn't notice that.
        kill();
        return reject(new SandboxBrokenError('The docker client was killed'));
      }
      resolve({ exitCode: code, stdout: Buffer.concat(stdout), stderr });
    });
  });
}
