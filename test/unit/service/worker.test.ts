import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RenderError } from '../../../src/render/render.ts';
import type { PresetSelection } from '../../../src/service/selection.ts';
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

  it('starts over once after a crash, then gives up and refunds', async () => {
    const renderId = await start(PAID_SPEC);
    h.store.claimRender();
    await mkdir(join(h.dir, 'work/job-old'), { recursive: true });
    await h.worker.recover();
    expect(fresh(renderId).status).toBe('queued');
    expect(await readdir(h.dir)).not.toContain('work');
    h.store.claimRender();
    await h.worker.recover();
    expect(fresh(renderId).status).toBe('failed');
    expect(credits()).toBe(5);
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
