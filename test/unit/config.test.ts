import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';

describe('loadConfig', () => {
  it('wants a rootless Docker to render for a public address', () => {
    const env = { PUBLIC_URL: 'https://example.com', LINK_SECRET: 'x'.repeat(32) };
    expect(loadConfig(env).renderer.rootlessOnly).toBe(true);
    expect(loadConfig({ ...env, ALLOW_ROOT_DOCKER: 'true' }).renderer.rootlessOnly).toBe(false);
    expect(loadConfig({}).renderer.rootlessOnly).toBe(false);
    expect(loadConfig({ HOST: '0.0.0.0' }).renderer.rootlessOnly).toBe(true);
    expect(loadConfig({ HOST: '::1' }).renderer.rootlessOnly).toBe(false);
  });

  it('works without any settings', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({ publicUrl: 'http://localhost:8080', startingCredits: 0 });
    expect(config.renderer).toEqual({
      image: 'projectm-renderer',
      gpu: false,
      rootlessOnly: false,
    });
    expect(config.linkSecret).toHaveLength(64);
  });

  it('reads flags as words, so that "false" is off', () => {
    const { renderer, proxies } = loadConfig({
      ...{ RENDERER_GPU: 'true', PROXIES: '2', RENDERER_CPUS: '4' },
    });
    expect(renderer).toMatchObject({ gpu: true, cpus: 4 });
    expect(proxies).toBe(2);
    expect(loadConfig({ RENDERER_GPU: 'false' }).renderer.gpu).toBe(false);
  });

  it('takes an empty setting as one that is not set', () => {
    const names = ['PORT', 'PROXIES', 'PUBLIC_URL', 'RENDERER_CPUS', 'LINK_SECRET', 'PAYMENTS'];
    const limits = ['MAX_RENDERS_PER_DAY', 'MAX_RENDERS_PER_MONTH', 'MAX_DOWNLOAD_GB_PER_DAY'];
    const config = loadConfig(Object.fromEntries([...names, ...limits].map((name) => [name, ''])));
    expect({ ...config, linkSecret: '' }).toEqual({ ...loadConfig({}), linkSecret: '' });
    expect(config.renderLimits).toEqual({ perDay: undefined, perMonth: undefined });
    expect(loadConfig({ MAX_RENDERS_PER_DAY: '0' }).renderLimits.perDay).toBe(0);
  });

  it('needs both Stripe keys to use Stripe', () => {
    const keys = { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' };
    expect(() => loadConfig({ PAYMENTS: 'stripe' })).toThrow('STRIPE_SECRET_KEY');
    expect(loadConfig({ PAYMENTS: 'stripe', ...keys }).stripe?.secretKey).toBe('sk_test_x');
  });

  it('gives no free credits where they are sold', () => {
    const stripe = {
      ...{ PAYMENTS: 'stripe', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' },
    };
    expect(() => loadConfig({ ...stripe, STARTING_CREDITS: '5' })).toThrow('STARTING_CREDITS');
    expect(loadConfig({ ...stripe, STARTING_CREDITS: '0' }).payments).toBe('stripe');
    expect(loadConfig({ PAYMENTS: 'fake', STARTING_CREDITS: '5' }).startingCredits).toBe(5);
  });

  it('needs both settings of Google, or neither', () => {
    const both = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' };
    expect(loadConfig({}).google).toBeUndefined();
    expect(loadConfig(both).google).toEqual({ clientId: 'id', clientSecret: 'secret' });
    expect(() => loadConfig({ GOOGLE_CLIENT_ID: 'id' })).toThrow('GOOGLE_CLIENT_SECRET');
  });

  it('needs a lasting secret for links once it is public', () => {
    const PUBLIC_URL = 'https://example.com';
    expect(() => loadConfig({ PUBLIC_URL })).toThrow('LINK_SECRET');
    const config = loadConfig({ PUBLIC_URL, LINK_SECRET: 'x'.repeat(32) });
    expect(config.publicUrl).toBe(PUBLIC_URL);
  });

  it('only pretends to sell credits on this machine', () => {
    const LINK_SECRET = 'x'.repeat(32);
    const fake = (PUBLIC_URL: string) => loadConfig({ PAYMENTS: 'fake', PUBLIC_URL, LINK_SECRET });
    expect(() => fake('https://example.com')).toThrow('PAYMENTS=fake');
    expect(fake('http://localhost:9000').payments).toBe('fake');
  });

  it('refuses a short secret', () => {
    expect(() => loadConfig({ LINK_SECRET: 'short' })).toThrow();
  });
});
