import { once } from 'node:events';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RenderError } from '../../../src/render/render.ts';
import { SandboxBrokenError } from '../../../src/render/sandbox.ts';
import type { PresetSelection } from '../../../src/service/selection.ts';
import { Worker, type WorkerOptions } from '../../../src/service/worker.ts';
import { videoKey } from '../../../src/storage/storage.ts';
import { FREE_SPEC, harness, id, PAID_SPEC } from './harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {
  h = await harness({ startingCredits: 5 });
});
afterEach(() => h.close());

const inB: PresetSelection = { mode: 'random', seed: 7, filter: { categories: ['B'] } };
const credits = () => h.store.account(h.account.id)?.credits;
const fresh = (renderId: string) => h.service.getRender(h.account, renderId);

async function start(spec = FREE_SPEC, selection = inB) {
  const uploadId = await h.upload();
  return (await h.service.createRender(h.caller, { uploadId, spec, selection })).id;
}

/** Another worker on the same database and files. */
function other(options: Partial<WorkerOptions>) {
  const logged: string[] = [];
  const worker = new Worker({
    ...{ store: h.store, storage: h.storage, catalog: h.catalog, render: h.render },
    ...{ presetPath: (path) => path, workDir: join(h.dir, 'work'), now: () => h.clock.now },
    log: (message) => logged.push(message),
    ...options,
  });
  return { worker, logged };
}

describe('Worker', () => {
  it('renders the upload and records what it showed', async () => {
    const renderId = await start();
    expect(await h.worker.runOnce()).toBe(true);
    const render = fresh(renderId);
    expect(render).toMatchObject({ status: 'done', durationSeconds: 90, error: null });
    expect(render.presets).toEqual(h.catalog.pick(3, 7, inB.filter).map((p) => p.id));
    expect(h.rendered[0]?.presets).toEqual(render.presets?.map((p) => h.catalog.get(p)?.path));
    expect(h.rendered[0]?.input.maxDurationSeconds).toBe(360);
    expect(await h.storage.exists(videoKey(renderId))).toBe(true);
    expect(await readdir(join(h.dir, 'work'))).toEqual([]);
    expect(await h.worker.runOnce()).toBe(false);
  });

  it('repeats a short list', async () => {
    const renderId = await start(FREE_SPEC, { mode: 'list', ids: [id(4), id(2)], filter: {} });
    await h.worker.runOnce();
    expect(fresh(renderId).presets).toEqual([id(4), id(2), id(4)]);
  });

  it('tries other presets from the same filter when the picture is bad', async () => {
    h.renderer.before = (attempt) => {
      if (attempt < 3) throw new RenderError('bad_picture', 'mostly black');
    };
    const renderId = await start();
    await h.worker.runOnce();
    expect(fresh(renderId).status).toBe('done');
    const [first, second] = h.rendered.map(({ presets }) => presets);
    expect(second?.some((path) => first?.includes(path))).toBe(false);
    expect(h.rendered.flatMap((r) => r.presets).every((path) => path.startsWith('B/'))).toBe(true);
  });

  it("doesn't swap presets someone chose, and returns the credits", async () => {
    h.renderer.before = () => {
      throw new RenderError('bad_picture', 'mostly black');
    };
    const renderId = await start(PAID_SPEC, { mode: 'list', ids: [id(1)], filter: {} });
    expect(credits()).toBe(2);
    await h.worker.runOnce();
    expect(h.rendered).toHaveLength(1);
    expect(fresh(renderId)).toMatchObject({ status: 'failed', error: { code: 'bad_picture' } });
    expect(credits()).toBe(5);
  });

  it('keeps internal details out of the error', async () => {
    h.renderer.before = () => {
      throw new Error('ENOENT /home/secret');
    };
    const renderId = await start();
    await h.worker.runOnce();
    expect(fresh(renderId).error?.code).toBe('internal');
    expect(JSON.stringify(fresh(renderId).error)).not.toContain('secret');
  });

  it('serves paid renders first', async () => {
    const free = await start();
    h.clock.now += 1000;
    const paid = await start(PAID_SPEC);
    expect(h.service.queuePosition(fresh(free))).toBe(1);
    expect(h.service.queuePosition(fresh(paid))).toBe(0);
    await h.worker.runOnce();
    expect(fresh(paid).status).toBe('done');
    expect(fresh(free).status).toBe('queued');
  });

  it('runs until stopped', async () => {
    const stop = new AbortController();
    const running = h.worker.run(stop.signal, 5);
    const renderId = await start();
    await expect.poll(() => fresh(renderId).status).toBe('done');
    stop.abort();
    await running;
  });
});

