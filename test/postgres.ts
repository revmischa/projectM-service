import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { freePort } from './port.ts';

/** A real Postgres server from npm, without Docker. It doesn't run as root. */
export async function startPostgres() {
  const dir = await mkdtemp(join(tmpdir(), 'postgres-'));
  const port = await freePort();
  const errors: unknown[] = [];
  const user = 'test';
  const password = randomBytes(8).toString('hex');
  const server = new EmbeddedPostgres({
    ...{ databaseDir: join(dir, 'data'), port, user, password },
    ...{ persistent: true, autoRehydrateSymlinks: true },
    // Nothing here has to survive a power cut.
    postgresFlags: ['-c', 'fsync=off', '-c', `unix_socket_directories=${dir}`],
    onLog: () => {},
    onError: (error) => errors.push(error),
  });
  const urlOf = (name: string) => `postgres://${user}:${password}@127.0.0.1:${port}/${name}`;
  try {
    await server.initialise();
    await server.start();
  } catch (error) {
    throw new Error(`Postgres did not start: ${errors.join('\n')}`, { cause: error });
  }
  let databases = 0;
  return {
    /** Makes an empty database and returns its address. */
    createDatabase: async (): Promise<string> => {
      const name = `test_${++databases}`;
      await server.createDatabase(name);
      return urlOf(name);
    },
    stop: async () => {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
