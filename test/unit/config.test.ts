import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';

const LIMITS = {
  ...{ MAX_RENDERS_PER_DAY: '50', MAX_RENDERS_PER_MONTH: '500' },
  ...{ MAX_DOWNLOAD_GB_PER_DAY: '50', MAX_STORED_GB: '40' },
};

describe('loadConfig', () => {
  it('wants a rootless Docker to render for a public address', () => {
    const env = { PUBLIC_URL: 'https://example.com', LINK_SECRET: 'x'.repeat(32), ...LIMITS };
    expect(loadConfig(env).renderer.rootlessOnly).toBe(true);
    expect(loadConfig({ ...env, ALLOW_ROOT_DOCKER: 'true' }).renderer.rootlessOnly).toBe(false);
    expect(loadConfig({}).renderer.rootlessOnly).toBe(false);
    expect(loadConfig({ HOST: '0.0.0.0', ...LIMITS }).renderer.rootlessOnly).toBe(true);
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
    const unlimited = Number.POSITIVE_INFINITY;
    expect(config.renderLimits).toEqual({
      ...{ perDay: undefined, perDayIn4k: undefined, perMonth: undefined },
      ...{ storedBytes: unlimited, storedBytesPerAccount: unlimited },
    });
    expect(loadConfig({ MAX_RENDERS_PER_DAY: '0' }).renderLimits.perDay).toBe(0);
  });

  it('needs both Stripe keys to use Stripe', () => {
    const keys = { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' };
    expect(() => loadConfig({ PAYMENTS: 'stripe' })).toThrow('STRIPE_SECRET_KEY');
    expect(loadConfig({ PAYMENTS: 'stripe', ...keys }).stripe?.secretKey).toBe('sk_test_x');
  });

  it('takes the address of a Postgres server, and nothing else', () => {
    const url = 'postgres://someone:secret@db.example/service?sslmode=verify-full';
    expect(loadConfig({ DATABASE_URL: url }).database.url).toBe(url);
    expect(loadConfig({ DATABASE_URL: '' }).database.url).toBeUndefined();
    expect(() => loadConfig({ DATABASE_URL: 'https://db.example' })).toThrow('DATABASE_URL');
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
    expect(() => loadConfig({ PUBLIC_URL, ...LIMITS })).toThrow('LINK_SECRET');
    const config = loadConfig({ PUBLIC_URL, LINK_SECRET: 'x'.repeat(32), ...LIMITS });
    expect(config.publicUrl).toBe(PUBLIC_URL);
  });

  it.each([
    ['a public address', { PUBLIC_URL: 'https://example.com', LINK_SECRET: 'x'.repeat(32) }],
    ['every address of the machine', { HOST: '0.0.0.0' }],
    ['one address of the machine', { HOST: '192.0.2.1' }],
  ])('needs every limit on what it can cost to serve %s', (_name, env) => {
    expect(() => loadConfig(env)).toThrow(`needs ${Object.keys(LIMITS).join(', ')}`);
    const { MAX_RENDERS_PER_MONTH: _, ...others } = LIMITS;
    expect(() => loadConfig({ ...env, ...others })).toThrow(/needs MAX_RENDERS_PER_MONTH\./);
    const empty = { ...LIMITS, MAX_STORED_GB: '' };
    expect(() => loadConfig({ ...env, ...empty })).toThrow(/needs MAX_STORED_GB\./);
    expect(loadConfig({ ...env, ...LIMITS, MAX_RENDERS_PER_DAY: '0' }).renderLimits.perDay).toBe(0);
  });

  it('gives an account a tenth of the room for videos, unless told otherwise', () => {
    expect(loadConfig({}).renderLimits.storedBytes).toBe(Number.POSITIVE_INFINITY);
    expect(loadConfig(LIMITS).renderLimits).toMatchObject({
      ...{ storedBytes: 40e9, storedBytesPerAccount: 4e9 },
    });
    const { renderLimits } = loadConfig({ ...LIMITS, MAX_STORED_GB_PER_ACCOUNT: '7.5' });
    expect(renderLimits.storedBytesPerAccount).toBe(7.5e9);
  });

  it('only pretends to sell credits on this machine', () => {
    const LINK_SECRET = 'x'.repeat(32);
    const fake = (PUBLIC_URL: string) => loadConfig({ PAYMENTS: 'fake', PUBLIC_URL, LINK_SECRET });
    expect(() => fake('https://example.com')).toThrow('PAYMENTS=fake');
    expect(fake('http://localhost:9000').payments).toBe('fake');
  });

  it('refuses a short secret', () => {
    expect(() => loadConfig({ LINK_SECRET: 'short' })).toThrow();
    const same = { WORKER_TOKEN: 'x'.repeat(32), OPERATOR_TOKEN: 'x'.repeat(32) };
    expect(() => loadConfig(same)).toThrow('different');
  });

  it('offers everything unless there is a best quality', () => {
    expect(loadConfig({}).maxQuality).toBe('4k');
    expect(loadConfig({ MAX_QUALITY: '1080p' }).maxQuality).toBe('1080p');
    expect(() => loadConfig({ MAX_QUALITY: '1440p' })).toThrow('MAX_QUALITY');
    expect(loadConfig({ MAX_4K_PER_DAY: '5' }).renderLimits.perDayIn4k).toBe(5);
    // To offer none, there is MAX_QUALITY.
    expect(() => loadConfig({ MAX_4K_PER_DAY: '0' })).toThrow('MAX_4K_PER_DAY');
  });

  it('listens where Lambda says', () => {
    const at = (AWS_LAMBDA_HTTP_ENDPOINT: string) => {
      const { host, port } = loadConfig({ ...LIMITS, PORT: '1', AWS_LAMBDA_HTTP_ENDPOINT });
      return [host, port];
    };
    expect(at('127.0.0.1:9001')).toEqual(['127.0.0.1', 9001]);
    expect(at('[::1]:9001')).toEqual(['::1', 9001]);
    expect(at('')).toEqual(['127.0.0.1', 1]);
    expect(() => at('9001')).toThrow('AWS_LAMBDA_HTTP_ENDPOINT');
  });

  it('needs what all copies share for a role, and a token for schedules in the back', () => {
    const env = {
      ...{ DATABASE_URL: 'postgres://db.example/service', LINK_SECRET: 'x'.repeat(32) },
      ...{ S3_BUCKET: 'videos', DOWNLOADS_URL: 'https://videos.example' },
      ...{ DOWNLOADS_KEY_ID: 'K1', DOWNLOADS_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----' },
    };
    const tokens = { WORKER_TOKEN: 'x'.repeat(32), OPERATOR_TOKEN: 'y'.repeat(32) };
    expect(loadConfig({ ...env, ROLE: 'public' }).role).toBe('public');
    expect(loadConfig({}).role).toBeUndefined();
    for (const name of ['DATABASE_URL', 'LINK_SECRET']) {
      expect(() => loadConfig({ ...env, ROLE: 'public', [name]: '' })).toThrow(`needs ${name}`);
    }
    expect(() => loadConfig({ ROLE: 'public' })).toThrow('LINK_SECRET, S3_BUCKET');
    expect(() => loadConfig({ ...env, ROLE: 'back' })).toThrow('WORKER_TOKEN, OPERATOR_TOKEN');
    expect(loadConfig({ ...env, ...tokens, ROLE: 'back' }).role).toBe('back');
    expect(() => loadConfig({ ...env, ...tokens, ROLE: 'public' })).toThrow('Only ROLE=back');
    expect(() => loadConfig({ ...env, ROLE: 'front' })).toThrow('ROLE');
  });

  it('needs everything for files in S3 or for the queue, and a worker elsewhere', () => {
    const WORKER_TOKEN = 'x'.repeat(32);
    const bucket = {
      ...{ S3_BUCKET: 'videos', DOWNLOADS_URL: 'https://videos.example' },
      ...{ DOWNLOADS_KEY_ID: 'K1', DOWNLOADS_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----' },
    };
    const queue = {
      QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/work',
      QUEUE_LISTENER_ROLE: 'arn:aws:iam::123456789012:role/worker',
    };
    const config = loadConfig({ ...bucket, ...queue, WORKER_TOKEN });
    expect(config.bucket).toMatchObject({ name: 'videos', downloads: { keyPairId: 'K1' } });
    expect(config.queue).toMatchObject({ url: queue.QUEUE_URL });
    expect(loadConfig({ WORKER_TOKEN })).toMatchObject({ bucket: undefined, queue: undefined });
    expect(() => loadConfig({ ...bucket, DOWNLOADS_KEY_ID: '', WORKER_TOKEN })).toThrow('need all');
    expect(() => loadConfig({ ...queue, QUEUE_URL: '', WORKER_TOKEN })).toThrow('QUEUE_URL');
    expect(() => loadConfig(bucket)).toThrow('set WORKER_TOKEN');
    const plain = { ...bucket, DOWNLOADS_URL: 'http://videos.example', WORKER_TOKEN };
    expect(() => loadConfig(plain)).toThrow('DOWNLOADS_URL');
    const open = { HOST: '0.0.0.0', ...LIMITS, WORKER_TOKEN };
    expect(loadConfig({ ...open, ...queue }).queue).toBeDefined();
    expect(loadConfig({ ...open, ...bucket }).bucket).toBeDefined();
    expect(() => loadConfig(queue)).toThrow('set WORKER_TOKEN');
  });
});
