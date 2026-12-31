import { beforeEach, describe, expect, it } from 'vitest';
import {
  costOf,
  LIMITS,
  RATE_LIMIT,
  type Role,
  type State,
  type Use,
  withDay,
} from '../../../infra/watcher/decide.ts';
import type { Mail } from '../../../infra/watcher/mails.ts';
import { type Outside, watch } from '../../../infra/watcher/watch.ts';

const NOTHING: Use = { cpuMs: 0, activeMs: 0, peakMb: 300, requests: 0 };
/** Costs this many dollars. */
const useOf = (dollars: number): Use => ({
  ...{ ...NOTHING, activeMs: 1, requests: 1 },
  cpuMs: (dollars / 0.0000276944) * 1000,
});

/** Plays AWS and the service. What is in `broken` fails. */
class World implements Outside {
  functions: Partial<Record<Role, number | undefined>> = { public: RATE_LIMIT, back: RATE_LIMIT };
  spent: Record<Role, number> = { public: 0, back: 0 };
  /** What the database has cost, in dollars. Undefined if AWS has no number. */
  database: number | undefined = 0;
  /** Songs that arrived in the bucket. */
  uploads = 0;
  state: State | null = null;
  mails: string[] = [];
  texts: string[] = [];
  calls: { path: string; body?: object }[] = [];
  /** Everything that changes something, in order. */
  steps: string[] = [];
  broken = new Set<string>();

  #check(name: string) {
    if (this.broken.has(name)) throw new Error(`${name} is broken`);
  }
  async findFunction(role: Role) {
    this.#check(`find ${role}`);
    return role in this.functions ? { rateLimit: this.functions[role] } : null;
  }
  async measure(role: Role) {
    this.#check(`measure ${role}`);
    return useOf(this.spent[role]);
  }
  async measureDatabase() {
    this.#check('measure database');
    return this.database === undefined ? undefined : this.database / 0.000008;
  }
  async countUploads() {
    this.#check('count uploads');
    return this.uploads;
  }
  async setRateLimit(role: Role, rateLimit: number) {
    this.#check(`set ${role}`);
    this.steps.push(`${role} ${rateLimit}`);
    this.functions[role] = rateLimit;
  }
  async readState() {
    this.#check('read');
    return structuredClone(this.state);
  }
  async writeState(state: State) {
    this.#check('write');
    this.steps.push('write');
    this.state = structuredClone(state);
  }
  async mail({ subject, text }: Mail) {
    this.#check('mail');
    this.steps.push('mail');
    this.mails.push(subject);
    this.texts.push(text);
  }
  async call(path: string, { body }: { body?: object }) {
    this.steps.push(path);
    this.calls.push({ path, ...(body && { body }) });
    this.#check(path);
  }
}

let world: World;
beforeEach(() => {
  world = new World();
});
const run = (time: string, isExpected = false) =>
  watch(world, {
    ...{ now: new Date(`2026-12-${time}Z`), log: () => undefined, isExpected },
    names: { public: 'visitors', back: 'videos' },
  });
const callsTo = (path: string) => world.calls.filter((call) => call.path === `/v1/back/${path}`);

describe('the cost', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  it('is what AWS says for one that is busy all day', () => {
    const use = { cpuMs: 2 * DAY_MS, activeMs: DAY_MS, peakMb: 2048, requests: 0 };
    expect(costOf(use)).toBeCloseTo(5.42, 2);
    expect(costOf({ ...NOTHING, requests: 100 * 86_400 })).toBeCloseTo(2.59, 2);
  });

  it('stays far below half of the limit for two that only wait all day', () => {
    expect(costOf({ ...NOTHING, activeMs: 2 * DAY_MS })).toBeLessThan(LIMITS.public / 2 / 2);
  });
});

