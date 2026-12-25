import { randomUUID } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { type Log, withDetails, withoutDetails } from '../log.ts';
import { ServiceError } from '../service/errors.ts';
import { HangUp } from './requests.ts';

const COUNT_FOR_MS = 60_000;
/** Until the answer starts. How long a download takes says more about the other side. */
const SLOW_MS = 3000;

/**
 * Counts requests, since a line for each would cost more than it tells. Only slow ones get their
 * own. What is logged during a request has its `requestId`, and so has the answer.
 */
export class RequestLog {
  readonly #log: Log;
  readonly #now: () => number;
  #counts = new Map<string, number>();
  #since: number;

  constructor(log: Log, now: () => number = Date.now) {
    this.#log = log;
    this.#now = now;
    this.#since = now();
  }

  /** Goes around everything else. */
  middleware(): MiddlewareHandler {
    return (c, next) => {
      const requestId = randomUUID();
      return withDetails({ requestId }, async () => {
        const started = this.#now();
        await next();
        const isClosed = c.error instanceof HangUp;
        if (!isClosed) c.header('x-request-id', requestId);
        const route = routeOf(c);
        const ms = this.#now() - started;
        const { status } = c.res;
        // Sending a file takes as long as it takes.
        if (ms >= SLOW_MS && c.req.method !== 'PUT')
          this.#log('slow request', { route, status, ms });
        const code = c.error instanceof ServiceError ? ` ${c.error.code}` : '';
        this.#count(isClosed ? 'closed without an answer' : `${route} ${status}${code}`);
      });
    };
  }

  #count(name: string): void {
    this.#counts.set(name, (this.#counts.get(name) ?? 0) + 1);
    if (this.#now() - this.#since >= COUNT_FOR_MS) this.flush();
  }

  /** Logs what was counted since the last time. */
  flush(): void {
    const now = this.#now();
    const seconds = Math.round((now - this.#since) / 1000);
    const counts = Object.fromEntries([...this.#counts].sort(([a], [b]) => a.localeCompare(b)));
    this.#counts = new Map();
    this.#since = now;
    if (Object.keys(counts).length === 0) return;
    // One of these requests may be what called this.
    withoutDetails(() => this.#log('requests', { seconds, counts }));
  }
}

/** Never the path itself: that can have the name of a file, and there would be no end of them. */
export function routeOf(c: Context): string {
  const route = matchedRoutes(c).find(({ method }) => method !== 'ALL');
  return route ? `${route.method} ${route.path}` : 'other';
}
