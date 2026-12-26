import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Preset, PresetCatalog } from '../../../src/presets/catalog.ts';
import type { RenderInput, RenderResult } from '../../../src/render/render.ts';
import type { RenderSpec } from '../../../src/render/spec.ts';
import { RenderBudget, type RenderLimits } from '../../../src/service/budget.ts';
import type { OpenIdProvider } from '../../../src/service/openid.ts';
import { LocalQueue, reservedBytes, writtenIn } from '../../../src/service/queue.ts';
import { RenderService, type RenderServiceOptions } from '../../../src/service/service.ts';
import { SignIn } from '../../../src/service/sign-in.ts';
import { Store } from '../../../src/service/store.ts';
import { Worker } from '../../../src/service/worker.ts';
import { LocalStorage } from '../../../src/storage/local.ts';
import { uploadKey, videoKey } from '../../../src/storage/storage.ts';
import { forVisitors, testDatabase } from './database.ts';

export const id = (n: number) => n.toString(16).padStart(12, '0');
export const FREE_SPEC: RenderSpec = { quality: '720p', fps: 30, presetSeconds: 30 };
export const PAID_SPEC: RenderSpec = { quality: '4k', fps: 30, presetSeconds: 30 };
export const DAY = 24 * 60 * 60 * 1000;

/** Presets 0-9 are in A, 10-19 in B. */
const presets = Array.from({ length: 20 }, (_, n): Preset => {
  const category = n < 10 ? 'A' : 'B';
  return { id: id(n), name: `p${n}`, category, path: `${category}/p${n}.milk` };
});

/** Like `map`, one after the other. */
export async function inOrder<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (const item of items) results.push(await work(item));
  return results;
}

/** What the harness uploads. */
const SONG = 'song';
export const SONG_BYTES = SONG.length;

/** The whole service in a temporary directory, with a renderer that only pretends. */
export async function harness(
  options: {
    baseUrl?: string;
    limits?: RenderLimits;
    google?: OpenIdProvider | undefined;
    /** Asks the disk for its free space, which takes a moment, instead of going by `disk`. */
    realDisk?: boolean;
    /** Has its worker on another machine. */
    remote?: boolean;
    /** Gives what visitors use only the rights of the public half. The worker and `store` keep all. */
    isPublic?: boolean;
  } & Partial<RenderServiceOptions> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'service-'));
  const { baseUrl = 'http://x', limits, google, realDisk, remote, ...others } = options;
  const { isPublic, ...serviceOptions } = others;
  const clock = { now: 1_800_000_000_000 };
  const now = () => clock.now;
  const database = await testDatabase();
  const store = new Store(database);
  /** Room on the disk that has everything. */
  const disk = { free: 1e12 };
  const freeBytes = async () => disk.free;
  const workDir = join(dir, 'work');
  const copies = remote ? 1 : 2;
  const storage: LocalStorage = new LocalStorage({
    ...{ dir: join(dir, 'files'), baseUrl, secret: 's' },
    ...(realDisk ? {} : { freeBytes }),
    reservedBytes: () =>
      reservedBytes(store, clock.now, copies, ({ owner, video }) =>
        remote ? storage.size(videoKey(video)) : writtenIn(workDir, owner),
      ),
  });
  const catalog = new PresetCatalog(presets);
  const budget = new RenderBudget(store, limits);
  const theirs = isPublic ? new Store(await forVisitors(database)) : store;
  const service = new RenderService({
    ...{ store: theirs, storage, catalog, now, ...serviceOptions },
    budget: isPublic ? new RenderBudget(theirs, limits) : budget,
  });
  const { log = () => {} } = serviceOptions;
  const signIn = new SignIn({ store: theirs, service, google, publicUrl: baseUrl, now, log });

  const rendered: { presets: string[]; input: RenderInput }[] = [];
  const renderer = {
    durationSeconds: 90,
    /** Makes videos this large, without taking the room. As short as their text if not set. */
    videoBytes: 0,
    beforeDecoding: (): void | Promise<void> => {},
    /** Throw to fail a render. */
    before: (_attempt: number): void => {},
    /** Can say how far it is. */
    during: (_input: RenderInput): void | Promise<void> => {},
    cover: undefined as Buffer | undefined,
  };
  const render = async (input: RenderInput): Promise<RenderResult> => {
    const { durationSeconds } = renderer;
    await renderer.beforeDecoding();
    rendered.push({ presets: await input.choosePresets(durationSeconds), input });
    renderer.before(rendered.length);
    await renderer.during(input);
    await writeFile(input.outputPath, `video of ${await readFile(input.audioPath, 'utf8')}`);
    if (renderer.videoBytes) await truncate(input.outputPath, renderer.videoBytes);
    const { cover } = renderer;
    return { durationSeconds, renderSeconds: 1, ...(cover ? { cover } : {}) };
  };
  const worker = new Worker({
    queue: new LocalQueue({ store, storage, copies, budget, now, log }),
    ...{ catalog, render, now, freeBytes },
    presetPath: (path) => path,
    workDir,
    log,
  });

  /** Where the video of a render is in storage, or would be. */
  const videoOf = async (id: string) => {
    const { rows } = await database.query('SELECT video FROM renders WHERE id = $1', [id]);
    return videoKey(String(rows[0]?.video));
  };

  const { account } = await service.createAccount('192.0.2.1');
  const upload = async (owner = account) => {
    const song = new Blob([SONG]);
    const created = await service.createUpload({ account: owner, ip: '192.0.2.1' }, song.size);
    await storage.receive(uploadKey(created.id), song.stream(), song.size);
    return created.id;
  };
  const caller = { account, ip: '192.0.2.1' };
  const close = async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  };
  return {
    ...{
      dir,
      disk,
      clock,
      database,
      store,
      storage,
      catalog,
      service,
      signIn,
      rendered,
      renderer,
      render,
      worker,
    },
    ...{ account, caller, upload, videoOf, close },
  };
}
