import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Hono } from 'hono';

export interface HealthSources {
  commit: string;
  /** Left out if the worker is on another machine. */
  worker?: { healthy(): boolean };
  remoteWorker?: { silentSeconds(now: number): Promise<number | null> };
  store: { oldestQueued(): Promise<number | null> };
  now?: () => number;
}

/**
 * For whoever watches the service, so it isn't part of the API. Answers 503 when
 * the worker is stuck. A long queue isn't a failure, since a restart wouldn't help. For the
 * same reason, neither is a worker on another machine that is off.
 */
export function healthRoutes(sources: HealthSources) {
  const { commit, worker, remoteWorker, store, now = Date.now } = sources;
  return new Hono().get('/v1/back/health', async (c) => {
    let database = true;
    let waitingSeconds: number | null = null;
    let workerSilentSeconds: number | null = null;
    try {
      const oldest = await store.oldestQueued();
      waitingSeconds = oldest === null ? 0 : Math.round((now() - oldest) / 1000);
      if (remoteWorker) workerSilentSeconds = await remoteWorker.silentSeconds(now());
    } catch {
      database = false;
    }
    const checks = { worker: worker?.healthy() ?? true, database };
    const ok = checks.worker && checks.database;
    const silent = remoteWorker && { workerSilentSeconds };
    c.header('cache-control', 'no-store');
    return c.json({ ok, commit, checks, waitingSeconds, ...silent }, ok ? 200 : 503);
  });
}

/** The commit of the checkout in this directory, for when there is no `COMMIT` setting. */
export async function currentCommit(cwd = process.cwd()): Promise<string> {
  return promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd }).then(
    ({ stdout }) => stdout.trim(),
    () => 'unknown',
  );
}