describe('a render whose worker died', () => {
  it('is started over once its lease runs out', async () => {
    const killed: string[] = [];
    const { worker } = other({ killOwned: async (owner) => void killed.push(owner) });
    const renderId = await start(PAID_SPEC);
    h.store.claimRender('dead', h.clock.now + 1000);
    await mkdir(join(h.dir, 'work/dead/half-done'), { recursive: true });

    expect(await worker.runOnce()).toBe(false);
    expect(fresh(renderId).status).toBe('rendering');
    expect(await readdir(join(h.dir, 'work'))).toEqual(['dead']);
    expect(killed).toEqual([]);

    h.clock.now += 1001;
    await worker.runOnce();
    expect(fresh(renderId)).toMatchObject({ status: 'done', attempts: 2 });
    expect(await readdir(join(h.dir, 'work'))).toEqual([]);
    expect(killed).toEqual(['dead']);
    expect(credits()).toBe(2);
  });

  it('is given up on and refunded the second time', async () => {
    const renderId = await start(PAID_SPEC);
    h.store.claimRender('dead', h.clock.now - 1);
    h.store.releaseAbandoned(h.clock.now, 2, { code: 'x', message: '' });
    expect(fresh(renderId).status).toBe('queued');
    h.store.claimRender('dead too', h.clock.now - 1);
    expect(await h.worker.runOnce()).toBe(false);
    expect(fresh(renderId)).toMatchObject({ status: 'failed', error: { code: 'internal' } });
    expect(credits()).toBe(5);
  });

  it('is left alone by the old worker if that was only slow', async () => {
    const renderId = await start(PAID_SPEC);
    const render = h.store.claimRender('slow', h.clock.now - 1);
    if (!render) throw new Error('Nothing to claim');
    await h.worker.runOnce();
    const done = fresh(renderId);
    expect(done.status).toBe('done');

    const failure = { code: 'internal', message: '' };
    expect(h.store.failRender(render, 'slow', failure, h.clock.now)).toBe(false);
    expect(h.store.finishRender(renderId, 'slow', 1, 2)).toBe(false);
    expect(h.store.requeueRender(renderId, 'slow', { countAttempt: true })).toBe(false);
    expect(h.store.setPresets(renderId, 'slow', [], 1)).toBe(false);
    expect(h.store.renewLease(renderId, 'slow', 1)).toBe(false);
    expect(fresh(renderId)).toEqual(done);
    expect(credits()).toBe(2);
  });
});

describe('a worker that loses its lease', () => {
  it('stops rendering and changes nothing', async () => {
    const { worker, logged } = other({
      leaseMs: 60,
      render: async (_input, { signal }) => {
        h.store.releaseAbandoned(h.clock.now + 1000, 2, { code: 'x', message: '' });
        h.store.claimRender('another', h.clock.now + 60_000);
        await once(signal, 'abort');
        throw new Error('stopped');
      },
    });
    const renderId = await start(PAID_SPEC);
    await worker.runOnce();
    expect(fresh(renderId)).toMatchObject({ status: 'rendering', attempts: 2 });
    expect(h.store.activeOwners(h.clock.now)).toEqual(['another']);
    expect(credits()).toBe(2);
    expect(logged).toContain('render belongs to another worker now');
  });
});

