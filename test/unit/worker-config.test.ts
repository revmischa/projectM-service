import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadWorkerConfig } from '../../src/worker-config.ts';

const WORKER_TOKEN = 'x'.repeat(32);

it('reads the settings of a worker', () => {
  const config = loadWorkerConfig({
    ...{ SERVICE_URL: 'https://example.com', WORKER_TOKEN, RENDERER_GPU: 'true' },
  });
  expect(config).toMatchObject({
    serviceUrl: 'https://example.com',
    renderer: { image: 'projectm-renderer', cpus: 4, gpu: true },
  });
});

it('only sends its token over an encrypted connection', () => {
  expect(() => loadWorkerConfig({ SERVICE_URL: 'http://example.com', WORKER_TOKEN })).toThrow(
    'https',
  );
  loadWorkerConfig({ SERVICE_URL: 'http://localhost:8080', WORKER_TOKEN });
  expect(() => loadWorkerConfig({ SERVICE_URL: 'https://x', WORKER_TOKEN: 'short' })).toThrow();
});

it('can hold links to files to one host', () => {
  const env = { SERVICE_URL: 'https://example.com', WORKER_TOKEN };
  expect(loadWorkerConfig(env)).not.toHaveProperty('filesOrigin');
  const { filesOrigin } = loadWorkerConfig({ ...env, FILES_URL: 'https://files.example/a' });
  expect(filesOrigin).toBe('https://files.example');
  expect(() => loadWorkerConfig({ ...env, FILES_URL: 'http://files.example' })).toThrow('https');
});

it('takes the token from a file that only its owner can read', () => {
  const file = join(tmpdir(), `worker-token-${process.pid}`);
  writeFileSync(file, `${WORKER_TOKEN}\n`, { mode: 0o600 });
  const env = { SERVICE_URL: 'https://example.com', WORKER_TOKEN: '', WORKER_TOKEN_FILE: file };
  expect(loadWorkerConfig(env).token).toBe(WORKER_TOKEN);
  expect(() => loadWorkerConfig({ ...env, WORKER_TOKEN })).toThrow('not both');
  chmodSync(file, 0o644);
  expect(() => loadWorkerConfig(env)).toThrow('chmod 600');
  rmSync(file);
  expect(() => loadWorkerConfig({ SERVICE_URL: 'https://example.com' })).toThrow('WORKER_TOKEN');
});

it('wants a rootless Docker, also for an address that looks local', () => {
  const env = { SERVICE_URL: 'http://localhost:8080', WORKER_TOKEN };
  expect(loadWorkerConfig(env).renderer.rootlessOnly).toBe(true);
  const allowed = loadWorkerConfig({ ...env, ALLOW_ROOT_DOCKER: 'true' });
  expect(allowed.renderer.rootlessOnly).toBe(false);
});

it('keeps secrets out of its errors', () => {
  const refused = (env: object) => {
    try {
      loadWorkerConfig({ SERVICE_URL: 'https://example.com', WORKER_TOKEN, ...env });
    } catch (error) {
      return String(error);
    }
    throw new Error('It was accepted');
  };
  const broken = `${'s3cret'.repeat(6)}\nmore`;
  expect(refused({ WORKER_TOKEN: broken })).not.toContain('s3cret');
  expect(refused({ SERVICE_URL: 'https://me:s3cret@example.com' })).not.toContain('s3cret');
});