describe('the limit', () => {
  it('turns off what has reached it, and nothing else', async () => {
    world.spent = { public: 1, back: 1.9 };
    await run('25T10:00:00');
    expect(world.functions).toEqual({ public: 0, back: RATE_LIMIT });
    expect(world.mails).toContain('closed to visitors until midnight UTC');
    expect(world.texts[0]).toContain('still made');
    world.spent.back = 2;
    await run('25T10:05:00');
    expect(world.functions).toEqual({ public: 0, back: 0 });
    expect(world.mails.at(-1)).toBe('no new videos until midnight UTC');
  });

  it('counts the database for both, so that all three together stay below the sum', async () => {
    // Used by visitors, so it stops growing once they are turned off. Videos go on.
    world.spent = { public: 0.4, back: 0.3 };
    world.database = 0.6;
    await run('25T10:00:00');
    expect(world.functions).toEqual({ public: 0, back: RATE_LIMIT });
    // Used by the back.
    world.database = 1.7;
    await run('25T10:05:00');
    expect(world.functions).toEqual({ public: 0, back: 0 });
  });

  it('counts songs that arrive for visitors, also if a link is used again and again', async () => {
    world.uploads = 180_000;
    await run('25T10:00:00');
    expect(world.functions).toEqual({ public: RATE_LIMIT, back: RATE_LIMIT });
    world.uploads = 190_000;
    await run('25T10:05:00');
    expect(world.functions).toEqual({ public: 0, back: RATE_LIMIT });
  });

  it('ends with the day, in UTC', async () => {
    world.spent.public = 1;
    await run('25T10:00:00');
    await run('25T23:59:59');
    expect(world.functions.public).toBe(0);
    world.spent.public = 0;
    await run('26T00:00:01');
    expect(world.functions.public).toBe(RATE_LIMIT);
    expect(world.state?.off).toEqual({});
    expect(world.mails.at(-1)).toBe('open to visitors again');
    expect(world.texts.at(-1)).toContain('nothing to do');
  });

  /** Reaches the limit on this day, and is quiet again on the next one. */
  const closeOn = async (day: number) => {
    const at = (n: number, time: string) => `${String(n).padStart(2, '0')}T${time}`;
    world.spent.public = 1;
    await run(at(day, '10:00:00'));
    expect(world.functions.public).toBe(0);
    world.spent.public = 0;
    await run(at(day + 1, '00:04:00'));
    await run(at(day + 1, '00:09:00'));
  };

  it.each([
    ['in a row', 11],
    ['with a gap', 18],
  ])('keeps visitors off after two days %s, until someone turns them on', async (_, second) => {
    await closeOn(10);
    expect(world.functions.public).toBe(RATE_LIMIT);
    await closeOn(second);
    expect(world.functions.public).toBe(0);
    expect(world.mails.filter((it) => /stays closed/.test(it))).toHaveLength(1);
    expect(world.texts.at(-1)).toMatch(
      /does not come back by itself.*function visitors.* to 100\./s,
    );
    await run('28T10:00:00');
    expect(world.functions.public).toBe(0);

    // By hand. It stays on, and the count starts again.
    world.functions.public = RATE_LIMIT;
    for (const time of ['28T10:05:00', '28T10:10:00', '29T00:05:00']) await run(time);
    expect(world.functions.public).toBe(RATE_LIMIT);
    await closeOn(29);
    expect(world.functions.public).toBe(RATE_LIMIT);
  });

  it('starts the count again also if someone turns them on before the next run of a new day', async () => {
    await closeOn(10);
    world.spent.public = 1;
    await run('12T10:00:00');
    world.functions.public = RATE_LIMIT;
    world.spent.public = 0;
    await run('13T00:04:00');
    expect(world.state).toMatchObject({ off: {}, offDays: [] });
    expect(world.functions.public).toBe(RATE_LIMIT);
  });

  it('forgets a day after 30 of them', () => {
    expect(withDay(['2026-11-26'], '2026-12-25')).toEqual(['2026-11-26', '2026-12-25']);
    expect(withDay(['2026-11-25'], '2026-12-25')).toEqual(['2026-12-25']);
    expect(withDay(['2026-12-25'], '2026-12-25')).toEqual(['2026-12-25']);
  });

  it('lets the back come back each day, so that videos and payments go on', async () => {
    for (const day of [10, 11, 12]) {
      world.spent.back = 2;
      await run(`${day}T10:00:00`);
      expect(world.functions.back).toBe(0);
      world.spent.back = 0;
      await run(`${day + 1}T00:04:00`);
      expect(world.functions.back).toBe(RATE_LIMIT);
    }
  });

  it.each(['read', 'write'])(
    'stays off if the second day can not be noted, at %s',
    async (what) => {
      await closeOn(10);
      world.broken.add(what);
      world.spent.public = 1;
      await expect(run('12T10:00:00')).rejects.toThrow(`${what} is broken`);
      expect(world.functions.public).toBe(0);
      world.broken.clear();
      world.spent.public = 0;
      for (const time of ['13T00:04:00', '13T00:09:00', '14T00:04:00']) await run(time);
      expect(world.functions.public).toBe(0);
    },
  );

  it('counts again after a deploy has turned the function on', async () => {
    world.spent.public = 1;
    await run('25T10:00:00');
    world.functions.public = RATE_LIMIT;
    await run('25T10:05:00');
    expect(world.functions.public).toBe(0);
    world.spent.public = 0;
    await run('26T00:05:00');
    expect(world.functions.public).toBe(RATE_LIMIT);
  });

  it('holds for the whole day, also if AWS counts less later on', async () => {
    world.spent.public = 1;
    await run('25T10:00:00');
    world.spent.public = 0.9;
    await run('25T10:05:00');
    expect(world.functions.public).toBe(0);
  });

  it('leaves off what somebody has turned off by hand', async () => {
    world.functions.public = 0;
    await run('25T10:00:00');
    world.spent.public = 2;
    await run('25T10:05:00');
    world.spent.public = 0;
    await run('26T10:00:00');
    expect(world.functions.public).toBe(0);
  });

  it('also counts for a function that had none', async () => {
    world.functions.public = undefined;
    world.spent.public = 1;
    await run('25T10:00:00');
    expect(world.functions.public).toBe(0);
  });

  it('is only on its way with half of it, and that is said once a day', async () => {
    world.spent.back = LIMITS.back / 2;
    for (const time of ['25T10:00:00', '25T10:05:00', '26T10:00:00']) await run(time);
    expect(world.functions.back).toBe(RATE_LIMIT);
    expect(world.mails).toEqual(Array(2).fill("half of today's cost limit is used (videos)"));
  });
});

