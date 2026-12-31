import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './api/app.ts';
import { BUCKET_FILES, bucketFileRoutes } from './api/bucket-files.ts';
import { clientNetwork } from './api/client.ts';
import { Downloads } from './api/downloads.ts';
import { fileRoutes, pageRoutes, presetFileRoutes } from './api/files.ts';
import { listen } from './api/listen.ts';
import { operatorRoutes } from './api/operator.ts';
import { RequestLog } from './api/request-log.ts';
import { hasToken, RemoteWorker, workerRoutes } from './api/worker.ts';
import { bucketStorage, queueDoorbell } from './aws.ts';
import type { Config } from './config.ts';
import { currentCommit, healthRoutes } from './health.ts';
import type { Log } from './log.ts';
import { FakePayments } from './payments/fake.ts';
import { StripePayments } from './payments/stripe.ts';
import { loadCatalog } from './presets/pack.ts';
import { renderVideo } from './render/render.ts';
import { type Sandbox, sandboxFor } from './render/sandbox.ts';
import { RenderBudget } from './service/budget.ts';
import { openDatabase, openUpdatedDatabase } from './service/database.ts';
import { OpenIdProvider } from './service/openid.ts';
import { LocalQueue, reservedBytes, writtenIn } from './service/queue.ts';
import { checkRights } from './service/rights.ts';
import { RenderService } from './service/service.ts';
import { SignIn } from './service/sign-in.ts';
import { Store } from './service/store.ts';
import { Worker } from './service/worker.ts';
import { SignedLinks } from './storage/links.ts';
import { LocalStorage } from './storage/local.ts';
import { videoKey } from './storage/storage.ts';

const CLEAN_UP_MS = 10 * 60 * 1000;
const SAVE_SENT_MS = 60 * 1000;
const COUNT_REQUESTS_MS = 60 * 1000;
/** Stopping takes at most the sum of these two. */
const PUT_BACK_MS = 10_000;
const FINISH_REQUESTS_MS = 3000;