describe('a worker that lost its lease before rendering', () => {
  it('does not start', async () => {
    let rendered = false;
    const { worker } = other({
      render: async (input) => {
        h.store.releaseAbandoned(h.clock.now + 120_000, 2, { code: 'x', message: '' });
        await input.choosePresets(90);
        rendered = true;
        return h.render(input);
      },
    });
    const renderId = await start(PAID_SPEC);
    await worker.runOnce();
    expect(rendered).toBe(false);
    expect(fresh(renderId)).toMatchObject({ status: 'queued', presets: null });
  });
});

describe('stopping', () => {
  it('puts the render back without using up an attempt', async () => {
    const stop = new AbortController();
    const { worker } = other({
      render: async (_input, { signal }) => {
        setImmediate(() => stop.abort());
        await once(signal, 'abort');
        throw new RenderError('render_failed', 'killed');
      },
    });
    const renderId = await start(PAID_SPEC);
    await worker.run(stop.signal, 5);
    expect(fresh(renderId)).toMatchObject({ status: 'queued', attempts: 0, error: null });
    expect(credits()).toBe(2);
  });
});

describe('when Docker fails', () => {
  it('tries the render again later, and gives up the second time', async () => {
    const { worker } = other({
      render: async () => {
        throw new SandboxBrokenError('no daemon');
      },
    });
    const renderId = await start(PAID_SPEC);
    await expect(worker.runOnce()).rejects.toThrow('no daemon');
    expect(fresh(renderId).status).toBe('queued');
    await expect(worker.runOnce()).rejects.toThrow('no daemon');
    expect(fresh(renderId)).toMatchObject({ status: 'failed', error: { code: 'internal' } });
    expect(credits()).toBe(5);
  });

  it('removes a container that could not be stopped, later', async () => {
    const killed: string[] = [];
    const { worker } = other({
      render: async (input) => {
        if (killed.length === 0) throw new SandboxBrokenError('did not stop');
        return h.render(input);
      },
      killOwned: async (owner) => void killed.push(owner),
    });
    const renderId = await start();
    await expect(worker.runOnce()).rejects.toThrow('did not stop');
    const folders = await readdir(join(h.dir, 'work'));
    expect(folders).toHaveLength(1);
    await worker.runOnce();
    expect(killed).toEqual(folders);
    expect(fresh(renderId).status).toBe('done');
    expect(await readdir(join(h.dir, 'work'))).toEqual([]);
  });

  it('waits for it to work before taking the next one', async () => {
    let works = false;
    let checks = 0;
    const { worker, logged } = other({
      render: async (input) => {
        if (!works) throw new SandboxBrokenError('no daemon');
        return h.render(input);
      },
      checkSandbox: async () => {
        checks++;
        if (!works) throw new SandboxBrokenError('no daemon');
      },
    });
    const renderId = await start();
    const stop = new AbortController();
    const running = worker.run(stop.signal, 1);
    await expect.poll(() => checks).toBeGreaterThan(2);
    expect(worker.healthy()).toBe(false);
    expect(fresh(renderId)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(logged).toContain('worker failed, trying again');
    works = true;
    await expect.poll(() => fresh(renderId).status).toBe('done');
    await expect.poll(() => worker.healthy()).toBe(true);

    works = false;
    const next = await start();
    const before = checks;
    await expect.poll(() => checks).toBeGreaterThan(before + 2);
    expect(fresh(next)).toMatchObject({ status: 'queued', attempts: 1 });
    h.clock.now += 10 * 60_000;
    expect(worker.healthy()).toBe(false);
    works = true;
    await expect.poll(() => fresh(next).status).toBe('done');
    stop.abort();
    await running;
  });
});

describe('healthy', () => {
  it('allows a command its time, and no more', async () => {
    const release = new AbortController();
    let started = false;
    const { worker } = other({
      slackMs: 1000,
      render: async (input, { allow }) => {
        allow(5000);
        started = true;
        await once(release.signal, 'abort');
        allow(0);
        return h.render(input);
      },
    });
    await start();
    const running = worker.runOnce();
    await expect.poll(() => started).toBe(true);
    h.clock.now += 6000;
    expect(worker.healthy()).toBe(true);
    h.clock.now += 1;
    expect(worker.healthy()).toBe(false);
    release.abort();
    await running;
    expect(worker.healthy()).toBe(true);
  });
});
