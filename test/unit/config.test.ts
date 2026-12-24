import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';

describe('loadConfig', () => {
  it('works without any settings', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({ publicUrl: 'http://localhost:8080', startingCredits: 0 });
    expect(config.renderer).toEqual({ image: 'projectm-renderer', gpu: false });
    expect(config.linkSecret).toHaveLength(64);
  });

  it('reads flags as words, so that "false" is off', () => {
    const { renderer, trustProxy } = loadConfig({
      ...{ RENDERER_GPU: 'true', TRUST_PROXY: 'false', RENDERER_CPUS: '4' },
    });
    expect(renderer).toMatchObject({ gpu: true, cpus: 4 });
    expect(trustProxy).toBe(false);
  });

  it('refuses a short secret', () => {
    expect(() => loadConfig({ LINK_SECRET: 'short' })).toThrow();
  });
});
