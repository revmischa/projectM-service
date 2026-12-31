import type { FailureCode } from './queue.ts';

/** What the log says when a render goes wrong. An alarm looks for these words, see `infra/api.ts`. */
export const TROUBLES = {
  crashed: 'the renderer crashed, trying again',
  workerGone: 'worker gone during a render',
  gaveUp: 'render gave up',
  /** Only once an hour for each account. From several, it isn't the songs. */
  slowSong: 'a song took too long to decode',
} as const;

/** What a song or preset can't be blamed for. */
export const OURS: ReadonlySet<FailureCode> = new Set(['internal', 'render_failed', 'timeout']);
