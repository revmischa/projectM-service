import type { HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import type { Context, MiddlewareHandler } from 'hono';
import { requestLimit } from './client.ts';

/**
 * Whatever they are for. Opening the page takes about 20, and looking through presets or moving
 * around in a video up to a thousand, so this fits a whole office behind one address.
 */
export const REQUESTS_PER_MINUTE = 6000;
/** Ten monitors behind one address, each asking every five seconds. */
export const HEALTH_CHECKS_PER_MINUTE = 120;

/**
 * What is exempt counts toward the day's total, but goes on when that or an address is at its limit:
 * health checks, and our worker and payments once they have shown that it is them.
 */
export type RequestEnv = { Variables: { isExempt?: boolean } };

/** Thrown to close the connection instead of answering. */
export class HangUp extends Error {
  override name = 'HangUp';
}

export function hangUp(c: Context): Response {
  // Tests have no connection.
  (c.env as Partial<HttpBindings> | undefined)?.incoming?.socket.destroy();
  return RESPONSE_ALREADY_SENT;
}

export interface RequestLimitOptions {
  clientIp: (c: Context) => string;
  /** Whether a request has the token of the worker on another machine. */
  isWorker?: ((c: Context) => boolean) | undefined;
  /** Whether it has the token of `operatorRoutes`. */
  isOperator?: ((c: Context) => boolean) | undefined;
  now?: (() => number) | undefined;
}

/** Goes in front of everything else, so that too many requests cost next to nothing. */
export function limitRequests(options: RequestLimitOptions): MiddlewareHandler<RequestEnv> {
  const { clientIp, isWorker, isOperator, now } = options;
  const countRequest = requestLimit(REQUESTS_PER_MINUTE, now);
  // Apart from the others, so that a monitor isn't cut off because of someone next to it.
  const countHealthCheck = requestLimit(HEALTH_CHECKS_PER_MINUTE, now);
  return async (c, next) => {
    const isHealthCheck = c.req.path === '/v1/back/health';
    const isOurs =
      (/^\/(v1\/back\/worker|files)\//.test(c.req.path) && isWorker?.(c)) ||
      // A pause has to work above all on a day when everything is at its limit.
      (/^\/v1\/back\/(clean-up|pause|take-down)$/.test(c.req.path) && isOperator?.(c));
    if (isHealthCheck || isOurs) c.set('isExempt', true);
    if (!isOurs) {
      try {
        (isHealthCheck ? countHealthCheck : countRequest)(clientIp(c));
      } catch {
        throw new HangUp();
      }
    }
    await next();
  };
}
