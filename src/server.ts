import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { createApp } from './api/app.ts';
import { fileRoutes, pageRoutes, presetFileRoutes } from './api/files.ts';
import type { Config } from './config.ts';
import { FakePayments } from './payments/fake.ts';
import { StripePayments } from './payments/stripe.ts';
import { loadCatalog } from './presets/pack.ts';
import { renderVideo } from './render/render.ts';
import type { Sandbox } from './render/sandbox.ts';
import { RenderService } from './service/service.ts';
import { Store } from './service/store.ts';
import { Worker } from './service/worker.ts';
import { LocalStorage } from './storage/local.ts';

const CLEAN_UP_MS = 10 * 60 * 1000;

export type Log = (message: string, details?: Record<string, unknown>) => void;

/** Starts the API and one render worker in this process. */
export async function startServer(config: Config, sandbox: Sandbox, log: Log) {
  const presets = join(config.dataDir, 'presets');
  const catalog = await loadCatalog(join(presets, 'index.json'), [
    'presets/removed.json',
    'presets/screened-out.json',
  ]);
  await mkdir(config.dataDir, { recursive: true });
  const store = new Store(join(config.dataDir, 'service.sqlite'));
  const storage = new LocalStorage({
    dir: join(config.dataDir, 'files'),
    baseUrl: config.publicUrl,
    secret: config.linkSecret,
  });
  const service = new RenderService({
    ...{ store, storage, catalog },
    startingCredits: config.startingCredits,
    maxRendersPerDay: config.maxRendersPerDay,
    creditsForSale: config.payments !== 'off',
  });

  const fake = config.payments === 'fake' ? new FakePayments(config.publicUrl) : undefined;
  const stripe =
    config.payments === 'stripe' && config.stripe
      ? new StripePayments({ ...config.stripe, publicUrl: config.publicUrl })
      : undefined;
  const payments = fake ?? stripe;
  const app = createApp({
    ...{ service, log, clientIp: clientIp(config.trustProxy) },
    ...(payments ? { payments } : {}),
  });
  if (fake)
    app.route(
      '/',
      fake.routes((purchase) => service.addPurchase(purchase)),
    );
  app.route('/', fileRoutes(storage, { maxBytesPerDay: config.maxDownloadBytesPerDay }));
  const presetFiles = { thumbnails: join(presets, 'thumbnails'), pack: join(presets, 'pack') };
  app.route('/', presetFileRoutes(catalog, presetFiles));

  app.route('/', pageRoutes());

  const worker = new Worker({
    ...{ store, storage, catalog, log },
    render: (input) => renderVideo(sandbox, input),
    presetPath: (path) => join(presets, 'pack', path),
    workDir: join(config.dataDir, 'work'),
  });
  await worker.recover();
  const stopping = new AbortController();
  const working = worker.run(stopping.signal);
  const cleaning = setInterval(() => {
    service.cleanUp().catch((error: unknown) => log('clean up failed', { error: String(error) }));
  }, CLEAN_UP_MS);

  const server = serve({ fetch: app.fetch, port: config.port });
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  log('listening', { url: config.publicUrl, presets: catalog.size });

  /** Finishes the current render first. */
  return async function stop() {
    clearInterval(cleaning);
    stopping.abort();
    server.close();
    await working;
    store.close();
  };
}

function clientIp(trustProxy: boolean) {
  return (c: Context): string => {
    // The last entry is the one our own proxy added. The rest is up to the client.
    const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    return (trustProxy && forwarded) || getConnInfo(c).remote.address || 'unknown';
  };
}
