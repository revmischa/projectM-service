import { loadConfig } from './config.ts';
import { DockerSandbox } from './render/sandbox.ts';
import { startServer } from './server.ts';

const log = (message: string, details: Record<string, unknown> = {}) => {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), message, ...details })}\n`,
  );
};

// Uploads, videos and the database are nobody else's business.
process.umask(0o077);

const config = loadConfig(process.env);
const stop = await startServer(config, new DockerSandbox(config.renderer), log);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log('stopping');
    stop().then(
      () => process.exit(0),
      (error: unknown) => {
        log('stopping failed', { error: String(error) });
        process.exit(1);
      },
    );
  });
}