describe('without the functions', () => {
  it('does nothing', async () => {
    world.functions = {};
    world.spent = { public: 9, back: 9 };
    await run('25T10:00:00');
    expect(world.steps).toEqual([]);
  });

  it('still limits the one there is', async () => {
    world.functions = { public: RATE_LIMIT };
    world.spent.public = 1;
    await run('25T10:00:00');
    expect(world.functions).toEqual({ public: 0 });
    expect(world.calls).toEqual([]);
  });
});

describe('once the functions have to be there', () => {
  it('a missing one sets off the alarm, and the other one is still limited', async () => {
    world.functions = { public: RATE_LIMIT };
    world.spent.public = 1;
    await expect(run('25T10:00:00', true)).rejects.toThrow('There is no function for back');
    expect(world.functions).toEqual({ public: 0 });
    world.functions = {};
    await expect(run('25T10:05:00', true)).rejects.toThrow('There is no function for public');
  });

  it('nothing is wrong with both', async () => {
    await run('25T10:00:00', true);
  });
});

describe('when something fails', () => {
  it.each([
    'read',
    'write',
    'mail',
    'find back',
    'measure back',
    'measure database',
    'count uploads',
    '/v1/back/pause',
  ])('at %s, visitors are turned off all the same, and the alarm hears of it', async (what) => {
    world.broken.add(what);
    world.spent.public = 1;
    await expect(run('25T10:00:00')).rejects.toThrow(`${what} is broken`);
    expect(world.functions.public).toBe(0);
  });

  it('turns off the other one if one refuses, and tries again', async () => {
    world.broken.add('set public');
    world.spent = { public: 1, back: 2 };
    await expect(run('25T10:00:00')).rejects.toThrow('set public is broken');
    expect(world.functions).toEqual({ public: RATE_LIMIT, back: 0 });
    expect(world.mails[0]).toMatch(/^PLEASE ACT/);
    // What to do comes first.
    expect(world.texts[0]).toMatch(/^To do now: .*function visitors.* to 0\./);
    expect(world.texts[1]).toContain('No videos are being made');
    // That is noted, so it comes back by itself.
    expect(world.texts[0]).not.toContain('after midnight');
    world.broken.clear();
    await run('25T10:05:00');
    expect(world.functions.public).toBe(0);
  });

  it('says that it has to be turned on by hand if nobody will know why it is off', async () => {
    world.broken = new Set(['set public', 'read']);
    world.spent.public = 1;
    await expect(run('25T10:00:00')).rejects.toThrow('set public is broken');
    expect(world.mails).toEqual([expect.stringMatching(/^PLEASE ACT/)]);
    expect(world.texts[0]).toMatch(
      /^To do now: .* to 0\..*\n\nTo do after midnight UTC.* to 100\./,
    );
  });

  it("doesn't promise that it comes back if that could not be noted", async () => {
    world.broken.add('write');
    world.spent.public = 1;
    await expect(run('25T10:00:00')).rejects.toThrow('write is broken');
    expect(world.functions.public).toBe(0);
    expect(world.mails[0]).toMatch(/^PLEASE ACT TOMORROW/);
  });

  it('never writes over what it could not read', async () => {
    world.spent.public = 1;
    await run('25T10:00:00');
    const before = world.state;
    world.broken.add('read');
    await expect(run('25T10:05:00')).rejects.toThrow('read is broken');
    world.functions.back = RATE_LIMIT;
    world.spent = { public: 0, back: 2 };
    await expect(run('26T10:00:00')).rejects.toThrow('read is broken');
    expect(world.state).toEqual(before);
    expect(world.mails.at(-1)).toMatch(/^PLEASE ACT TOMORROW/);
    expect(world.texts.at(-1)).toMatch(/^To do after midnight UTC.*function videos.* to 100\./);
    world.spent.back = 0;
    world.broken.clear();
    await run('26T10:05:00');
    expect(world.functions.public).toBe(RATE_LIMIT);
  });

  it('turns it on later if that fails after midnight', async () => {
    world.spent.public = 1;
    await run('25T10:00:00');
    world.spent.public = 0;
    world.broken.add('set public');
    await expect(run('26T00:05:00')).rejects.toThrow('set public is broken');
    world.broken.clear();
    await run('26T00:10:00');
    expect(world.functions.public).toBe(RATE_LIMIT);
  });

  it('says so if there is no number for the database some time after it was used', async () => {
    world.database = undefined;
    await run('25T00:05:00');
    expect(callsTo('clean-up')).toHaveLength(1);
    await run('25T00:15:00');
    await expect(run('25T00:20:00')).rejects.toThrow('No use of the database is measured');
    // It goes on, also right after the next clean-ups.
    for (const time of ['01:05', '01:10', '02:05', '02:10']) {
      await expect(run(`25T${time}:00`)).rejects.toThrow('No use of the database is measured');
    }
    expect(callsTo('clean-up')).toHaveLength(3);
    // The limits of the functions hold all the same.
    world.spent.public = 1;
    await expect(run('25T02:15:00')).rejects.toThrow('No use of the database is measured');
    expect(world.functions.public).toBe(0);
    world.database = 0.01;
    await run('25T02:20:00');
    // It hasn't been used yet on the next day.
    world.database = undefined;
    world.broken.add('/v1/back/clean-up');
    await run('26T00:00:01');
    await run('26T00:30:00');
  });

  it('says so if AWS counts requests, but not what they use', async () => {
    world.measure = async () => ({ ...NOTHING, requests: 5 });
    await expect(run('25T10:00:00')).rejects.toThrow('No use of public is measured');
  });
});

