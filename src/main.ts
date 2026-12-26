import { readParameter } from './aws.ts';
import { loadConfig } from './config.ts';
import { createLog } from './log.ts';
import { DockerSandbox } from './render/sandbox.ts';
import { withSecrets } from './secrets.ts';
import { startServer } from './server.ts';

const log = createLog();

// Uploads, videos and the database are nobody else's business.
process.umask(0o077);

const config = loadConfig(await withSecrets(process.env, readParameter));
const stop = await startServer(config, new DockerSandbox(config.renderer), log);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log('stopping');
    stop().then(
      () => process.exit(0),
      (error: unknown) => {
        log('stopping failed', { level: 'error', error: String(error) });
        process.exit(1);
      },
    );
  });
}
