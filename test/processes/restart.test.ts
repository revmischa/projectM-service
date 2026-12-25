import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { client, killServices, startService } from './client.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'processes-'));
});
afterEach(async () => {
  await killServices();
  await rm(dir, { recursive: true, force: true });
});

const patient = { timeout: 20_000 };

/** Reads around the service, for what the API doesn't show. */
function attempts(id: string) {
  const db = new DatabaseSync(join(dir, 'service.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT status, attempts FROM renders WHERE id = ?').get(id);
  } finally {
    db.close();
  }
}

/** One service with a 4K video under way. */
async function rendering(env: NodeJS.ProcessEnv) {
  const service = await startService(dir, env);
  const user = client(service);
  await user.signUp();
  const id = await user.render();
  await expect.poll(() => service.logged('rendering'), patient).toBe(1);
  return { service, user, id };
}

describe('two copies during a deploy', () => {
  it('leave a running render to the copy that has it', async () => {
    const { service: old, user, id } = await rendering({ RENDER_MS: '7000' });
    const next = await startService(dir);
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect(old.logged('rendering')).toBe(1);
    expect(next.logged('rendering')).toBe(0);
    expect(await user.video(id)).toMatchObject({ status: 'done', error: null });
    expect(await user.credits()).toBe(2);
  });

  it('hand the render over when the old one is told to stop', async () => {
    const { service: old, user, id } = await rendering({ RENDER_MS: '30000' });
    const next = await startService(dir);
    expect(await old.stop('SIGTERM')).toBe(0);
    user.service = next;
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect(attempts(id)).toEqual({ status: 'done', attempts: 1 });
    expect(await user.credits()).toBe(2);
  });

  it('agree on the result when the old one was only frozen', async () => {
    const { service: old, user, id } = await rendering({ RENDER_MS: '6000' });
    old.child.kill('SIGSTOP');
    const next = await startService(dir);
    user.service = next;
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    const done = await user.video(id);
    old.child.kill('SIGCONT');
    await expect
      .poll(() => old.logged('render belongs to another worker now'), patient)
      .toBeGreaterThan(0);
    const { videoUrl, ...rest } = await user.video(id);
    expect(videoUrl).toBeTruthy();
    expect({ ...rest, videoUrl: done.videoUrl }).toEqual(done);
    expect(await user.credits()).toBe(2);
  });
});

describe('a restart', () => {
  it('can happen any number of times during one render', async () => {
    let { service, user, id } = await rendering({ RENDER_MS: '30000' });
    for (let i = 0; i < 3; i++) {
      const started = Date.now();
      expect(await service.stop('SIGTERM')).toBe(0);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(attempts(id)).toEqual({ status: 'queued', attempts: 0 });
      expect(await readdir(join(dir, 'work'))).toEqual([]);
      const last = i === 2;
      service = await startService(dir, { RENDER_MS: last ? '0' : '30000' });
      await expect.poll(() => service.logged('rendering'), patient).toBe(1);
    }
    user.service = service;
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect(await user.credits()).toBe(2);
  });

  it('picks up after a process that was killed', async () => {
    const { service, user, id } = await rendering({ RENDER_MS: '30000' });
    await service.stop('SIGKILL');
    const [owner] = await readdir(join(dir, 'work'));
    expect(attempts(id)).toEqual({ status: 'rendering', attempts: 1 });
    user.service = await startService(dir);
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect(user.service.logged('killed containers')).toBe(1);
    expect(user.service.logged(owner ?? 'none')).toBe(1);
    expect(await readdir(join(dir, 'work'))).toEqual([]);
    expect(await user.credits()).toBe(2);
  });
});

describe('a locked database', () => {
  it('delays the worker but does not end it or lose its work', async () => {
    const { service, user, id } = await rendering({ RENDER_MS: '1500' });
    const db = new DatabaseSync(join(dir, 'service.sqlite'));
    // Longer than one write waits, and long enough for the render to end meanwhile.
    db.exec('BEGIN IMMEDIATE');
    await sleep(9000);
    db.exec('COMMIT');
    db.close();
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect(service.logged('rendering')).toBe(1);
    expect(service.child.exitCode).toBeNull();
    expect(await user.credits()).toBe(2);
  });
});

describe('/health', () => {
  it('is not fine before Docker is', async () => {
    const service = await startService(dir, { NO_DOCKER: 'true' });
    await expect.poll(() => service.logged('worker failed, trying again'), patient).toBe(1);
    expect(await client(service).call('GET', '/health')).toMatchObject({ status: 503 });
    expect(await service.stop('SIGTERM')).toBe(0);
  });

  it('fails while the worker gets nothing done', async () => {
    const service = await startService(dir, { SLACK_MS: '1500', COMMIT: 'abc123' });
    const user = client(service);
    const health = async () => user.call('GET', '/health');
    await expect.poll(async () => (await health()).status, patient).toBe(200);
    expect((await health()).body).toMatchObject({ ok: true, commit: 'abc123' });
    await user.signUp();
    const db = new DatabaseSync(join(dir, 'service.sqlite'));
    db.exec("CREATE TRIGGER broken BEFORE UPDATE ON renders BEGIN SELECT raise(ABORT, 'no'); END");
    const id = await user.render();
    await expect.poll(async () => (await health()).status, patient).toBe(503);
    db.exec('DROP TRIGGER broken');
    db.close();
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect((await health()).status).toBe(200);
  });
});
