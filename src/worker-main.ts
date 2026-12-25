// Renders for a service on another machine. It only makes calls to that, and listens to nothing.
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLog } from './log.ts';
import { loadCatalog } from './presets/pack.ts';
import { renderVideo } from './render/render.ts';
import { DockerSandbox, sandboxFor } from './render/sandbox.ts';
import { ASK_MS, Listener } from './service/doorbell.ts';
import { LogSender } from './service/log-sender.ts';
import { RemoteQueue } from './service/remote-queue.ts';
import { Worker } from './service/worker.ts';
import { loadWorkerConfig } from './worker-config.ts';

/** About ten minutes, since a video that is done is worth waiting for the network. */
const RECORD_TRIES = 45;
const CLEAN_UP_MS = 10 * 60_000;
const PUT_BACK_MS = 10_000;
/** An idle worker has nothing to say, and then nothing is sent. */
const SEND_LOG_MS = 10_000;

process.umask(0o077);

const config = loadWorkerConfig(process.env);
// Nothing that is started from here needs it.
delete process.env.WORKER_TOKEN;
const presets = join(config.dataDir, 'presets');
const catalog = await loadCatalog(join(presets, 'index.json'), [
  'presets/removed.json',
  'presets/screened-out.json',
]);
const sandbox = new DockerSandbox(config.renderer);
const queue = new RemoteQueue({
  url: config.serviceUrl,
  token: config.token,
  presets: catalog.version,
  ...(config.filesOrigin ? { filesOrigin: config.filesOrigin } : {}),
});
const logHere = createLog();
const sender = new LogSender(
  (lines) => queue.sendLog(lines),
  (error) => logHere('could not send the log', { level: 'error', error: String(error) }),
);
const log = createLog((line) => {
  process.stdout.write(line);
  sender.add(line);
});
const worker = new Worker({
  render: (input, job) => renderVideo(sandboxFor(sandbox, job), input),
  presetPath: (path) => join(presets, 'pack', path),
  workDir: join(config.dataDir, 'work'),
  checkSandbox: () => sandbox.check(),
  killOwned: (owner) => sandbox.killOwned(owner),
  recordTries: RECORD_TRIES,
  ...{ queue, catalog, log },
});

const stopping = new AbortController();
const listener = new Listener({
  login: () => queue.doorbell(),
  canWork: () => worker.canWork(),
  log,
});
const working = Promise.all([
  worker.run(stopping.signal, ASK_MS, () =>
    listener.wait(stopping.signal, queue.isBusy ? ASK_MS : undefined),
  ),
  listener.run(stopping.signal),
]);
setInterval(() => {
  sandbox
    .killExpired()
    .catch((error: unknown) => log('clean up failed', { level: 'error', error: String(error) }));
}, CLEAN_UP_MS);
setInterval(() => sender.flush(), SEND_LOG_MS);
log('working', { service: config.serviceUrl, presets: catalog.version });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    log('stopping');
    stopping.abort();
    await Promise.race([working.then(() => sender.flush()), sleep(PUT_BACK_MS)]);
    process.exit(0);
  });
}
