import type { RenderSpec } from '../render/spec.ts';

/** What a worker says about the video it is making. */
export interface Progress {
  /** How much of the video there is. */
  seconds: number;
  /** A small JPEG of that part, in base64. The last one stays as the cover of the finished video. */
  frame?: string | undefined;
}

/** The most for a frame, in base64. They have about 30 KB, and a cover a few times that. */
export const MAX_FRAME_CHARS = 200_000;

/** A video that isn't done, as far as the queue knows. */
export interface Unfinished {
  id: string;
  spec: RenderSpec;
  isPaid: boolean;
  createdAt: number;
  /** Null until someone looked at the song. */
  durationSeconds: number | null;
  /** Null while it waits. */
  rendering: { startedAt: number | null; seconds: number; saidAt: number | null } | null;
}

/** One that is done: how long it is, and how long that took. */
export interface Finished {
  spec: RenderSpec;
  durationSeconds: number;
  tookMs: number;
}

/** For a song nobody has looked at yet. */
const USUAL_SECONDS = 4 * 60;
/** How long a second of video takes when none was made yet, at 30 frames per second. */
const USUAL_PACE = { '720p': 0.5, '1080p': 0.8, '4k': 2 };
/** Below this, how fast it is says more about starting up than about the rest. */
const ENOUGH_SECONDS = 10;
/** Of the time for the frames, for what comes after the last one: checking and storing the video. */
const REST = 0.05;

/** How long a second of video of this kind takes, going by the latest ones. */
function paceOf({ quality, fps }: RenderSpec, finished: Finished[]): number {
  const alike = finished.filter(({ spec }) => spec.quality === quality && spec.fps === fps);
  const seconds = alike.reduce((sum, one) => sum + one.durationSeconds, 0);
  if (seconds === 0) return USUAL_PACE[quality] * (fps / 30);
  return alike.reduce((sum, one) => sum + one.tookMs, 0) / 1000 / seconds;
}

/** What is left of one, without what is ahead of it. */
function ownSeconds(render: Unfinished, finished: Finished[], now: number): number {
  const { spec, rendering } = render;
  const total = render.durationSeconds ?? USUAL_SECONDS;
  const usual = paceOf(spec, finished);
  const { seconds = 0, startedAt = null, saidAt = null } = rendering ?? {};
  if (startedAt === null) return total * usual;
  if (saidAt === null || seconds === 0)
    return Math.max(0, total * usual - (now - startedAt) / 1000);
  // Its own pace counts more the further it is.
  const own = (saidAt - startedAt) / 1000 / seconds;
  const weight = seconds < ENOUGH_SECONDS ? 0 : Math.min(1, (seconds / total) * 3);
  const pace = weight * own + (1 - weight) * usual;
  const sinceThen = (now - saidAt) / 1000;
  return Math.max(0, (total - seconds) * pace - sinceThen) + total * pace * REST;
}

const isAhead = (one: Unfinished, of: Unfinished) =>
  one.rendering !== null ||
  (one.isPaid === of.isPaid ? one.createdAt < of.createdAt : one.isPaid && !of.isPaid);

/** How long until this one is done, with one worker. Only a guess. */
export function secondsLeft(
  id: string,
  { unfinished, finished, now }: { unfinished: Unfinished[]; finished: Finished[]; now: number },
): number | null {
  const render = unfinished.find((one) => one.id === id);
  if (!render) return null;
  const before = render.rendering ? [] : unfinished.filter((one) => isAhead(one, render));
  const seconds = [...before, render].map((one) => ownSeconds(one, finished, now));
  return Math.max(1, Math.round(seconds.reduce((sum, one) => sum + one, 0)));
}
