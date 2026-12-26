import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPostgres } from '../postgres.ts';
import { client, killServices, startService as startProcess } from './client.ts';

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres?.stop());

let dir: string;
let url: string;
/** For what the API doesn't show, and to get in the way of the service. */
let database: pg.Client;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'processes-'));
  url = await postgres.createDatabase();
  database = new pg.Client(url);
  await database.connect();
});
afterEach(async () => {
  await killServices();
  await database.end();
  await rm(dir, { recursive: true, force: true });
});

const patient = { timeout: 20_000 };

const startService = (dataDir: string, env: NodeJS.ProcessEnv = {}) =>
  startProcess(dataDir, { DATABASE_URL: url, ...env });

async function attempts(id: string) {
  const sql = 'SELECT status, attempts::int FROM renders WHERE id = $1';
  return (await database.query(sql, [id])).rows[0];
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
    expect(await attempts(id)).toEqual({ status: 'done', attempts: 1 });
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
      expect(await attempts(id)).toEqual({ status: 'queued', attempts: 0 });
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
    expect(await attempts(id)).toEqual({ status: 'rendering', attempts: 1 });
    user.service = await startService(dir);
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect(user.service.logged('killed containers')).toBe(1);
    expect(user.service.logged(owner ?? 'none')).toBe(1);
    expect(await readdir(join(dir, 'work'))).toEqual([]);
    expect(await user.credits()).toBe(2);
  });
});

describe('the database in DATA_DIR', () => {
  it('survives a kill, and goes to the next copy once the first one stops', async () => {
    const builtIn = { DATABASE_URL: '' };
    const { service, user, id } = await rendering({ ...builtIn, RENDER_MS: '30000' });
    await service.stop('SIGKILL');
    const second = await startService(dir, builtIn);
    user.service = second;
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    const third = startService(dir, builtIn);
    await sleep(1000);
    expect((await user.video(id)).status).toBe('done');
    expect(await second.stop('SIGTERM')).toBe(0);
    user.service = await third;
    expect((await user.video(id)).status).toBe('done');
    expect(await user.credits()).toBe(2);
  });
});

describe('a locked database', () => {
  it('delays the worker but does not end it or lose its work', async () => {
    const { service, user, id } = await rendering({ RENDER_MS: '1500' });
    // Longer than one write waits, and long enough for the render to end meanwhile.
    await database.query('BEGIN');
    await database.query('LOCK TABLE renders');
    await sleep(9000);
    await database.query('COMMIT');
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect(service.logged('rendering')).toBe(1);
    expect(service.child.exitCode).toBeNull();
    expect(await user.credits()).toBe(2);
  });
});

describe('/v1/back/health', () => {
  it('is not fine before Docker is', async () => {
    const service = await startService(dir, { NO_DOCKER: 'true' });
    await expect.poll(() => service.logged('worker failed, trying again'), patient).toBe(1);
    expect(await client(service).call('GET', '/v1/back/health')).toMatchObject({ status: 503 });
    expect(await service.stop('SIGTERM')).toBe(0);
  });

  it('fails while the worker gets nothing done', async () => {
    const service = await startService(dir, { SLACK_MS: '1500', COMMIT: 'abc123' });
    const user = client(service);
    const health = async () => user.call('GET', '/v1/back/health');
    await expect.poll(async () => (await health()).status, patient).toBe(200);
    expect((await health()).body).toMatchObject({ ok: true, commit: 'abc123' });
    await user.signUp();
    await database.query(`CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE 'no'; END $$`);
    await database.query(
      'CREATE TRIGGER broken BEFORE UPDATE ON renders FOR EACH ROW EXECUTE FUNCTION fail()',
    );
    const id = await user.render();
    await expect.poll(async () => (await health()).status, patient).toBe(503);
    await database.query('DROP TRIGGER broken ON renders');
    await expect.poll(async () => (await user.video(id)).status, patient).toBe('done');
    expect((await health()).status).toBe(200);
  });
});
