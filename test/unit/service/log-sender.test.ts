import { describe, expect, it } from 'vitest';
import { createLog, type LogLine } from '../../../src/log.ts';
import { LogSender, MOST_AT_ONCE, MOST_CHARS } from '../../../src/service/log-sender.ts';
import { RefusedError, UnreachableError } from '../../../src/service/queue.ts';

function start() {
  const got: LogLine[][] = [];
  const failed: unknown[] = [];
  const service = { answer: async (): Promise<void> => {} };
  const sender = new LogSender(
    async (lines) => {
      await service.answer();
      got.push(lines);
    },
    (error) => failed.push(error),
  );
  return { got, failed, service, sender, log: createLog((line) => sender.add(line)) };
}
const messages = (lines: LogLine[][]) => lines.flat().map(({ message }) => message);

describe('LogSender', () => {
  it('sends many lines in turns, in order, and nothing when there is nothing', async () => {
    const { got, sender, log } = start();
    await sender.flush();
    expect(got).toEqual([]);
    const all = Array.from({ length: MOST_AT_ONCE + 5 }, (_, i) => `line ${i}`);
    for (const message of all) log(message);
    await Promise.all([sender.flush(), sender.flush()]);
    expect(got.map((lines) => lines.length)).toEqual([MOST_AT_ONCE, 5]);
    expect(messages(got)).toEqual(all);
  });

  it('keeps lines while the service is away, but not without end', async () => {
    const { got, failed, service, sender, log } = start();
    service.answer = async () => {
      throw new UnreachableError('away');
    };
    log('first');
    await sender.flush();
    for (let i = 0; i < 2000; i++) log(`line ${i}`);
    await sender.flush();
    await sender.flush();
    expect(failed).toHaveLength(1);
    service.answer = async () => {};
    await sender.flush();
    // Not all at once.
    expect(got).toHaveLength(5);
    for (let i = 1; i < 20; i++) await sender.flush();
    expect(got[0]?.[0]).toMatchObject({ level: 'error', message: 'lines were lost', dropped: 1 });
    expect(messages(got).slice(1)).toEqual(Array.from({ length: 2000 }, (_, i) => `line ${i}`));
  });

  it("doesn't send again what the service refuses", async () => {
    const { got, failed, service, sender, log } = start();
    service.answer = async () => {
      throw new RefusedError('no');
    };
    log('bad');
    await sender.flush();
    service.answer = async () => {};
    log('good');
    await sender.flush();
    expect(failed).toHaveLength(1);
    expect(got).toMatchObject([[{ message: 'lines were lost', dropped: 1 }, { message: 'good' }]]);
    log('better');
    await sender.flush();
    expect(messages(got)).toEqual(['lines were lost', 'good', 'better']);
  });

  it('never fails what is logged', async () => {
    const { got, sender, log } = start();
    log('strange', { level: 'warn' });
    log('strange', { time: 'yesterday' });
    log('fine');
    await sender.flush();
    expect(got).toMatchObject([[{ message: 'lines were lost', dropped: 2 }, { message: 'fine' }]]);
  });

  it('shortens what is too long for one line', async () => {
    const { got, sender, log } = start();
    log('render failed', { level: 'error', id: 'a', cause: 'x'.repeat(MOST_CHARS), list: [1] });
    await sender.flush();
    const line = { level: 'error', message: 'render failed', id: 'a', cause: 'x'.repeat(2000) };
    expect(got).toEqual([[{ time: expect.any(String), ...line, isCut: true }]]);
  });
});
