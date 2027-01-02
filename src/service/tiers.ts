import type { RenderSpec } from '../render/spec.ts';

export interface Tier {
  maxDurationSeconds: number;
  /** How long a finished video is kept. */
  keepVideoMs: number;
  /** Renders an account can have waiting or running at once. */
  maxActive: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export const FREE: Tier = { maxDurationSeconds: 6 * 60, keepVideoMs: 3 * DAY_MS, maxActive: 1 };
/** A link to watch a video works for 15 minutes, and a longer one would need a new link while it plays. */
export const PAID: Tier = { maxDurationSeconds: 15 * 60, keepVideoMs: 30 * DAY_MS, maxActive: 5 };

/** Videos in 4K while only a few of them are made a day, see `MAX_4K_PER_DAY`. They take long and are large. */
export const FEW_4K = { fps: 30, maxDurationSeconds: 5 * 60, keepVideoMs: 3 * DAY_MS } as const;

export const FREE_RENDERS_PER_DAY = 3;
/** Accounts cost nothing to make, so free renders are also counted by IP address. */
export const FREE_RENDERS_PER_DAY_PER_IP = 10;
/** Failed videos cost time on a machine and nothing else, so there is a limit of their own for them. */
export const FAILED_RENDERS_PER_DAY = 5;
export const FAILED_RENDERS_PER_DAY_PER_IP = 10;
/** Videos we had no room for. Nothing was rendered, but looking at the song takes time too. */
export const NO_ROOM_PER_DAY = 10;
export const ACCOUNTS_PER_DAY_PER_IP = 20;
/** Requests per address. Signing in takes two. */
export const SIGN_INS_PER_MINUTE = 30;
export const MAX_QUEUED = 200;
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
export const UPLOADS_PER_DAY = 30;
export const UPLOADS_PER_DAY_PER_IP = 60;
/** Where each use of a link costs something. Everybody together has a limit then, so a few can't use up all of it. */
export const BILLED_UPLOADS_PER_DAY = 10;
export const BILLED_UPLOADS_PER_DAY_PER_IP = 20;
/** How many links of an account may work at the same time. Each could be used more than once. */
export const UPLOAD_LINKS_AT_ONCE = 3;
export const KEEP_UPLOAD_MS = 3 * DAY_MS;
/** For uploads that no video was made from. Longer than the link to upload works. */
export const KEEP_UNUSED_UPLOAD_MS = 2 * 60 * 60 * 1000;

/** Suggested prices, not decided yet: see docs/PLAN.md. */
export function creditCost({ quality, fps }: Pick<RenderSpec, 'quality' | 'fps'>): number {
  if (quality === '4k') return 3;
  return quality === '1080p' || fps === 60 ? 1 : 0;
}

/** Those in 4K wait for their turn like free ones, since each takes as long as several others. */
export const goesFirst = ({
  credits,
  spec,
}: {
  credits: number;
  spec: Pick<RenderSpec, 'quality'>;
}) => credits > 0 && spec.quality !== '4k';

export function tierFor(credits: number): Tier {
  return credits > 0 ? PAID : FREE;
}
