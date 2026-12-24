import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Hono } from 'hono';

export interface HealthSources {
  commit: string;
  worker: { healthy(): boolean };
  store: { oldestQueued(): number | null };
  now?: () => number;
}

/**
 * For whoever watches the service, so it isn't part of the API. Answers 503 when
 * the worker is stuck. A long queue isn't a failure, since a restart wouldn't help.
 */
export function healthRoutes({ commit, worker, store, now = Date.now }: HealthSources) {
  return new Hono().get('/health', (c) => {
    let database = true;
    let waitingSeconds: number | null = null;
    try {
      const oldest = store.oldestQueued();
      waitingSeconds = oldest === null ? 0 : Math.round((now() - oldest) / 1000);
    } catch {
      database = false;
    }
    const checks = { worker: worker.healthy(), database };
    const ok = checks.worker && checks.database;
    c.header('cache-control', 'no-store');
    return c.json({ ok, commit, checks, waitingSeconds }, ok ? 200 : 503);
  });
}

/** The commit of the checkout in this directory, for when there is no `COMMIT` setting. */
export async function currentCommit(cwd = process.cwd()): Promise<string> {
  return promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd }).then(
    ({ stdout }) => stdout.trim(),
    () => 'unknown',
  );
}
