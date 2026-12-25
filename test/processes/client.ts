import { type ChildProcess, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { expect } from 'vitest';

export interface ServiceProcess {
  url: string;
  child: ChildProcess;
  /** What it logged so far. */
  logged: (message: string) => number;
  stop: (signal: NodeJS.Signals) => Promise<number | null>;
}

const started: ServiceProcess[] = [];

/** Starts the service as a process of its own and waits until it answers. */
export async function startService(
  dataDir: string,
  env: NodeJS.ProcessEnv = {},
  { presets = true } = {},
) {
  if (presets) await writePresets(dataDir);
  const port = await freePort();
  const script = join(import.meta.dirname, 'service.ts');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(port),
      STARTING_CREDITS: '5',
      DATABASE_URL: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
    lines.push(...output.split('\n').slice(0, -1));
    output = output.slice(output.lastIndexOf('\n') + 1);
  });
  child.stderr.on('data', (chunk) => lines.push(String(chunk)));
  const service: ServiceProcess = {
    url: `http://localhost:${port}`,
    child,
    logged: (message) => lines.filter((line) => line.includes(`"${message}"`)).length,
    stop: async (signal) => {
      const running = child.exitCode === null && child.signalCode === null;
      if (running && child.kill(signal)) await once(child, 'exit');
      return child.exitCode;
    },
  };
  started.push(service);
  const waiting = { timeout: 30_000, message: 'the service did not start' };
  await expect.poll(() => service.logged('listening') > 0 || lines.join('\n'), waiting).toBe(true);
  return service;
}

/** Below the ones that the system gives to connections, or one of those takes it before the service does. */
async function freePort(): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 30_000);
    const probe = createServer().listen(port);
    const isFree = await once(probe, 'listening').then(
      () => true,
      () => false,
    );
    if (!isFree) continue;
    await new Promise((done) => probe.close(done));
    return port;
  }
}

export async function killServices() {
  await Promise.all(started.splice(0).map((service) => service.stop('SIGKILL')));
}

async function writePresets(dataDir: string) {
  const pack = join(dataDir, 'presets/pack/A');
  await mkdir(pack, { recursive: true });
  const presets = Array.from({ length: 5 }, (_, n) => ({
    ...{ id: `${n}`.repeat(12), name: `p${n}`, category: 'A', path: `A/p${n}.milk` },
  }));
  await Promise.all(presets.map(({ name }) => writeFile(join(pack, `${name}.milk`), name)));
  await writeFile(join(dataDir, 'presets/index.json'), JSON.stringify(presets));
}

/** Someone using the API. Give it another service to go on there. */
export function client(first: ServiceProcess, apiKey = '') {
  const it = { service: first, apiKey };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(new URL(path, it.service.url), {
      method,
      headers: { authorization: `Bearer ${it.apiKey}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    // biome-ignore lint/suspicious/noExplicitAny: the tests check it
    return { status: response.status, body: (await response.json()) as any };
  };
  return Object.assign(it, {
    call,
    signUp: async () => {
      it.apiKey = (await call('POST', '/v1/accounts')).body.apiKey;
    },
    /** Asks for a 4K video, which costs 3 credits, and returns its id. */
    render: async (): Promise<string> => {
      const upload = (await call('POST', '/v1/uploads', { bytes: 4 })).body;
      await fetch(upload.url, { method: 'PUT', body: 'song' });
      const { status, body } = await call('POST', '/v1/renders', {
        ...{ uploadId: upload.id, quality: '4k' },
      });
      expect(status).toBe(202);
      return body.id;
    },
    video: async (id: string) => (await call('GET', `/v1/renders/${id}`)).body,
    credits: async () => (await call('GET', '/v1/account')).body.credits,
  });
}
