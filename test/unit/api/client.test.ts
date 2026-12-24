import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { clientNetwork, network, requestLimit } from '../../../src/api/client.ts';

describe('network', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['192.0.2.1:5000', '192.0.2.1'],
    ['[2001:db8:1:2::9]:5000', '2001:db8:1:2::/64'],
    ['[2001:db8:1:2::9]', '2001:db8:1:2::/64'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:DB8:1:2::9', '2001:db8:1:2::/64'],
    ['2001:0db8:0001:0002:ffff::', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
    ['unknown', 'unknown'],
  ])('puts %s in %s', (address, expected) => {
    expect(network(address)).toBe(expected);
  });
});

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
