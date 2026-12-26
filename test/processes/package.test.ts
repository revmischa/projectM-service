import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { packageService } from '../../infra/package.ts';
import { freePort } from '../port.ts';
import { startPostgres } from '../postgres.ts';

const ROOT = join(import.meta.dirname, '../..');
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let dir: string;

/** As on Lambda, where nobody can write there. */
async function setWritable(path: string, isWritable: boolean) {
  for (const { name, parentPath, isDirectory } of await foldersIn(path)) {
    if (isDirectory) await chmod(join(parentPath, name), isWritable ? 0o755 : 0o555);
  }
}
const foldersIn = async (path: string) =>
  (await readdir(path, { withFileTypes: true, recursive: true })).map((entry) => ({
    ...{ name: entry.name, parentPath: entry.parentPath, isDirectory: entry.isDirectory() },
  }));

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'package-'));
  postgres = await startPostgres();
}, 60_000);
afterAll(async () => {
  await setWritable(dir, true);
  await Promise.all([postgres?.stop(), rm(dir, { recursive: true, force: true })]);
});

it('runs from the package that Lambda gets, wherever it is started', async () => {
  const dataDir = join(dir, 'data');
  await mkdir(join(dataDir, 'presets'), { recursive: true });
  const preset = { id: '0'.repeat(12), name: 'p', category: 'A', path: 'A/p.milk' };
  await writeFile(join(dataDir, 'presets/index.json'), JSON.stringify([preset]));
  const out = join(dir, 'api');
  await packageService(out, {
    ...{ root: ROOT, dataDir },
    run: ([command = '', ...args], cwd) => promisify(execFile)(command, args, { cwd }),
  });
  // A zip file has no links.
  const entries = await readdir(out, { withFileTypes: true, recursive: true });
  expect(entries.filter((entry) => entry.isSymbolicLink())).toEqual([]);
  await setWritable(out, false);

  const port = await freePort();
  const child = spawn(process.execPath, [join(out, 'index.mjs')], {
    cwd: '/',
    env: {
      ...{ PATH: process.env.PATH, PORT: String(port), COMMIT: 'abc' },
      ...{ DATA_DIR: join(out, 'data'), DATABASE_URL: await postgres.createDatabase() },
      WORKER_TOKEN: 'a-token-for-the-worker-of-40-characters!',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data) => {
      output += data;
    });
  }
  try {
    const started = () => output.includes('"listening"') || output;
    await expect.poll(started, { timeout: 30_000 }).toBe(true);
    const health = await fetch(`http://localhost:${port}/v1/back/health`);
    expect(await health.json()).toMatchObject({ ok: true, commit: 'abc' });
  } finally {
    child.kill('SIGKILL');
    if (child.exitCode === null) await once(child, 'exit');
  }
});
