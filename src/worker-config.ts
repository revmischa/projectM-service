import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { isLocal, tokenSchema } from './config.ts';

const envSchema = z.object({
  /** Where the website and its queue are. */
  SERVICE_URL: z.url(),
  /** The same as the service has. */
  WORKER_TOKEN: tokenSchema.optional(),
  /** A file with the token instead, which other programs and the shell's history don't see. */
  WORKER_TOKEN_FILE: z.string().optional(),
  /** Where the service keeps songs and videos, if that is another host. Then links may lead nowhere else. */
  FILES_URL: z.url().optional(),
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
  if (Boolean(file) === Boolean(values.WORKER_TOKEN)) {
    throw new Error('Set WORKER_TOKEN_FILE or WORKER_TOKEN, and not both');
  }
  if (file && statSync(file).mode & 0o077) {
    throw new Error(`Others can read the token. Run: chmod 600 ${file}`);
  }
  const token = values.WORKER_TOKEN ?? tokenSchema.parse(readFileSync(file ?? '', 'utf8').trim());
  const { protocol, username, password } = new URL(values.SERVICE_URL);
  // It ends up in the log.
  if (username || password) throw new Error('SERVICE_URL must not have a user or password in it');
  if (protocol !== 'https:' && !isLocal(values.SERVICE_URL)) {
    throw new Error(
      'SERVICE_URL has to start with https://, or the token could be read on the way',
    );
  }
  const { FILES_URL: files } = values;
  if (files && new URL(files).protocol !== 'https:') {
    throw new Error('FILES_URL has to start with https://');
  }
  return {
    serviceUrl: values.SERVICE_URL,
    ...(files ? { filesOrigin: new URL(files).origin } : {}),
    token,
    dataDir: resolve(values.DATA_DIR),
    renderer: {
      image: values.RENDERER_IMAGE,
      cpus: values.RENDERER_CPUS,
      gpu: values.RENDERER_GPU,
      // Also for localhost, which may be a tunnel to somewhere else.
      rootlessOnly: !values.ALLOW_ROOT_DOCKER,
    },
  };
}
