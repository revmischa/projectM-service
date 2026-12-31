import type { Log } from '../../src/log.ts';
import {
  costOf,
  costOfDatabase,
  type Decision,
  dayOf,
  decide,
  endOfDay,
  LIMITS,
  ROLES,
  type Role,
  type State,
  startOfDay,
  stateSchema,
  type Use,
} from './decide.ts';

/** What it needs of AWS and the service. Everything here has to give up after some seconds. */
export interface Outside {
  /** Null if there is no such function. */
  findFunction(role: Role): Promise<{ rateLimit: number | undefined } | null>;
  measure(role: Role, from: Date, to: Date): Promise<Use>;
  /** In DPUs, the unit that it is billed in. Undefined if AWS has no number. */
  measureDatabase(from: Date, to: Date): Promise<number | undefined>;
  setRateLimit(role: Role, rateLimit: number): Promise<void>;
  /** Null before the first time. */
  readState(): Promise<unknown>;
  writeState(state: State): Promise<void>;
  mail(subject: string, text: string): Promise<void>;
  /** Calls the back function, and stops if it doesn't answer with 200. */
  call(path: string, options: { body?: object; timeoutMs: number }): Promise<void>;
}

const PAUSE_MS = 5000;
const CLEAN_UP_MS = 25_000;
/** A bit less than an hour, since runs are never on time to the second. */
const CLEAN_UP_EVERY_MS = 58 * 60_000;
/** Until AWS surely has the use of the database by a clean-up. */
const MEASURED_MS = 15 * 60_000;
const CLEAN_UP_LATE_MS = 3 * 60 * 60_000;

const NAMES: Record<Role, string> = {
  public: 'The function for visitors',
  back: 'The function for videos and payments',
};
const dollars = (amount: number) => `$${amount.toFixed(2)}`;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Looks at what the two functions and the database have cost today, and turns off what has reached its limit. That comes before
 * everything that may fail, and needs neither of them. Whatever fails, it goes on with the rest and throws in
 * the end, so that the alarm hears of it.
 */