/** Starts the API and one render worker in this process. */
export async function startServer(
  config: Config,
  sandbox: Sandbox,
  log: Log,
  /** Shorter times for tests. */
  times: { leaseMs?: number; slackMs?: number } = {},
) {
  const presets = join(config.dataDir, 'presets');
  const catalog = await loadCatalog(join(presets, 'index.json'), [
    'presets/removed.json',
    'presets/screened-out.json',
  ]);
  await mkdir(config.dataDir, { recursive: true });
  // With a role, the deploy has updated the tables, so the logins needn't be able to change them.
  const database = await (config.role ? openUpdatedDatabase : openDatabase)(config.database);
  if (config.role) await checkRights(database);
  const store = new Store(database);
  const workDir = join(config.dataDir, 'work');
  const copies = config.isWorkerElsewhere ? 1 : 2;
  const local: LocalStorage = new LocalStorage({
    dir: join(config.dataDir, 'files'),
    baseUrl: config.publicUrl,
    secret: config.linkSecret,
    reservedBytes: () =>
      reservedBytes(store, Date.now(), copies, ({ owner, video }) =>
        copies === 1 ? local.size(videoKey(video)) : writtenIn(workDir, owner),
      ),
  });
  const links = new SignedLinks({
    ...{ baseUrl: config.publicUrl, secret: config.linkSecret, path: BUCKET_FILES },
  });
  const bucket =
    config.bucket &&
    (await bucketStorage(config.bucket, (key, { filename, expiresAt }) =>
      links.sign({ method: 'GET', key, expiresAt, extra: filename }),
    ));
  const storage = bucket?.storage ?? local;
  const doorbell = config.queue && queueDoorbell(config.queue);
  const budget = new RenderBudget(store, config.renderLimits);
  const fake = config.payments === 'fake' ? new FakePayments(config.publicUrl) : undefined;
  const stripe =
    config.payments === 'stripe' && config.stripe
      ? new StripePayments({
          ...{ ...config.stripe, publicUrl: config.publicUrl },
          onCheckout: (accountId, checkout) => service.addCheckout(accountId, checkout),
        })
      : undefined;
  const { workerToken: token, operatorToken } = config;
  const remoteWorker = config.isWorkerElsewhere
    ? new RemoteWorker(store, { listens: !!doorbell })
    : undefined;
  const service = new RenderService({
    ...{ store, storage, catalog, budget },
    startingCredits: config.startingCredits,
    maxQuality: config.maxQuality,
    creditsForSale: config.payments !== 'off',
    isUploadBilled: !!bucket,
    expireCheckout: stripe && ((checkout) => stripe.expireCheckout(checkout)),
    isPaused: async () => (await remoteWorker?.isGone(Date.now())) ?? false,
    ...(doorbell ? { ring: doorbell.ring } : {}),
    log,
  });
  const payments = fake ?? stripe;
  const google =
    config.google &&
    new OpenIdProvider({
      ...{ ...config.google, name: 'google', issuer: 'https://accounts.google.com' },
      redirectUri: new URL('/v1/session/google/callback', config.publicUrl).href,
    });
  const signIn = new SignIn({ store, service, google, publicUrl: config.publicUrl, log });
  // CloudFront sends the videos then, and there may be several copies of this.
  const downloads = new Downloads(config.downloadLimits, Date.now, bucket ? store : undefined);
  const saveSent = async () => {
    try {
      await downloads.save((day, bytes) => store.addSent(day, bytes));
    } catch (error) {
      log('saving what was sent failed', { level: 'error', error: String(error) });
    }
  };
  const requestLog = new RequestLog(log);
  const app = createApp({
    ...{
      service,
      signIn,
      log,
      clientIp: clientNetwork({ proxies: config.proxies, secret: config.linkSecret }),
      downloads,
      requestLog,
      role: config.role,
    },
    ...(payments ? { payments } : {}),
    ...(bucket ? { fileOrigins: [bucket.origin] } : {}),
    ...(token ? { isWorker: hasToken(token) } : {}),
    ...(operatorToken ? { isOperator: hasToken(operatorToken) } : {}),
  });
  if (fake)
    app.route(
      '/',
      fake.routes((purchase) => service.addPurchase(purchase)),
    );
  app.route(
    '/',
    fileRoutes(local, {
      samples: join(config.dataDir, 'samples'),
      isKnown: (key) => store.isFileKnown(key),
      ownerOf: (key) => store.ownerOf(key),
    }),
  );
  if (bucket) {
    app.route(
      '/',
      bucketFileRoutes({
        ...{ links, downloadUrl: bucket.cloudFrontUrl },
        size: (key) => storage.size(key),
        ownerOf: (key) => store.ownerOf(key),
        ...(config.role ? { saveCounted: saveSent } : {}),
      }),
    );
  }
  if (operatorToken) app.route('/', operatorRoutes({ service, log, token: operatorToken }));

  const queue = new LocalQueue({ store, storage, copies, budget, log, ...times });
  if (token) {
    app.route(
      '/',
      workerRoutes(
        {
          ...{ queue, store, storage, catalog, token, log },
          filesUrl: bucket?.workerOrigin ?? config.publicUrl,
          ...(doorbell ? { doorbell: doorbell.login } : {}),
        },
        remoteWorker,
      ),
    );
  }
  const worker = new Worker({
    ...{ catalog, log, queue, ...times },
    render: (input, job) => renderVideo(sandboxFor(sandbox, job), input),
    presetPath: (path) => join(presets, 'pack', path),
    workDir,
    checkSandbox: async () => sandbox.check?.(),
    killOwned: async (owner) => sandbox.killOwned?.(owner),
  });
  const commit = config.commit ?? (await currentCommit());
  app.route(
    '/',
    healthRoutes({ commit, store, ...(remoteWorker ? { remoteWorker } : { worker }) }),
  );
  // With a role, the page and the presets come from elsewhere, and their files may not even be here.
  if (!config.role) {
    const presetFiles = { thumbnails: join(presets, 'thumbnails'), pack: join(presets, 'pack') };
    app.route('/', presetFileRoutes(catalog, presetFiles));
    app.route('/', pageRoutes({ catalog, dataDir: config.dataDir }));
  }

  // Reads what was sent before this start.
  await saveSent();
  const server = await listen(app.fetch, config);
  log('listening', { url: config.publicUrl, presets: catalog.size, commit });

  // Not before: a copy that can't listen shouldn't touch the queue.
  const stopping = new AbortController();
  const working = remoteWorker ? undefined : worker.run(stopping.signal);
  const cleanUp = async () => {
    try {
      if (!remoteWorker) await sandbox.killExpired?.();
    } catch (error) {
      log('clean up failed', { level: 'error', step: 'containers', error: String(error) });
    }
    await service.cleanUp();
  };
  // With a role, a schedule outside calls `operatorRoutes` instead.
  const timers = config.role
    ? []
    : [
        setInterval(cleanUp, CLEAN_UP_MS),
        setInterval(saveSent, SAVE_SENT_MS),
        setInterval(() => requestLog.flush(), COUNT_REQUESTS_MS),
      ];

  /**
   * Puts the current render back in the queue while the site still answers, then
   * closes that. Whatever is left undone here is found by the next process.
   */
  return async function stop() {
    for (const timer of timers) clearInterval(timer);
    stopping.abort();
    await Promise.race([working, sleep(PUT_BACK_MS)]);
    const closed = new Promise((resolve) => server.close(resolve));
    await Promise.race([closed, sleep(FINISH_REQUESTS_MS)]);
    server.closeAllConnections();
    requestLog.flush();
    log('stopped');
    await saveSent();
    await store.close();
  };
}
