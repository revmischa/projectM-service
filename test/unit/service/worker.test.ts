import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrashedError, RenderError } from '../../../src/render/render.ts';
import { SandboxBrokenError } from '../../../src/render/sandbox.ts';
import { maxVideoBytes } from '../../../src/render/spec.ts';
import type { RenderLimits } from '../../../src/service/budget.ts';
import { LocalQueue, UnreachableError } from '../../../src/service/queue.ts';
import type { PresetSelection } from '../../../src/service/selection.ts';
import { RenderService } from '../../../src/service/service.ts';
import { Worker, type WorkerOptions } from '../../../src/service/worker.ts';
import { DAY, FREE_SPEC, harness, id, inOrder, PAID_SPEC, SONG_BYTES } from './harness.ts';

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {
  h = await harness({ startingCredits: 5 });
});
afterEach(async () => h.close());

const inB: PresetSelection = { mode: 'random', seed: 7, filter: { categories: ['B'] } };
const credits = async () => (await h.store.account(h.account.id))?.credits;
const fresh = async (renderId: string) => h.service.getRender(h.account, renderId);

async function start(spec = FREE_SPEC, selection = inB) {
  const uploadId = await h.upload();
  return (await h.service.createRender(h.caller, { uploadId, spec, selection })).id;
}

/** Another worker on the same database and files. */
function other(options: Partial<WorkerOptions>) {
  const logged: string[] = [];
  const worker = new Worker({
    queue: new LocalQueue({
      ...{ store: h.store, storage: h.storage, copies: 2, now: () => h.clock.now },
      ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}),
    }),
    ...{ catalog: h.catalog, render: h.render, now: () => h.clock.now },
    freeBytes: async () => h.disk.free,
    ...{ presetPath: (path) => path, workDir: join(h.dir, 'work') },
    log: (message) => logged.push(message),
    ...options,
  });
  return { worker, logged };
}

