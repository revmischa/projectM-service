import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';

/** `level` in the details is `info` unless it says otherwise. */
export type Log = (message: string, details?: Record<string, unknown>) => void;

/** What `createLog` writes. */
export const logLineSchema = z.looseObject({
  time: z.iso.datetime(),
  level: z.enum(['info', 'error']),
  message: z.string(),
});
export type LogLine = z.infer<typeof logLineSchema>;

const context = new AsyncLocalStorage<Record<string, unknown>>();

/** Everything that is logged in `run`, and in what it waits for, also has these details. */
export function withDetails<T>(details: Record<string, unknown>, run: () => T): T {
  return context.run({ ...details }, run);
}

/** For what belongs to all of them, like a sum. */
export function withoutDetails<T>(run: () => T): T {
  return context.exit(run);
}

/** Adds to those, for the rest of it. Does nothing outside. */
export function addDetails(details: Record<string, unknown>): void {
  Object.assign(context.getStore() ?? {}, details);
}

/** One line of JSON for each thing that happens. */
export function createLog(
  write: (line: string) => void = (line) => process.stdout.write(line),
  now: () => number = Date.now,
): Log {
  return (message, details) => {
    const time = new Date(now()).toISOString();
    const line = { time, level: 'info', message, ...context.getStore(), ...details };
    write(`${JSON.stringify(line)}\n`);
  };
}