describe('the pause', () => {
  it('begins at half of the limit for visitors, and the service hears of it once a day', async () => {
    world.spent.public = 0.5;
    for (const time of ['25T10:00:00', '25T10:05:00']) await run(time);
    expect(callsTo('pause')).toEqual([
      { path: '/v1/back/pause', body: { until: '2026-12-26T00:00:00.000Z' } },
    ]);
    await run('26T10:00:00');
    expect(callsTo('pause')).toHaveLength(2);
  });

  it('is asked for until the service has answered', async () => {
    world.spent.public = 0.5;
    world.broken.add('/v1/back/pause');
    await expect(run('25T10:00:00')).rejects.toThrow();
    world.broken.clear();
    await run('25T10:05:00');
    await run('25T10:10:00');
    expect(callsTo('pause')).toHaveLength(2);
  });

  it('comes after turning anything off', async () => {
    world.spent.public = 1;
    await run('25T10:00:00');
    expect(world.steps.indexOf('public 0')).toBeLessThan(world.steps.indexOf('/v1/back/pause'));
  });
});

describe('cleaning up', () => {
  it('happens about once an hour', async () => {
    for (const time of ['25T10:00:00', '25T10:05:00', '25T10:55:00', '25T10:59:58'])
      await run(time);
    expect(callsTo('clean-up')).toHaveLength(2);
  });

  it('is not tried while the back function is off', async () => {
    world.functions.back = 0;
    await run('25T10:00:00');
    expect(world.calls).toEqual([]);
  });

  it('leads to one email a day when it has not worked for three hours', async () => {
    await run('25T10:00:00');
    world.broken.add('/v1/back/clean-up');
    for (const hour of ['11', '12']) await run(`25T${hour}:00:00`);
    expect(world.mails).toEqual([]);
    for (const hour of ['13', '14', '15']) await run(`25T${hour}:00:00`);
    expect(world.mails).toEqual(['old files and accounts are not being cleaned up']);
    expect(callsTo('clean-up')).toHaveLength(6);
  });
});
