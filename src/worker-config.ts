import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { isLocal } from './config.ts';

const envSchema = z.object({
  /** Where the website and its queue are. */
  SERVICE_URL: z.url(),
  /** The same as the service has. */
  WORKER_TOKEN: z.string().min(32).optional(),
  /** A file with the token instead, which other programs and the shell's history don't see. */
  WORKER_TOKEN_FILE: z.string().optional(),
  /** Skips the check that Docker runs as a normal user. */
  ALLOW_ROOT_DOCKER: z.stringbool().default(false),
  /** Presets, and work in progress. */
  DATA_DIR: z.string().default('data'),
  RENDERER_IMAGE: z.string().default('projectm-renderer'),
  RENDERER_CPUS: z.coerce.number().positive().default(4),
  RENDERER_GPU: z.stringbool().default(false),
});

export type WorkerConfig = ReturnType<typeof loadWorkerConfig>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv) {
  // `NAME=` in an env file means that it isn't set.
  const set = Object.entries(env).filter(([, value]) => value?.trim());
  const values = envSchema.parse(Object.fromEntries(set));
  const file = values.WORKER_TOKEN_FILE;
  const token = values.WORKER_TOKEN ?? (file && readFileSync(file, 'utf8').trim());
  if (!token || token.length < 32) {
    throw new Error('Set WORKER_TOKEN_FILE or WORKER_TOKEN, with at least 32 characters');
  }
  const { protocol } = new URL(values.SERVICE_URL);
  if (protocol !== 'https:' && !isLocal(values.SERVICE_URL)) {
    throw new Error(
      'SERVICE_URL has to start with https://, or the token could be read on the way',
    );
  }
  return {
    serviceUrl: values.SERVICE_URL,
    token,
    /** Songs from strangers are only opened where getting out of a container isn't getting root. */
    needsRootless: !isLocal(values.SERVICE_URL) && !values.ALLOW_ROOT_DOCKER,
    dataDir: resolve(values.DATA_DIR),
    renderer: {
      image: values.RENDERER_IMAGE,
      cpus: values.RENDERER_CPUS,
      gpu: values.RENDERER_GPU,
    },
  };
}
