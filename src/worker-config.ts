import { resolve } from 'node:path';
import { z } from 'zod';
import { isLocal } from './config.ts';

const envSchema = z.object({
  /** Where the website and its queue are. */
  SERVICE_URL: z.url(),
  /** The same as the service has. */
  WORKER_TOKEN: z.string().min(32),
  /** Presets, and work in progress. */
  DATA_DIR: z.string().default('data'),
  RENDERER_IMAGE: z.string().default('projectm-renderer'),
  RENDERER_CPUS: z.coerce.number().positive().default(4),
  RENDERER_GPU: z.stringbool().default(false),
});

export type WorkerConfig = ReturnType<typeof loadWorkerConfig>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv) {
  const values = envSchema.parse(env);
  const { protocol } = new URL(values.SERVICE_URL);
  if (protocol !== 'https:' && !isLocal(values.SERVICE_URL)) {
    throw new Error(
      'SERVICE_URL has to start with https://, or the token could be read on the way',
    );
  }
  return {
    serviceUrl: values.SERVICE_URL,
    token: values.WORKER_TOKEN,
    dataDir: resolve(values.DATA_DIR),
    renderer: {
      image: values.RENDERER_IMAGE,
      cpus: values.RENDERER_CPUS,
      gpu: values.RENDERER_GPU,
    },
  };
}
