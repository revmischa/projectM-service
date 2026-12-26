import { describe, expect, it } from 'vitest';
import { currentCommit, healthRoutes } from '../../src/health.ts';

const check = async (healthy: boolean, oldestQueued: () => Promise<number | null>) => {
  const sources = { commit: 'abc', worker: { healthy: () => healthy }, store: { oldestQueued } };
  const response = await healthRoutes({ ...sources, now: () => 60_000 }).request('/v1/back/health');
  // biome-ignore lint/suspicious/noExplicitAny: the assertions below check it
  return { status: response.status, body: (await response.json()) as any };
};

describe('/v1/back/health', () => {
  it('says which commit runs and how long the queue is', async () => {
    const checks = { worker: true, database: true };
    expect(await check(true, async () => null)).toEqual({
      status: 200,
      body: { ok: true, commit: 'abc', checks, waitingSeconds: 0 },
    });
    expect((await check(true, async () => 15_000)).body.waitingSeconds).toBe(45);
  });

  it('fails when the worker is stuck or the database cannot be read', async () => {
    expect(await check(false, async () => null)).toMatchObject({
      status: 503,
      body: { ok: false, checks: { worker: false, database: true } },
    });
    const broken = async () => {
      throw new Error('disk I/O error');
    };
    expect(await check(true, broken)).toMatchObject({
      status: 503,
      body: { checks: { worker: true, database: false }, waitingSeconds: null },
    });
  });
});

describe('currentCommit', () => {
  it('asks git, and does without', async () => {
    expect(await currentCommit()).toMatch(/^([0-9a-f]{40}|unknown)$/);
    expect(await currentCommit('/')).toBe('unknown');
  });
});
