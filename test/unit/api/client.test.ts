import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { Counts, clientNetwork, requestLimit } from '../../../src/api/client.ts';

describe('clientNetwork', () => {
  const ask = async (proxies: number, forwarded?: string, secret = 's') => {
    const find = clientNetwork({ proxies, secret });
    const app = new Hono().get('/', (c) => c.text(find(c)));
    const headers = forwarded ? { 'x-forwarded-for': forwarded } : undefined;
    const incoming = { socket: { remoteAddress: '198.51.100.1' } };
    return (await app.request('/', headers ? { headers } : {}, { incoming })).text();
  };

  it('takes the entry our own outermost proxy added', async () => {
    const forwarded = 'forged, 192.0.2.1, 203.0.113.9';
    expect(await ask(2, forwarded)).toBe(await ask(1, '192.0.2.1'));
    expect(await ask(1, forwarded)).toBe(await ask(1, '203.0.113.9'));
    expect(await ask(1, forwarded)).not.toBe(await ask(2, forwarded));
  });

  it('uses the connection without proxies, or when the header is too short', async () => {
    const connection = await ask(1, '198.51.100.1');
    expect(await ask(0, '192.0.2.1')).toBe(connection);
    expect(await ask(1)).toBe(connection);
    expect(await ask(2, '192.0.2.1')).toBe(connection);
  });

  it('tells the /56 of a home and the /48 around it, only by their hashes', async () => {
    const [home, neighbor, other] = await Promise.all(
      ['2001:db8:1:100::1', '2001:db8:1:200::1', '2001:db8:2:100::1'].map((ip) => ask(1, ip)),
    );
    expect(await ask(1, '2001:db8:1:1ff:ffff::9')).toBe(home);
    expect(home).toMatch(/^[\w-]{43}\/[\w-]{43}$/);
    expect(neighbor?.split('/')[0]).toBe(home?.split('/')[0]);
    expect(neighbor).not.toBe(home);
    expect(other?.split('/')[0]).not.toBe(home?.split('/')[0]);
  });

  it('returns a hash that needs the secret', async () => {
    expect(await ask(0)).toMatch(/^[\w-]{43}$/);
    expect(await ask(0)).not.toBe(await ask(0, undefined, 'other'));
  });
});

it('limits requests per caller and minute', () => {
  let now = 0;
  const count = requestLimit(2, () => now);
  count('a');
  count('a');
  expect(() => count('a')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
  count('b');
  now += 60_000;
  count('a');
});

it('limits the requests of the network around a caller too', () => {
  const count = requestLimit(2, () => 0);
  // The third is over its own limit, which is no reason to stop the ones next to it.
  for (let i = 0; i < 2; i++) count('site/a');
  expect(() => count('site/a')).toThrow('Too many requests');
  for (const home of ['b', 'c']) for (let i = 0; i < 2; i++) count(`site/${home}`);
  expect(() => count('site/d')).toThrow('Too many requests');
  count('other/d');
});

it('forgets the callers that were quiet the longest when there are very many', () => {
  const counts = new Counts();
  counts.set('quiet', 1);
  counts.set('busy', 1);
  for (let i = 0; i < 100_000; i++) {
    counts.set(`other ${i}`, 1);
    if (i % 10_000 === 0) counts.set('busy', (counts.get('busy') ?? 0) + 1);
  }
  expect(counts.get('busy')).toBe(11);
  expect(counts.get('quiet')).toBeUndefined();
  const kept = Array.from({ length: 100_000 }, (_, i) => counts.get(`other ${i}`) ?? 0);
  expect(kept.reduce((sum, count) => sum + count)).toBeLessThan(50_000);
  expect(kept.at(-1)).toBe(1);
});
