import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Log } from '../log.ts';
import { ServiceError } from '../service/errors.ts';
import type { RenderService } from '../service/service.ts';
import { hasToken } from './worker.ts';

/** So that a mistake doesn't turn people away for weeks. */
const LONGEST_PAUSE_MS = 2 * 24 * 60 * 60 * 1000;

const pauseSchema = z.strictObject({ until: z.iso.datetime() });

const takeDownSchema = z.strictObject({
  /** Its id, or a link to it. Such a link may have ended long ago. */
  video: z
    .string()
    .transform((text) => text.replace(/^.*\/videos\//, '').replace(/\.mp4(\?.*)?$/, ''))
    .pipe(z.string().regex(/^[\w-]{1,200}$/)),
  closeAccount: z.boolean().default(false),
});

export interface OperatorRoutesOptions {
  service: Pick<RenderService, 'cleanUp' | 'pauseNew' | 'takeDown'>;
  /** Of whoever runs the service, and its schedules. */
  token: string;
  log: Log;
  now?: () => number;
}

/** What a schedule outside calls, where no process of ours runs all the time, and what a person has to do by hand. */
export function operatorRoutes({ service, token, log, now = Date.now }: OperatorRoutesOptions) {
  const isOperator = hasToken(token);
  const app = new Hono();
  for (const path of ['/v1/back/clean-up', '/v1/back/pause', '/v1/back/take-down']) {
    app.use(path, bodyLimit({ maxSize: 1024 }), async (c, next) => {
      if (!isOperator(c)) throw new ServiceError('unauthorized', 'Wrong operator token');
      await next();
    });
  }
  app.post('/v1/back/clean-up', async (c) => {
    const ok = await service.cleanUp();
    return c.json({ ok }, ok ? 200 : 500);
  });
  app.post('/v1/back/pause', async (c) => {
    const parsed = pauseSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw new ServiceError('invalid_request', z.prettifyError(parsed.error));
    const until = Date.parse(parsed.data.until);
    if (until > now() + LONGEST_PAUSE_MS) {
      throw new ServiceError('invalid_request', 'A pause can last two days at most');
    }
    await service.pauseNew(until);
    log('pause set', { until: parsed.data.until });
    return c.json({});
  });
  app.post('/v1/back/take-down', async (c) => {
    const parsed = takeDownSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw new ServiceError('invalid_request', z.prettifyError(parsed.error));
    const { video, closeAccount } = parsed.data;
    return c.json(await service.takeDown(video, { closeAccount }));
  });
  return app;
}
