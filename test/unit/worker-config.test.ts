import { writeFileSync } from 'node:fs';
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

it('takes the token from a file, and wants a rootless Docker for a public service', () => {
  const file = join(tmpdir(), `worker-token-${process.pid}`);
  writeFileSync(file, `${WORKER_TOKEN}\n`);
  const env = { SERVICE_URL: 'https://example.com', WORKER_TOKEN: '', WORKER_TOKEN_FILE: file };
  expect(loadWorkerConfig(env)).toMatchObject({ token: WORKER_TOKEN, needsRootless: true });
  expect(loadWorkerConfig({ ...env, ALLOW_ROOT_DOCKER: 'true' }).needsRootless).toBe(false);
  expect(loadWorkerConfig({ ...env, SERVICE_URL: 'http://localhost' }).needsRootless).toBe(false);
  expect(() => loadWorkerConfig({ SERVICE_URL: 'https://example.com' })).toThrow('WORKER_TOKEN');
});
