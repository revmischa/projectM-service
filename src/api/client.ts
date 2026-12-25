import { createHmac } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { ServiceError } from '../service/errors.ts';
import { joinNetworks, limitsFor, networksOf } from '../service/network.ts';

const MINUTE_MS = 60_000;

/**
 * Finds the caller's address. Every proxy adds the address it was called from to the end of
 * X-Forwarded-For, so with two of ours the second to last entry is the caller. What comes before
 * that is up to the caller and can't be trusted.
 *
 * Returns keyed hashes of its networks, which is enough for `limitsFor`. Addresses themselves are
 * never stored.
 */
export function clientNetwork({ proxies, secret }: { proxies: number; secret: string }) {
  return (c: Context): string => {
    const entries = c.req.header('x-forwarded-for')?.split(',') ?? [];
    const forwarded = proxies > 0 ? entries.at(-proxies)?.trim() : undefined;
    const address = forwarded || getConnInfo(c).remote.address || 'unknown';
    const hash = (network: string) =>
      createHmac('sha256', secret).update(`address:${network}`).digest('base64url');
    return joinNetworks(networksOf(address).map(hash));
  };
}

/** Counts requests per caller and minute, so that one of them can't keep the server busy. */
export function requestLimit(perMinute: number, now: () => number = Date.now) {
  let minute = 0;
  const counts = new Map<string, number>();
  return (caller: string): void => {
    const current = Math.floor(now() / MINUTE_MS);
    if (current !== minute) {
      minute = current;
      counts.clear();
    }
    for (const { network, limit } of limitsFor(caller, perMinute)) {
      const count = (counts.get(network) ?? 0) + 1;
      counts.set(network, count);
      if (count > limit) {
        throw new ServiceError('rate_limited', 'Too many requests. Wait a minute');
      }
    }
  };
}
