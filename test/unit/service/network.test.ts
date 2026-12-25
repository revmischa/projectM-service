import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isAtLimit, joinNetworks, limitsFor, networksOf } from '../../../src/service/network.ts';
import { DAY, FREE_SPEC, harness } from './harness.ts';

describe('networksOf', () => {
  it.each([
    ['192.0.2.1', ['192.0.2.1']],
    ['192.0.2.1:5000', ['192.0.2.1']],
    ['::ffff:192.0.2.1', ['192.0.2.1']],
    ['::FFFF:192.0.2.1', ['192.0.2.1']],
    ['::ffff:c000:201', ['192.0.2.1']],
    ['[::ffff:192.0.2.1]:5000', ['192.0.2.1']],
    ['0:0:0:0:0:ffff:c000:0201', ['192.0.2.1']],
    ['2001:db8:1:2:3:4:5:6', ['2001:db8:1:0::/56', '2001:db8:1::/48']],
    ['2001:db8:1:ff::1', ['2001:db8:1:0::/56', '2001:db8:1::/48']],
    ['2001:db8:1:100::1', ['2001:db8:1:100::/56', '2001:db8:1::/48']],
    ['2001:db8:1:abcd::1', ['2001:db8:1:ab00::/56', '2001:db8:1::/48']],
    ['[2001:db8:1:abcd::9]:5000', ['2001:db8:1:ab00::/56', '2001:db8:1::/48']],
    ['[2001:db8:1:abcd::9]', ['2001:db8:1:ab00::/56', '2001:db8:1::/48']],
    ['2001:DB8:1:ABCD::9', ['2001:db8:1:ab00::/56', '2001:db8:1::/48']],
    ['2001:0db8:0001:abcd:ffff::', ['2001:db8:1:ab00::/56', '2001:db8:1::/48']],
    ['2001:db8::1', ['2001:db8:0:0::/56', '2001:db8:0::/48']],
    ['2001:db8:1:abcd:1:2:192.0.2.1', ['2001:db8:1:ab00::/56', '2001:db8:1::/48']],
    ['fe80::1%eth0', ['fe80:0:0:0::/56', 'fe80:0:0::/48']],
    ['::1', ['0:0:0:0::/56', '0:0:0::/48']],
    ['64:ff9b::192.0.2.1', ['64:ff9b:0:0::/56', '64:ff9b:0::/48']],
    ['unknown', ['unknown']],
  ])('puts %s in %j', (address, expected) => {
    expect(networksOf(address)).toEqual(expected);
  });
});

describe('limitsFor', () => {
  it('has one limit for an IPv4 address and two for IPv6', () => {
    expect(limitsFor('192.0.2.1', 10)).toEqual([{ network: '192.0.2.1', limit: 10 }]);
    expect(limitsFor(joinNetworks(['small', 'large']), 10)).toEqual([
      { network: 'large/small', limit: 10 },
      { network: 'large/', limit: 30 },
    ]);
  });

  it('is reached by a caller, or by everyone around it', () => {
    const count = (own: number, all: number) => (network: string) =>
      network === 'large/small' ? own : all;
    expect(isAtLimit('large/small', 10, count(9, 29))).toBe(false);
    expect(isAtLimit('large/small', 10, count(10, 10))).toBe(true);
    expect(isAtLimit('large/small', 10, count(0, 30))).toBe(true);
  });
});

describe('limits per address', () => {
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    h = await harness({ startingCredits: 5 });
  });
  afterEach(async () => h.close());

  /** Home number `n`, among others that belong to the same /48. */
  const home = (n: number, site = 1) =>
    joinNetworks(networksOf(`2001:db8:${site}:${(n * 256).toString(16)}::1`));
  const limited = expect.objectContaining({ code: 'rate_limited' });
  it('count new accounts and their credits by home, and by the network around it', async () => {
    const credits = async (ip: string) => (await h.service.createAccount(ip)).account.credits;
    expect([await credits(home(1)), await credits(home(1))]).toEqual([5, 0]);
    expect(await h.service.startingCredits(home(2))).toBe(5);
    expect(await credits(home(2))).toBe(5);
    // Three homes are around it by now, or one that made three accounts.
    expect(await credits(home(3))).toBe(0);
    expect(await h.service.startingCredits(home(4))).toBe(0);
    expect(await credits(home(4, 2))).toBe(5);

    const make = async (count: number, ip: (n: number) => string) =>
      h.store.transaction(async () => {
        for (let n = 0; n < count; n++) await h.service.createAccount(ip(n));
      });
    await make(18, () => home(1));
    await expect(h.service.createAccount(home(1))).rejects.toThrow(limited);
    await make(38, (n) => home(10 + (n % 5)));
    await expect(h.service.createAccount(home(20))).rejects.toThrow(limited);
    await h.service.createAccount(home(20, 2));
    h.clock.now += DAY + 1;
    expect(await credits(home(20))).toBe(5);
  });

  it('count uploads', async () => {
    const { account, clock, service, store } = h;
    await store.transaction(async () => {
      for (let n = 0; n < 180; n++) {
        const upload = { id: `u${n}`, accountId: account.id, ip: home(n % 6) };
        await store.createUpload({ ...upload, createdAt: clock.now });
      }
    });
    const other = (await service.createAccount('192.0.2.7')).account;
    await expect(service.createUpload({ account: other, ip: home(7) }, 4)).rejects.toThrow(limited);
    await service.createUpload({ account: other, ip: home(7, 2) }, 4);
  });

  it.each(['free', 'failed'])('count %s videos', async (kind) => {
    const { account, clock, service, store } = h;
    const uploadId = await h.upload();
    const selection = { mode: 'random' as const, filter: {} };
    const request = { uploadId, spec: FREE_SPEC, selection };
    const videos = { ...request, accountId: account.id, credits: 0, idempotencyKey: null };
    await store.transaction(async () => {
      for (let n = 0; n < 30; n++) {
        const render = { ...videos, id: `r${n}`, ip: home(n % 3), requestHash: '' };
        await store.createRender({ ...render, createdAt: clock.now });
        const claimed = kind === 'failed' && (await store.claimRender('w', clock.now));
        if (claimed)
          await store.failRender(claimed, 'w', { code: 'timeout', message: '' }, clock.now);
      }
    });
    const other = (await service.createAccount('192.0.2.7')).account;
    const theirs = { ...request, uploadId: await h.upload(other) };
    const make = async (ip: string) => service.createRender({ account: other, ip }, theirs);
    await expect(make(home(8))).rejects.toThrow(limited);
    expect((await make(home(8, 2))).status).toBe('queued');
  });
});