export async function watch(
  outside: Outside,
  {
    now,
    log,
    isExpected,
  }: {
    now: Date;
    log: Log;
    /** Whether both functions are there. One that isn't found has no limit, so then nothing would limit it. */
    isExpected: boolean;
  },
): Promise<void> {
  const failures: unknown[] = [];
  const attempt = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      failures.push(error);
      return undefined;
    }
  };
  const today = dayOf(now);
  const until = endOfDay(now);
  const looks = ROLES.map((role) =>
    attempt(async () => {
      const found = await outside.findFunction(role);
      if (!found) {
        if (isExpected) throw new Error(`There is no function for ${role}, or it has no endpoint`);
        return null;
      }
      const use = await outside.measure(role, startOfDay(now), until);
      // Nothing would ever reach a limit then.
      if (use.requests > 0 && use.activeMs === 0) throw new Error(`No use of ${role} is measured`);
      return { ...found, spent: costOf(use) };
    }),
  );
  const found = await Promise.all(looks);
  // If only this fails, the functions still have their limits.
  const measured = found.some(Boolean)
    ? await attempt(async () => ({ dpus: await outside.measureDatabase(startOfDay(now), until) }))
    : undefined;
  const database = costOfDatabase(measured?.dpus ?? 0);
  const saved = await attempt(async () => stateSchema.parse((await outside.readState()) ?? {}));
  const state = saved ?? stateSchema.parse({});
  if (measured && measured.dpus === undefined) {
    // A clean-up always uses it. Without one today, there may be nothing to measure yet.
    const { first = 0 } = state.cleanUp ?? {};
    if (first >= startOfDay(now).getTime() && now.getTime() - first >= MEASURED_MS) {
      failures.push(new Error('No use of the database is measured'));
    }
  }
  const before = JSON.stringify(state);
  let written = before;
  // Without knowing what was there, writing would lose it.
  const save = async () => {
    const text = JSON.stringify(state);
    if (!saved || text === written) return;
    await outside.writeState(state);
    written = text;
  };

  const steps: { role: Role; spent: number; decision: Decision; isOff: boolean }[] = [];
  for (const [i, role] of ROLES.entries()) {
    const look = found[i];
    if (!look) continue;
    const { rateLimit } = look;
    const spent = look.spent + database;
    const decision = decide(role, spent, { rateLimit, off: state.off[role], today });
    steps.push({ role, spent, decision, isOff: (decision.rateLimit ?? rateLimit) === 0 });
    if (decision.off) state.off[role] = decision.off;
    // Turning it on again may fail, and then the next run has to know why it is off.
    else if (decision.rateLimit === undefined) delete state.off[role];
  }
  const spentBy = Object.fromEntries(steps.map(({ role, spent }) => [role, spent]));
  log('looked', { today, ...spentBy, database });

  // First, or one that is off and not noted would stay off.
  if (steps.some(({ decision }) => decision.rateLimit === 0)) await attempt(save);
  for (const { role, spent, decision } of steps) {
    const { rateLimit } = decision;
    if (rateLimit === undefined) continue;
    const failed = failures.length;
    await attempt(() => outside.setRateLimit(role, rateLimit));
    const isDone = failures.length === failed;
    log('set the limit', { role, rateLimit, isDone });
    if (rateLimit === 0) {
      const { subject, text } = offMail(role, spent, { isDone, isNoted: saved !== undefined });
      await attempt(() => outside.mail(subject, text));
      state.told[role] = today;
    } else if (isDone) {
      delete state.off[role];
      await attempt(() => outside.mail(`${NAMES[role]} is on again`, 'A new day has begun.'));
    }
  }

  for (const { role, spent, decision } of steps) {
    if (!decision.isHalf || state.told[role] === today || !saved) continue;
    const text = `With the database, it has cost ${dollars(spent)} today, and is turned off at ${dollars(LIMITS[role])}.`;
    await attempt(async () => {
      await outside.mail(`${NAMES[role]} has used half of its limit for today`, text);
      state.told[role] = today;
    });
  }

  const visitors = steps.find(({ role }) => role === 'public');
  const back = steps.find(({ role }) => role === 'back');
  // Every call wakes the function, so it only gets one that it has to.
  const canCall = back !== undefined && !back.isOff && saved !== undefined;
  if (canCall && visitors?.decision.isHalf && state.paused !== today) {
    await attempt(async () => {
      const body = { until: until.toISOString() };
      await outside.call('/v1/back/pause', { body, timeoutMs: PAUSE_MS });
      state.paused = today;
    });
  }
  // Before the call below, which takes longest.
  await attempt(save);
  if (canCall && now.getTime() - (state.cleanUp?.tried ?? 0) >= CLEAN_UP_EVERY_MS) {
    await attempt(() => cleanUp(outside, state, { now, log }));
    await attempt(save);
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, failures.map(messageOf).join('\n'));
  }
}

function offMail(
  role: Role,
  spent: number,
  { isDone, isNoted }: { isDone: boolean; isNoted: boolean },
) {
  const cost = `With the database, it has cost ${dollars(spent)} today, and its limit is ${dollars(LIMITS[role])}.`;
  if (!isDone) {
    const text = `${cost} It is tried again in five minutes. Better do it by hand: set its rate limit to 0.`;
    return { subject: `${NAMES[role]} could not be turned off`, text };
  }
  const then = isNoted
    ? 'It comes back by itself after midnight in UTC.'
    : 'This could not be noted, so it may have to be turned on by hand, with a rate limit of 100.';
  return { subject: `${NAMES[role]} is turned off for today`, text: `${cost} ${then}` };
}

/** Once an hour, also if it failed, or a broken one would never sleep. An email only after three hours. */
async function cleanUp(outside: Outside, state: State, { now, log }: { now: Date; log: Log }) {
  const tried = now.getTime();
  const { done = tried, first = 0, told } = state.cleanUp ?? {};
  const today = dayOf(now);
  state.cleanUp = { tried, done, ...(first && { first }), ...(told && { told }) };
  try {
    await outside.call('/v1/back/clean-up', { timeoutMs: CLEAN_UP_MS });
    state.cleanUp.done = tried;
    if (first < startOfDay(now).getTime()) state.cleanUp.first = tried;
  } catch (error) {
    log('could not clean up', { level: 'error', error: messageOf(error) });
    if (tried - done < CLEAN_UP_LATE_MS || told === today) return;
    await outside.mail(
      'Old files and accounts are not being cleaned up',
      `The last time was ${new Date(done).toISOString()}. ${messageOf(error)}`,
    );
    state.cleanUp.told = today;
  }
}
