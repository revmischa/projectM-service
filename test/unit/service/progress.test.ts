import { expect, it } from 'vitest';
import { type Finished, secondsLeft, type Unfinished } from '../../../src/service/progress.ts';
import { FREE_SPEC, PAID_SPEC } from './harness.ts';

const now = 1_000_000;
const waiting = (id: string, more: Partial<Unfinished> = {}): Unfinished => ({
  ...{ id, spec: FREE_SPEC, goesFirst: false, createdAt: 0, durationSeconds: 100, rendering: null },
  ...more,
});
const rendering = (id: string, seconds: number, tookSeconds: number, more = {}): Unfinished =>
  waiting(id, {
    rendering: { startedAt: now - tookSeconds * 1000, seconds, saidAt: seconds ? now : null },
    ...more,
  });
/** One second for a second of video. */
const finished: Finished[] = [{ spec: FREE_SPEC, durationSeconds: 60, tookMs: 60_000 }];
const left = (id: string, unfinished: Unfinished[], at = now, known = finished) =>
  secondsLeft(id, { unfinished, finished: known, now: at });

it('goes by the latest videos of the same kind', () => {
  expect(left('a', [waiting('a')])).toBe(100);
  expect(left('a', [waiting('a')], now, [])).toBe(50);
  const large = waiting('a', { spec: PAID_SPEC });
  expect(left('a', [large])).toBe(200);
  // Nobody knows yet how long the song is.
  expect(left('a', [waiting('a', { durationSeconds: null })])).toBe(240);
});

it('goes by its own speed once enough is made', () => {
  // Half of it took three times as long as usual.
  expect(left('a', [rendering('a', 50, 150)])).toBe(165);
  // It has only just started, so that says little.
  expect(left('a', [rendering('a', 2, 30)])).toBe(103);
  expect(left('a', [rendering('a', 0, 30)])).toBe(70);
});

it('counts down between two reports, and never gets to zero', () => {
  const almost = [rendering('a', 90, 90)];
  expect(left('a', almost)).toBe(15);
  expect(left('a', almost, now + 8000)).toBe(7);
  expect(left('a', almost, now + 60_000)).toBe(5);
  expect(left('a', [rendering('a', 0, 500)])).toBe(1);
});

it('adds what is ahead in line', () => {
  const line = [
    rendering('now', 50, 50),
    waiting('first', { createdAt: 1 }),
    waiting('second', { createdAt: 2 }),
    waiting('paid', { createdAt: 3, goesFirst: true }),
  ];
  expect(left('now', line)).toBe(55);
  expect(left('paid', line)).toBe(155);
  expect(left('first', line)).toBe(255);
  expect(left('second', line)).toBe(355);
  expect(left('other', line)).toBeNull();
});
