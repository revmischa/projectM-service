import { expect, it } from 'vitest';
import type { RenderSpec } from '../../../src/render/spec.ts';
import { creditIncome, usageByKind } from '../../../src/service/costs.ts';

const spec = (quality: RenderSpec['quality'], fps: RenderSpec['fps'] = 30): RenderSpec => ({
  ...{ quality, fps, presetSeconds: 20 },
});
const video = { isDone: true, durationSeconds: 120, tookMs: 60_000, bytes: 100e6 };

it('adds up what each kind of video took, with the failed ones', () => {
  const rendered = [
    { ...video, spec: spec('4k'), tookMs: 240_000, bytes: 1000e6 },
    { ...video, spec: spec('720p') },
    { ...video, spec: spec('720p'), durationSeconds: 240, bytes: 260e6 },
    { ...video, spec: spec('720p'), isDone: false, bytes: 0 },
    { ...video, spec: spec('1080p'), isDone: false },
  ];
  const free = { kind: '720p30', credits: 0, videos: 2, failed: 1, minutes: 6, megabytes: 60 };
  const paid = { kind: '4k30', credits: 3, videos: 1, failed: 0, minutes: 2, megabytes: 500 };
  expect(usageByKind(rendered)).toEqual([
    { ...free, machineSeconds: 30, cost: null },
    { ...paid, machineSeconds: 120, cost: null },
  ]);
  const [first, second] = usageByKind(rendered, { perHour: 0.6, perGbMonth: 0.02 });
  // Free ones are kept for 3 days and the others for 30.
  expect(first?.cost).toBeCloseTo(0.005 + 0.06 * 0.02 * 0.1, 8);
  expect(second?.cost).toBeCloseTo(0.02 + 0.5 * 0.02, 8);
});

it('says what a credit brings in after the fee', () => {
  const pack = { credits: 5, usdCents: 500 };
  expect(creditIncome(pack, { percent: 2.9, cents: 30 })).toBeCloseTo(0.911, 8);
});
