import { describe, expect, it } from 'vitest';
import {
  maxVideoBytes,
  presetCount,
  type Quality,
  renderSpecSchema,
  usualVideoBytes,
  videoFormat,
} from '../../../src/render/spec.ts';

describe('renderSpecSchema', () => {
  const valid = { quality: '1080p', fps: 30, presetSeconds: 15 };

  it('accepts a normal spec', () => {
    expect(renderSpecSchema.parse(valid)).toEqual(valid);
  });

  it.each([
    ['an unknown quality', { quality: '8k' }],
    ['an odd frame rate', { fps: 29.97 }],
    ['presets that flash by', { presetSeconds: 0.1 }],
    ['a non-finite duration', { presetSeconds: Number.POSITIVE_INFINITY }],
  ])('rejects %s', (_, change) => {
    expect(renderSpecSchema.safeParse({ ...valid, ...change }).success).toBe(false);
  });
});

describe('videoFormat', () => {
  it('raises the bitrate cap with the frame rate', () => {
    expect(videoFormat({ quality: '4k', fps: 30 })).toEqual({
      width: 3840,
      height: 2160,
      fps: 30,
      maxKbps: 45_000,
    });
    expect(videoFormat({ quality: '4k', fps: 60 }).maxKbps).toBe(60_000);
  });
});

describe('maxVideoBytes', () => {
  it('leaves room for the sound and the container', () => {
    expect(maxVideoBytes({ quality: '4k', fps: 60 }, 1200) / 1e9).toBeCloseTo(9.2, 1);
    expect(maxVideoBytes({ quality: '720p', fps: 30 }, 0)).toBe(0);
  });
});

describe('usualVideoBytes', () => {
  it('is close to what songs of 4 minutes took', () => {
    const megabytes = (quality: Quality) => usualVideoBytes({ quality, fps: 30 }) / 1e6;
    expect(megabytes('720p') / 159).toBeCloseTo(1, 1);
    expect(megabytes('1080p') / 311).toBeCloseTo(1, 1);
    expect(megabytes('4k') / 900).toBeCloseTo(1, 1);
    expect(usualVideoBytes({ quality: '4k', fps: 30 }, 480) / 1e6).toBeCloseTo(1798, 0);
  });
});

describe('presetCount', () => {
  it.each([
    [240, 15, 16],
    [241, 15, 17],
    [2, 15, 1],
    [0, 15, 1],
  ])('%d seconds of audio at %d seconds each needs %d presets', (duration, each, count) => {
    expect(presetCount(duration, each)).toBe(count);
  });
});