describe('Worker', () => {
  it('renders the upload and records what it showed', async () => {
    const renderId = await start();
    expect(await h.worker.runOnce()).toBe(true);
    const render = await fresh(renderId);
    expect(render).toMatchObject({ status: 'done', durationSeconds: 90, error: null });
    expect(render.presets).toEqual(h.catalog.pick(3, 7, inB.filter).map((p) => p.id));
    expect(h.rendered[0]?.presets).toEqual(render.presets?.map((p) => h.catalog.get(p)?.path));
    expect(h.rendered[0]?.input.maxDurationSeconds).toBe(360);
    expect(await h.storage.exists(await h.videoOf(renderId))).toBe(true);
    expect(await readdir(join(h.dir, 'work'))).toEqual([]);
    expect(await h.worker.runOnce()).toBe(false);
  });

  it('says how far it is, with a picture', async () => {
    const renderId = await start();
    expect(await h.service.progress(await fresh(renderId))).toEqual({ made: 0, secondsLeft: 120 });
    const jpeg = Buffer.from('ffd8ff00ffd9', 'hex');
    const framePath = join(h.dir, 'frame.jpg');
    const seen: unknown[] = [];
    h.renderer.during = async ({ onProgress }) => {
      for (const [seconds, frame] of [
        [30, jpeg],
        [45, Buffer.from('<svg onload="alert(1)">')],
        [60, Buffer.concat([jpeg, Buffer.alloc(200_000)])],
      ] as const) {
        h.clock.now += 10_000;
        await writeFile(framePath, frame);
        await onProgress?.({ seconds, durationSeconds: 90, framePath });
        // Too soon after the one before.
        await onProgress?.({ seconds: seconds + 1, durationSeconds: 90, framePath });
        const progress = await h.service.progress(await fresh(renderId));
        seen.push([progress, (await h.service.frame(h.account, renderId)).jpeg.equals(jpeg)]);
      }
    };
    await h.worker.runOnce();
    const at = (seconds: number, left: number) => [
      { made: seconds / 90, secondsLeft: left },
      // What isn't a small JPEG doesn't replace the last one.
      true,
    ];
    expect(seen).toEqual([at(30, 22), at(45, 22), at(60, 17)]);
    const done = await fresh(renderId);
    expect(await h.service.progress(done)).toBeNull();
  });

  describe('the cover', () => {
    const jpeg = (text: string) => Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.from(text)]);
    const make = async (cover: Buffer | undefined) => {
      const renderId = await start();
      const framePath = join(h.dir, 'frame.jpg');
      await writeFile(framePath, jpeg('on the way'));
      h.renderer.during = async ({ onProgress }) => {
        h.clock.now += 10_000;
        // The worker has to wait for this one.
        void onProgress?.({ seconds: 80, durationSeconds: 90, framePath });
      };
      h.renderer.cover = cover;
      await h.worker.runOnce();
      return renderId;
    };
    const shown = async (id: string) =>
      String((await h.service.frame(h.account, id)).jpeg.subarray(3));

    it('stays for as long as the video', async () => {
      const deleted = await make(jpeg('cover'));
      const expired = await make(jpeg('cover'));
      await h.service.cleanUp();
      expect(await shown(deleted)).toBe('cover');

      await h.service.deleteVideo(h.account, deleted);
      expect(await h.store.frame(deleted)).toBeNull();
      h.clock.now = (await fresh(expired)).expiresAt ?? 0;
      await expect(h.service.frame(h.account, expired)).rejects.toMatchObject({
        code: 'not_found',
      });
      await h.service.cleanUp();
      expect(await h.store.frame(expired)).toBeNull();
    });

    it.each([
      ['there is none', undefined],
      ["it isn't a JPEG", Buffer.from('<svg>')],
      ['it is too large', jpeg('x'.repeat(200_000))],
    ])('is the last picture if %s', async (_, cover) => {
      expect(await shown(await make(cover))).toBe('on the way');
    });
  });

  it('only passes on pictures that are files of the renderer', async () => {
    const renderId = await start();
    const jpeg = Buffer.from('ffd8ff00ffd9', 'hex');
    await writeFile(join(h.dir, 'private.jpg'), jpeg);
    await symlink(join(h.dir, 'private.jpg'), join(h.dir, 'link.jpg'));
    execFileSync('mkfifo', [join(h.dir, 'pipe.jpg')]);
    await mkdir(join(h.dir, 'folder.jpg'));
    const names = ['link', 'pipe', 'folder', 'missing'];
    const made: unknown[] = [];
    h.renderer.during = async ({ onProgress }) => {
      for (const [i, name] of names.entries()) {
        h.clock.now += 10_000;
        const framePath = join(h.dir, `${name}.jpg`);
        await onProgress?.({ seconds: 10 + i, durationSeconds: 100, framePath });
        made.push(await h.store.madeSeconds(renderId), await h.store.frame(renderId));
      }
    };
    await h.worker.runOnce();
    expect(made).toEqual([10, null, 11, null, 12, null, 13, null]);
  });

  it('forgets how far a worker was that died', async () => {
    const renderId = await start();
    const queue = new LocalQueue({
      ...{ store: h.store, storage: h.storage, copies: 2, now: () => h.clock.now },
    });
    await queue.claim('first');
    await queue.startTry(renderId, 'first', { presets: [id(1)], durationSeconds: 90 });
    h.clock.now += 50_000;
    expect(await queue.renew(renderId, 'first', { seconds: 60, frame: 'AAAA' })).toBe(true);
    expect(await h.service.progress(await fresh(renderId))).toMatchObject({ made: 2 / 3 });

    h.clock.now += 61_000;
    expect(await queue.claim('second')).toEqual({ tookOver: true });
    await queue.claim('second');
    // Too late.
    expect(await queue.renew(renderId, 'first', { seconds: 70, frame: 'AAAA' })).toBe(false);
    expect(await h.service.progress(await fresh(renderId))).toEqual({ made: 0, secondsLeft: 45 });
    await expect(h.service.frame(h.account, renderId)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('leaves what each video took', async () => {
    h.renderer.videoBytes = 5e6;
    h.renderer.during = () => {
      h.clock.now += 30_000;
    };
    await start();
    await h.worker.runOnce();
    const canceled = await start();
    await h.service.deleteVideo(h.account, canceled);
    const made = { durationSeconds: 90, tookMs: 30_000, bytes: 5e6, isDone: true };
    expect(await h.store.rendered(0)).toEqual([{ ...made, spec: FREE_SPEC }]);
    expect(await h.store.rendered(h.clock.now + 1)).toEqual([]);
  });

  it('does not count waiting as work', async () => {
    const queue = new LocalQueue({
      ...{ store: h.store, storage: h.storage, copies: 2, now: () => h.clock.now },
    });
    const canceled = await start();
    await queue.claim('worker');
    h.clock.now += 10_000;
    await queue.requeue(canceled, 'worker', { countAttempt: false });
    h.clock.now += 5 * 60 * 60_000;
    await h.service.deleteVideo(h.account, canceled);

    const abandoned = await start();
    for (const owner of ['first', 'second']) {
      await queue.claim(owner);
      // Off for the night.
      h.clock.now += 8 * 60 * 60_000;
      await queue.claim('someone');
    }
    expect((await fresh(abandoned)).status).toBe('failed');
    const took = (await h.store.rendered(0)).map(({ tookMs }) => tookMs);
    expect(took).toEqual([60_000, 60_000]);
  });

  it('always says when all frames are there, and never goes back', async () => {
    const renderId = await start();
    const renewLease = h.store.renewLease.bind(h.store);
    const slow = Promise.withResolvers<void>();
    h.store.renewLease = async (id, owner, until, options) => {
      if (options?.progress?.seconds === 80) await slow.promise;
      return renewLease(id, owner, until, options);
    };
    const made = async () => (await h.service.progress(await fresh(renderId)))?.made;
    const seen: unknown[] = [];
    h.renderer.during = async ({ onProgress }) => {
      h.clock.now += 10_000;
      onProgress?.({ seconds: 80, durationSeconds: 90, framePath: '/nothing' });
      const end = onProgress?.({ seconds: 90, durationSeconds: 90 });
      seen.push(await made());
      slow.resolve();
      await end;
      seen.push(await made());
    };
    await h.worker.runOnce();
    expect(seen).toEqual([0, 1]);
  });

  it('only sends the newest once an earlier one got through', async () => {
    await start();
    const renewLease = h.store.renewLease.bind(h.store);
    const stuck = Promise.withResolvers<void>();
    const sent: unknown[] = [];
    h.store.renewLease = async (id, owner, until, options) => {
      if (options?.progress) sent.push(options.progress.seconds);
      if (sent.length === 1) await stuck.promise;
      return renewLease(id, owner, until, options);
    };
    h.renderer.during = async ({ onProgress }) => {
      const reports = [10, 20, 30, 40].map((seconds) => {
        h.clock.now += 10_000;
        return onProgress?.({ seconds, durationSeconds: 90 });
      });
      stuck.resolve();
      await Promise.all(reports);
    };
    await h.worker.runOnce();
    expect(sent).toEqual([10, 40]);
  });

  it('starts from zero with other presets', async () => {
    const renderId = await start();
    const made: unknown[] = [];
    h.renderer.during = async ({ onProgress }) => {
      made.push((await h.service.progress(await fresh(renderId)))?.made);
      h.clock.now += 10_000;
      await onProgress?.({ seconds: 45, durationSeconds: 90, framePath: '/nothing' });
      made.push((await h.service.progress(await fresh(renderId)))?.made);
      if (made.length === 2) throw new RenderError('bad_picture', 'mostly black');
    };
    await h.worker.runOnce();
    expect(made).toEqual([0, 0.5, 0, 0.5]);
  });

  it('repeats a short list', async () => {
    const renderId = await start(FREE_SPEC, { mode: 'list', ids: [id(4), id(2)], filter: {} });
    await h.worker.runOnce();
    expect((await fresh(renderId)).presets).toEqual([id(4), id(2), id(4)]);
  });

  it('tries other presets from the same filter when the picture is bad', async () => {
    h.renderer.before = (attempt) => {
      if (attempt < 3) throw new RenderError('bad_picture', 'mostly black');
    };
    const renderId = await start();
    await h.worker.runOnce();
    expect((await fresh(renderId)).status).toBe('done');
    const [first, second] = h.rendered.map(({ presets }) => presets);
    expect(second?.some((path) => first?.includes(path))).toBe(false);
    expect(h.rendered.flatMap((r) => r.presets).every((path) => path.startsWith('B/'))).toBe(true);
  });

  describe('when the renderer crashes', () => {
    const crash = () => {
      throw new CrashedError('render_failed', 'Renderer exited with 139');
    };
    const black = () => {
      throw new RenderError('bad_picture', 'mostly black');
    };
    const list: PresetSelection = { mode: 'list', ids: [id(1), id(2)], filter: {} };

    it.each([inB, list])('tries once more with the same presets', async (selection) => {
      const { worker, logged } = other({
        render: async (input) => {
          const result = await h.render(input);
          if (h.rendered.length === 1) crash();
          return result;
        },
      });
      const renderId = await start(FREE_SPEC, selection);
      await worker.runOnce();
      expect((await fresh(renderId)).status).toBe('done');
      const [first, second] = h.rendered.map(({ presets }) => presets);
      expect(second).toEqual(first);
      expect(logged).toEqual(['the renderer crashed, trying again', 'render done']);
      // Each counts for what we allow a day.
      expect(await h.store.triesSince(0)).toBe(2);
    });

    it.each([
      { name: 'twice', steps: [crash, crash], code: 'render_failed' },
      { name: 'after bad pictures', steps: [black, black, crash], code: 'render_failed' },
      { name: 'between bad pictures', steps: [black, crash, black], code: 'bad_picture' },
    ])('gives up in the end: $name', async ({ steps, code }) => {
      h.renderer.before = (attempt) => steps[attempt - 1]?.();
      const renderId = await start(PAID_SPEC);
      await h.worker.runOnce();
      expect(h.rendered).toHaveLength(steps.length);
      expect(await fresh(renderId)).toMatchObject({ status: 'failed', error: { code } });
      expect(await credits()).toBe(5);
    });
  });

  it("doesn't swap presets someone chose, and returns the credits", async () => {
    h.renderer.before = () => {
      throw new RenderError('bad_picture', 'mostly black');
    };
    const renderId = await start(PAID_SPEC, { mode: 'list', ids: [id(1)], filter: {} });
    expect(await credits()).toBe(2);
    await h.worker.runOnce();
    expect(h.rendered).toHaveLength(1);
    expect(await fresh(renderId)).toMatchObject({
      status: 'failed',
      error: { code: 'bad_picture' },
    });
    expect(await credits()).toBe(5);
  });

  it('keeps internal details out of the error', async () => {
    h.renderer.before = () => {
      throw new Error('ENOENT /home/secret');
    };
    const renderId = await start();
    await h.worker.runOnce();
    expect((await fresh(renderId)).error?.code).toBe('internal');
    expect(JSON.stringify((await fresh(renderId)).error)).not.toContain('secret');
  });

  it('serves paid renders first', async () => {
    const free = await start();
    h.clock.now += 1000;
    const paid = await start({ ...PAID_SPEC, quality: '1080p' });
    expect(await h.service.queuePosition(await fresh(free))).toBe(1);
    expect(await h.service.queuePosition(await fresh(paid))).toBe(0);
    await h.worker.runOnce();
    expect((await fresh(paid)).status).toBe('done');
    expect((await fresh(free)).status).toBe('queued');
  });

  it('runs until stopped', async () => {
    const stop = new AbortController();
    const running = h.worker.run(stop.signal, 5);
    const renderId = await start();
    await expect.poll(async () => (await fresh(renderId)).status).toBe('done');
    stop.abort();
    await running;
  });

  it('looks for work when it is told to', async () => {
    const stop = new AbortController();
    let wake = () => {};
    let idles = 0;
    const idle = () => {
      idles++;
      return new Promise<void>((done) => {
        wake = done;
      });
    };
    const running = h.worker.run(stop.signal, 5, idle);
    await expect.poll(() => idles).toBe(1);
    const renderId = await start();
    wake();
    await expect.poll(() => idles).toBe(2);
    expect((await fresh(renderId)).status).toBe('done');
    stop.abort();
    wake();
    await running;
  });
});

describe('a render whose worker died', () => {
  it('is started over once its lease runs out', async () => {
    const killed: string[] = [];
    const { worker } = other({ killOwned: async (owner) => void killed.push(owner) });
    const renderId = await start(PAID_SPEC);
    await h.store.claimRender('dead', h.clock.now + 1000);
    await mkdir(join(h.dir, 'work/dead/half-done'), { recursive: true });

    expect(await worker.runOnce()).toBe(false);
    expect((await fresh(renderId)).status).toBe('rendering');
    expect(await readdir(join(h.dir, 'work'))).toEqual(['dead']);
    expect(killed).toEqual([]);

    h.clock.now += 1001;
    await worker.runOnce();
    expect(await fresh(renderId)).toMatchObject({ status: 'done', attempts: 2 });
    expect(await readdir(join(h.dir, 'work'))).toEqual([]);
    expect(killed).toEqual(['dead']);
    expect(await credits()).toBe(2);
  });

  it('is given up on and refunded the second time', async () => {
    const renderId = await start(PAID_SPEC);
    await h.store.claimRender('dead', h.clock.now - 1);
    await h.store.releaseAbandoned(h.clock.now, 2, { code: 'x', message: '' });
    expect((await fresh(renderId)).status).toBe('queued');
    await h.store.claimRender('dead too', h.clock.now - 1);
    expect(await h.worker.runOnce()).toBe(false);
    expect(await fresh(renderId)).toMatchObject({ status: 'failed', error: { code: 'internal' } });
    expect(await credits()).toBe(5);
  });

  it('is left alone by the old worker if that was only slow', async () => {
    const renderId = await start(PAID_SPEC);
    const render = await h.store.claimRender('slow', h.clock.now - 1);
    if (!render) throw new Error('Nothing to claim');
    await h.worker.runOnce();
    const done = await fresh(renderId);
    expect(done.status).toBe('done');

    const failure = { code: 'internal', message: '' };
    expect(await h.store.failRender(render, 'slow', failure, h.clock.now)).toBe(false);
    const made = { video: done.video ?? '', now: 1, expiresAt: 2, bytes: 3 };
    expect(await h.store.finishRender(renderId, 'slow', made)).toBe(false);
    expect(await h.store.requeueRender(renderId, 'slow', { countAttempt: true })).toBe(false);
    expect(await h.store.startTry(renderId, 'slow', { presets: [], durationSeconds: 1 }, 1)).toBe(
      false,
    );
    expect(await h.store.renewLease(renderId, 'slow', 1)).toBe(false);
    expect(await fresh(renderId)).toEqual(done);
    expect(await credits()).toBe(2);
  });

  it('is not done if the same worker started over while its old video was looked at', async () => {
    const renderId = await start(PAID_SPEC);
    const claim = () => h.store.claimRender('worker', h.clock.now + 1000);
    await claim();
    const queue = new LocalQueue({ store: h.store, storage: h.storage, copies: 2 });
    const size = h.storage.size.bind(h.storage);
    h.storage.size = async (key) => {
      await h.store.requeueRender(renderId, 'worker', { countAttempt: false });
      await claim();
      return size(key);
    };
    expect(await queue.finish(renderId, 'worker')).toBe(false);
    expect((await fresh(renderId)).status).toBe('rendering');
  });

  it('has a file of its own in each claim, also of the same worker', async () => {
    // Ids are random and can look like this.
    const id = 'ren_a--b-';
    await h.store.createRender({
      ...{ id, accountId: h.account.id, uploadId: await h.upload(), ip: 'x' },
      ...{ spec: FREE_SPEC, selection: inB, credits: 0 },
      ...{ idempotencyKey: null, requestHash: '', createdAt: h.clock.now },
    });
    const claim = async () => {
      await h.store.claimRender('worker', h.clock.now + 1000);
      return h.videoOf(id);
    };
    const about = async (key: string) => [
      await h.store.isFileKnown(key),
      await h.store.ownerOf(key),
    ];
    const old = await claim();
    expect(await about(old)).toEqual([true, h.account.id]);
    await h.store.requeueRender(id, 'worker', { countAttempt: false });
    expect(await h.store.isFileKnown(old)).toBe(false);
    const current = await claim();
    expect(current).not.toBe(old);
    expect(await about(old)).toEqual([false, undefined]);
    const { uploadId } = (await h.store.renderOf(id, 'worker')) ?? {};
    const files = [old, current, `uploads/${uploadId}`, 'uploads/other', `${current}.part`, 'else'];
    expect([...(await h.store.knownFiles(files))]).toEqual([current, `uploads/${uploadId}`]);
    expect(await about(current)).toEqual([true, h.account.id]);
  });
});

describe('an idle worker', () => {
  it('only looks whether something waits, or was left by a worker that is gone', async () => {
    const looked = vi.spyOn(h.store, 'storedBytes');
    expect(await h.worker.runOnce()).toBe(false);
    expect(looked).not.toHaveBeenCalled();
    const renderId = await start(PAID_SPEC);
    await h.store.claimRender('dead', h.clock.now - 1);
    expect(await h.store.queuedRenders()).toBe(0);
    await h.worker.runOnce();
    expect((await fresh(renderId)).status).toBe('done');
  });
});

describe('a worker that loses its lease', () => {
  it('stops rendering and changes nothing', async () => {
    const { worker, logged } = other({
      leaseMs: 60,
      render: async (_input, { signal }) => {
        await h.store.releaseAbandoned(h.clock.now + 1000, 2, { code: 'x', message: '' });
        await h.store.claimRender('another', h.clock.now + 60_000);
        await once(signal, 'abort');
        throw new Error('stopped');
      },
    });
    const renderId = await start(PAID_SPEC);
    await worker.runOnce();
    expect(await fresh(renderId)).toMatchObject({ status: 'rendering', attempts: 2 });
    expect(await h.store.activeOwners(h.clock.now)).toEqual(['another']);
    expect(await credits()).toBe(2);
    expect(logged).toContain('render belongs to another worker now');
  });
});

describe('a worker that lost its lease before rendering', () => {
  it('does not start', async () => {
    let rendered = false;
    const { worker } = other({
      render: async (input) => {
        await h.store.releaseAbandoned(h.clock.now + 120_000, 2, { code: 'x', message: '' });
        await input.choosePresets(90);
        rendered = true;
        return h.render(input);
      },
    });
    const renderId = await start(PAID_SPEC);
    await worker.runOnce();
    expect(rendered).toBe(false);
    expect(await fresh(renderId)).toMatchObject({ status: 'queued', presets: null });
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
    expect(await fresh(renderId)).toMatchObject({ status: 'queued', attempts: 0, error: null });
    expect(await credits()).toBe(2);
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
    expect((await fresh(renderId)).status).toBe('queued');
    await expect(worker.runOnce()).rejects.toThrow('no daemon');
    expect(await fresh(renderId)).toMatchObject({ status: 'failed', error: { code: 'internal' } });
    expect(await credits()).toBe(5);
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
    expect((await fresh(renderId)).status).toBe('done');
    expect(await readdir(join(h.dir, 'work'))).toEqual([]);
  });

  it('waits for it to work before taking the next one', { timeout: 30_000 }, async () => {
    type Answer = (error?: Error) => void;
    const broken = new SandboxBrokenError('no daemon');
    let onCheck = (_answer: Answer) => {};
    /** The worker waits for the answer, so it does nothing else until the test gives one. */
    const nextCheck = () =>
      new Promise<Answer>((resolve) => {
        onCheck = resolve;
      });
    let renders = 0;
    const { worker, logged } = other({
      render: async (input) => {
        if (++renders === 2) throw broken;
        return h.render(input);
      },
      checkSandbox: () =>
        new Promise((resolve, reject) => {
          onCheck((error) => (error ? reject(error) : resolve()));
        }),
    });
    const second = await start();
    // Those that cost credits go first.
    const first = await start({ ...PAID_SPEC, quality: '1080p' });
    const stop = new AbortController();
    const checking = nextCheck();
    const running = worker.run(stop.signal, 1);
    let answer = await checking;
    for (let i = 0; i < 2; i++) {
      answer(broken);
      answer = await nextCheck();
      expect(worker.healthy()).toBe(false);
      expect(await fresh(first)).toMatchObject({ status: 'queued', attempts: 0 });
    }
    expect(logged).toEqual(Array(2).fill('worker failed, trying again'));

    answer();
    answer = await nextCheck();
    expect((await fresh(first)).status).toBe('done');
    expect(await fresh(second)).toMatchObject({ status: 'queued', attempts: 1 });
    expect(worker.healthy()).toBe(true);
    h.clock.now += 10 * 60_000;
    expect(worker.healthy()).toBe(false);

    answer();
    await expect.poll(async () => (await fresh(second)).status, { timeout: 20_000 }).toBe('done');
    stop.abort();
    await running;
  });
});

it('notices that Docker has stopped while there is nothing to do', {
  timeout: 20_000,
}, async () => {
  let works = true;
  let checks = 0;
  const { worker } = other({
    checkSandbox: async () => {
      checks++;
      if (!works) throw new Error('no Docker');
    },
  });
  const stop = new AbortController();
  const running = worker.run(stop.signal, 1);
  await expect.poll(() => worker.canWork()).toBe(true);
  works = false;
  await new Promise((done) => setTimeout(done, 50));
  expect(worker.canWork()).toBe(true);
  expect(checks).toBe(1);
  h.clock.now += 5 * 60_000;
  await expect.poll(() => worker.canWork()).toBe(false);
  works = true;
  await expect.poll(() => worker.canWork()).toBe(true);
  stop.abort();
  await running;
});

it.each(['Docker', 'the disk'])(
  'looks at %s during a long wait, without asking for work',
  async (what) => {
    const now = () => h.clock.now;
    const queue = new LocalQueue({ store: h.store, storage: h.storage, copies: 1, now });
    const claim = vi.spyOn(queue, 'claim');
    let works = true;
    const { worker } = other({
      queue,
      checkSandbox: async () => {
        if (!works && what === 'Docker') throw new Error('no Docker');
      },
      freeBytes: async () => (!works && what === 'the disk' ? 0 : Number.POSITIVE_INFINITY),
    });

    const stop = new AbortController();
    const untilOver = (over: AbortSignal) =>
      new Promise<void>((done) => over.addEventListener('abort', () => done(), { once: true }));
    const running = worker.run(stop.signal, 1, untilOver, 5);
    await expect.poll(() => worker.canWork()).toBe(true);
    const asked = claim.mock.calls.length;
    await new Promise((done) => setTimeout(done, 50));
    expect(claim).toHaveBeenCalledTimes(asked);
    works = false;
    await expect.poll(() => worker.canWork()).toBe(false);
    expect(claim).toHaveBeenCalledTimes(asked);
    works = true;
    await expect.poll(() => worker.canWork()).toBe(true);
    stop.abort();
    await running;
  },
);

it('can still work while the service does not answer, unless Docker has stopped too', {
  timeout: 20_000,
}, async () => {
  let isUp = true;
  let works = true;
  let looks = 0;
  const now = () => h.clock.now;
  const queue = new LocalQueue({ store: h.store, storage: h.storage, copies: 1, now });
  const claim = queue.claim.bind(queue);
  vi.spyOn(queue, 'claim').mockImplementation(async (owner) => {
    looks++;
    if (!isUp) throw new UnreachableError('no answer');
    return claim(owner);
  });
  const { worker } = other({
    queue,
    checkSandbox: async () => {
      if (!works) throw new Error('no Docker');
    },
  });
  const stop = new AbortController();
  const running = worker.run(stop.signal, 1);
  await expect.poll(() => worker.canWork()).toBe(true);
  isUp = false;
  const before = looks;
  await expect.poll(() => looks).toBeGreaterThan(before + 3);
  expect(worker.canWork()).toBe(true);
  works = false;
  await expect.poll(() => worker.canWork()).toBe(false);
  works = true;
  await new Promise((done) => setTimeout(done, 50));
  expect(worker.canWork()).toBe(false);
  isUp = true;
  await expect.poll(() => worker.canWork()).toBe(true);
  stop.abort();
  await running;
});

describe('a full disk', () => {
  /** The machine may be busy. */
  const patient = { timeout: 8000 };
  const noSpace = () => Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });

  it('fails nothing and shows in the health check until there is room', {
    timeout: 30_000,
  }, async () => {
    let full = true;
    const { worker, logged } = other({
      render: async (input) => {
        if (full) throw noSpace();
        return h.render(input);
      },
    });
    await h.store.addCredits(h.account.id, 5, 'more', 1);
    const first = await start(PAID_SPEC);
    const second = await start(PAID_SPEC);
    const stop = new AbortController();
    const running = worker.run(stop.signal, 1);
    await expect
      .poll(
        () => logged.filter((message) => message === 'worker failed, trying again').length,
        patient,
      )
      .toBeGreaterThan(1);
    for (const id of [first, second]) {
      await expect
        .poll(async () => fresh(id), patient)
        .toMatchObject({ status: 'queued', attempts: 0 });
    }
    expect(worker.healthy()).toBe(false);
    full = false;
    await expect.poll(async () => (await fresh(second)).status, patient).toBe('done');
    await expect.poll(() => worker.healthy(), patient).toBe(true);
    stop.abort();
    await running;
  });

  it('keeps it from working, until there is room', async () => {
    let free = 0;
    const { worker } = other({ freeBytes: async () => free });
    const seen: boolean[] = [];
    expect(worker.canWork()).toBe(false);
    await expect(worker.runOnce()).rejects.toThrow('full');
    seen.push(worker.canWork());
    free = Number.POSITIVE_INFINITY;
    await worker.runOnce();
    seen.push(worker.canWork());
    expect(seen).toEqual([false, true]);
  });

  it('is noticed when a tool only says that it failed', async () => {
    const { worker } = other({
      render: async () => {
        h.disk.free = 0;
        throw new RenderError('render_failed', 'Renderer exited with 1');
      },
    });
    const renderId = await start(PAID_SPEC);
    await expect(worker.runOnce()).rejects.toThrow('Renderer exited');
    expect(await fresh(renderId)).toMatchObject({ status: 'queued', attempts: 0 });
    // Not even started while there is no room.
    await expect(worker.runOnce()).rejects.toThrow('The disk is full');
    expect(await fresh(renderId)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('turns down a video that might not fit before rendering it', async () => {
    const needed = maxVideoBytes(PAID_SPEC, h.renderer.durationSeconds) * 2 + 1e9;
    const tooBig = await start(PAID_SPEC);
    h.disk.free = needed - 1;
    expect(await h.worker.runOnce()).toBe(true);
    expect(h.rendered).toEqual([]);
    expect(await fresh(tooBig)).toMatchObject({ status: 'failed', error: { code: 'no_room' } });
    expect(await credits()).toBe(5);

    for (const [spec, free] of [
      [FREE_SPEC, needed - 1],
      [PAID_SPEC, needed],
    ] as const) {
      h.disk.free = 1e12;
      const fits = await start(spec);
      h.disk.free = free;
      await h.worker.runOnce();
      expect((await fresh(fits)).status).toBe('done');
    }
  });

  it.each([
    [
      'while rendering',
      new RenderError('render_failed', 'Exited', { cause: 'No space left on device' }),
    ],
    [
      'while the renderer writes the file again',
      new RenderError('render_failed', 'Exited', {
        cause: 'ERROR: from element /GstFileSink:filesink0: No space left on the resource.',
      }),
    ],
    ['while saving', noSpace()],
  ])(
    'gives up a video when the disk fills up %s, and returns the credits',
    async (_when, error) => {
      h.renderer.before = () => {
        throw error;
      };
      const renderId = await start(PAID_SPEC);
      await h.worker.runOnce().catch(() => {});
      expect(await h.worker.runOnce()).toBe(false);
      expect(h.rendered).toHaveLength(1);
      expect(await fresh(renderId)).toMatchObject({ status: 'failed', error: { code: 'no_room' } });
      expect(await credits()).toBe(5);
    },
  );

  describe('and uploads', () => {
    const video = maxVideoBytes(PAID_SPEC, 90) * 2;
    const MiB = 1024 ** 2;

    it('leaves them the room that the video no longer needs', async () => {
      const answers: unknown[] = [];
      const upload = async () => answers.push(await h.upload().then(() => 'ok', String));
      const { worker } = other({
        render: async (input) => {
          const result = await h.render(input);
          h.disk.free = 5e9 + SONG_BYTES + video - 3 * MiB;
          await upload();
          const folder = join(dirname(input.outputPath), '.render-1');
          await mkdir(folder);
          await writeFile(join(folder, 'video.mp4.partial'), Buffer.alloc(2 * MiB));
          await upload();
          await writeFile(join(folder, 'video.mp4'), Buffer.alloc(2 * MiB));
          await upload();
          return result;
        },
      });
      const renderId = await start(PAID_SPEC);
      await worker.runOnce();
      expect((await fresh(renderId)).status).toBe('done');
      expect(answers).toEqual([expect.stringContaining('no room'), answers[0], 'ok']);
    });

    it('does not start a video in the room that those on their way have', async () => {
      await h.store.addCredits(h.account.id, 5, 'more', 1);
      const first = await start(PAID_SPEC);
      h.clock.now += 1;
      const second = await start(PAID_SPEC);
      const started = Promise.withResolvers<void>();
      const arrived = Promise.withResolvers<void>();
      const pull = async (body: ReadableStreamDefaultController) => {
        started.resolve();
        await arrived.promise;
        body.enqueue(Buffer.alloc(10 * MiB));
        body.close();
      };
      const slow = new ReadableStream({ pull }, { highWaterMark: 0 });
      const receiving = h.storage.receive('uploads/slow', slow, 10 * MiB);
      await started.promise;
      h.disk.free = video + 1e9 + 10 * MiB - 1;
      await h.worker.runOnce();
      expect(h.rendered).toEqual([]);
      expect(await fresh(first)).toMatchObject({ status: 'failed', error: { code: 'no_room' } });

      arrived.resolve();
      await receiving;
      await h.worker.runOnce();
      expect((await fresh(second)).status).toBe('done');
    });
  });

  it('is not what a tool says about a song', async () => {
    h.renderer.beforeDecoding = () => {
      throw new RenderError('bad_audio', 'no audio', { cause: 'No space left on device' });
    };
    const renderId = await start(PAID_SPEC);
    expect(await h.worker.runOnce()).toBe(true);
    expect(await fresh(renderId)).toMatchObject({ status: 'failed', error: { code: 'bad_audio' } });
  });
});

describe('the limit on renders', () => {
  const black = () => {
    throw new RenderError('bad_picture', 'mostly black');
  };
  const limited = async (limits: RenderLimits) => {
    await h.close();
    h = await harness({ startingCredits: 100, limits });
  };

  it('holds for retries with other presets too', async () => {
    await limited({ perDay: 5 });
    h.renderer.before = black;
    const ids: string[] = [];
    for (let i = 0; i < 4; i++, h.clock.now++) ids.push(await start(PAID_SPEC));
    while (await h.worker.runOnce());
    expect(h.rendered).toHaveLength(5);
    expect((await inOrder(ids, fresh)).map(({ status }) => status)).toEqual([
      'failed',
      'failed',
      'queued',
      'queued',
    ]);
    const { error } = await fresh(ids[1] ?? '');
    expect(error?.code).toBe('busy');
    expect(error?.message).toContain('Try again tomorrow');
    // Two came back.
    expect(await credits()).toBe(100 - 2 * 3);
  });

  it('lets what waits go on when there is room again', async () => {
    await limited({ perDay: 1 });
    const uploadId = await h.upload();
    await start(PAID_SPEC);
    h.clock.now += 1;
    const spent = h.clock.now;
    // Asked for by a copy without a limit, or before the limit was lowered.
    const unlimited = new RenderService({
      ...{ store: h.store, storage: h.storage, catalog: h.catalog, now: () => h.clock.now },
    });
    const request = { uploadId, spec: PAID_SPEC, selection: inB };
    const { id: second } = await unlimited.createRender(h.caller, request);
    await h.worker.runOnce();
    expect(await h.worker.runOnce()).toBe(false);
    expect(await fresh(second)).toMatchObject({ status: 'queued', attempts: 0 });
    h.clock.now = spent + DAY;
    await h.worker.runOnce();
    expect((await fresh(second)).status).toBe('done');
  });

  it('puts a render back that lost the last place to another copy', async () => {
    await limited({ perDay: 1 });
    const renderId = await start(PAID_SPEC);
    h.renderer.beforeDecoding = async () => {
      const [owner = ''] = await h.store.activeOwners(h.clock.now);
      await h.store.startTry(renderId, owner, { presets: [], durationSeconds: 1 }, h.clock.now);
    };
    await h.worker.runOnce();
    expect(h.rendered).toHaveLength(0);
    expect(await fresh(renderId)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('counts by the time of rendering, not of asking', async () => {
    await limited({ perDay: 1 });
    await start(PAID_SPEC);
    h.clock.now += DAY;
    await h.worker.runOnce();
    await expect(start(PAID_SPEC)).rejects.toMatchObject({ code: 'busy' });
    h.clock.now += DAY;
    await start(PAID_SPEC);
  });

  it('can be for a calendar month, and outlasts the account', async () => {
    await limited({ perMonth: 1 });
    h.clock.now = Date.UTC(2027, 11, 5);
    await start(PAID_SPEC);
    await h.worker.runOnce();
    await h.service.deleteAccount(h.account);
    const { account } = await h.service.createAccount('192.0.2.7');
    const again = async () => {
      const uploadId = await h.upload(account);
      const request = { uploadId, spec: FREE_SPEC, selection: inB };
      return h.service.createRender({ account, ip: '192.0.2.7' }, request);
    };
    h.clock.now = Date.UTC(2028, 0, 1) - 1;
    await expect(again()).rejects.toThrow('limit for this month. Try again on 1 January');
    h.clock.now += 1;
    await again();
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
