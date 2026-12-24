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
