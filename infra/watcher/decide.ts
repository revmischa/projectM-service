import { z } from 'zod';

/** The function for visitors, and the one for the worker, payments and what runs on a schedule. */
export const ROLES = ['public', 'back'] as const;
export type Role = (typeof ROLES)[number];

/**
 * What each may cost in a day, in dollars, before it is turned off until the next one. The database counts for
 * both, since AWS doesn't say who used it. So all three together stay below the sum, and visitors, who have the
 * lower limit, can't use up what videos need.
 */
export const LIMITS: Record<Role, number> = { public: 1, back: 2 };
/** Requests per second. AWS allows none lower, except for 0, which turns a function off. */
export const RATE_LIMIT = 100;

const PER_VCPU_SECOND = 0.0000276944;
const PER_GB_SECOND = 0.0000036667;
const PER_REQUEST = 0.0000003;
/** Of the database. */
const PER_DPU = 0.000008;
/** What S3 charges for a file, and SQS for the message that it is there. */
const PER_UPLOAD = 0.000005 + 0.0000004;

export interface Use {
  cpuMs: number;
  /** All environments together, also while they wait. */
  activeMs: number;
  /** The most that one environment has used. AWS bills what each does use, so this is never too low. */
  peakMb: number;
  requests: number;
}

export const costOf = ({ cpuMs, activeMs, peakMb, requests }: Use) =>
  (cpuMs / 1000) * PER_VCPU_SECOND +
  (activeMs / 1000) * (peakMb / 1024) * PER_GB_SECOND +
  requests * PER_REQUEST;

export const costOfDatabase = (dpus: number) => dpus * PER_DPU;
export const costOfUploads = (files: number) => files * PER_UPLOAD;

/** In UTC, as on the bill. */
export const dayOf = (now: Date) => now.toISOString().slice(0, 10);
export const startOfDay = (now: Date) => new Date(`${dayOf(now)}T00:00:00Z`);
export const endOfDay = (now: Date) => new Date(startOfDay(now).getTime() + 24 * 60 * 60 * 1000);

const day = z.string().regex(/^\d{4}-\d\d-\d\d$/);
const byRole = z.partialRecord(z.enum(ROLES), day).default({});

/** What has to be known at the next run. Each day is the one that it was last done on. */
export const stateSchema = z.object({
  /** Turned off here. One that somebody else turned off stays off. */
  off: byRole,
  /** An email said that half of the limit is used. */
  told: byRole,
  /** The service knows that it shouldn't start anything new for free. */
  paused: day.optional(),
  /** In milliseconds, except for `told`. */
  cleanUp: z
    .object({
      tried: z.number(),
      done: z.number(),
      /** The first of its day that worked. */
      first: z.number().optional(),
      told: day.optional(),
    })
    .optional(),
});
export type State = z.output<typeof stateSchema>;

export interface Decision {
  /** What the limit on requests has to become. Not set if it is right. */
  rateLimit?: number;
  /** The day on which it was turned off here, if it is off because of that. */
  off?: string;
  /** Whether half of the limit is used, or more. */
  isHalf: boolean;
}

/**
 * Whether a function has to be turned off or on. It goes by what was used today, and not by whether it was
 * turned off before, so it also turns off one that a deploy has turned on again.
 */
export function decide(
  role: Role,
  spent: number,
  {
    rateLimit,
    off,
    today,
  }: { rateLimit: number | undefined; off: string | undefined; today: string },
): Decision {
  const isHalf = spent >= LIMITS[role] / 2;
  if (spent >= LIMITS[role]) {
    return rateLimit === 0
      ? { isHalf, ...(off && { off: today }) }
      : { isHalf, rateLimit: 0, off: today };
  }
  if (!off) return { isHalf };
  if (off === today) return { isHalf, off };
  return rateLimit === 0 ? { isHalf, rateLimit: RATE_LIMIT } : { isHalf };
}
