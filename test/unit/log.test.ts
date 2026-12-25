import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { addDetails, createLog, withDetails } from '../../src/log.ts';

const lines: string[] = [];
const log = createLog(
  (line) => lines.push(line),
  () => 1_800_000_000_000,
);
const logged = () => lines.splice(0).map((line) => JSON.parse(line));

describe('the log', () => {
  it('writes a line of JSON for each thing', () => {
    log('two\nlines', { id: 'a' });
    log('broken', { level: 'error' });
    expect(lines.every((line) => line.indexOf('\n') === line.length - 1)).toBe(true);
    const time = '2027-01-15T08:00:00.000Z';
    expect(logged()).toEqual([
      { time, level: 'info', message: 'two\nlines', id: 'a' },
      { time, level: 'error', message: 'broken' },
    ]);
  });

  it('adds the details of what it belongs to, and of nothing else', async () => {
    const work = (requestId: string, ms: number) =>
      withDetails({ requestId }, async () => {
        await sleep(ms);
        addDetails({ accountId: `of ${requestId}` });
        log('done');
      });
    await Promise.all([work('slow', 20), work('fast', 1)]);
    addDetails({ accountId: 'nobody' });
    log('outside');
    expect(logged()).toMatchObject([
      { requestId: 'fast', accountId: 'of fast' },
      { requestId: 'slow', accountId: 'of slow' },
      { message: 'outside' },
    ]);
  });
});
