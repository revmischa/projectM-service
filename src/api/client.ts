import { createHmac } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { ServiceError } from '../service/errors.ts';

const MINUTE_MS = 60_000;

/** Some proxies add the port: 192.0.2.1:5000 or [2001:db8::1]:5000. */
const withoutPort = (address: string) =>
  address.replace(/^\[(.*)\](:\d+)?$/, '$1').replace(/^(\d+(?:\.\d+){3}):\d+$/, '$1');

/**
 * Who a limit applies to. For IPv6 that is the first half of the address, the
 * smallest part a provider gives out, since one home has all of the other half.
 */
export function network(address: string): string {
  const ip = withoutPort(address)
    .replace(/^::ffff:(?=\d+\.)/i, '')
    .replace(/%.*$/, '');
  if (!isIPv6(ip)) return ip;
  // Drops an IPv4 ending, which is never in the first half.
  const [head = '', tail] = ip.toLowerCase().split('::');
  const groups = (part: string) => part.split(':').filter(Boolean);
  const before = groups(head);
  const after = groups(tail ?? '');
  const width = ip.includes('.') ? 7 : 8;
  const zeros = Array.from(
    { length: Math.max(0, width - before.length - after.length) },
    () => '0',
  );
  const first = [...before, ...zeros, ...after].slice(0, 4);
  return `${first.map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/**
 * Finds the caller's address. Every proxy adds the address it was called from to the end of
 * X-Forwarded-For, so with two of ours the second to last entry is the caller. What comes before
 * that is up to the caller and can't be trusted.
 *
 * Returns a keyed hash, which is enough to count by. Addresses themselves are never stored.
 */
export function clientNetwork({ proxies, secret }: { proxies: number; secret: string }) {
  return (c: Context): string => {
    const entries = c.req.header('x-forwarded-for')?.split(',') ?? [];
    const forwarded = proxies > 0 ? entries.at(-proxies)?.trim() : undefined;
    const caller = network(forwarded || getConnInfo(c).remote.address || 'unknown');
    return createHmac('sha256', secret).update(`address:${caller}`).digest('base64url');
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
    const count = (counts.get(caller) ?? 0) + 1;
    counts.set(caller, count);
    if (count > perMinute) {
      throw new ServiceError('rate_limited', 'Too many requests. Wait a minute');
    }
  };
}
