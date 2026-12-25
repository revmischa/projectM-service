import { type Log, type LogLine, logLineSchema } from '../log.ts';
import { RefusedError } from './queue.ts';

/** While the service can't be reached. After that, the oldest go. */
const MOST_WAITING = 2000;
/** As many as always fit in one request, even if each letter takes three bytes. */
export const MOST_AT_ONCE = 20;
export const MOST_CHARS = 16_000;
/** For one time. After an outage, the service has more important things to do. */
const MOST_REQUESTS = 5;

/** Sends what a worker logs to the service, so that all of it is in one place. */
export class LogSender {
  readonly #send: (lines: LogLine[]) => Promise<void>;
  readonly #failed: (error: unknown) => void;
  #waiting: LogLine[] = [];
  #dropped = 0;
  #sending: Promise<void> | undefined;
  #hasFailed = false;

  /** `failed` hears of the first failure only, until it works again. */
  constructor(send: (lines: LogLine[]) => Promise<void>, failed: (error: unknown) => void) {
    this.#send = send;
    this.#failed = failed;
  }

  /** Takes a line of `createLog`. Never fails, since that would fail what is logged. */
  add(text: string): void {
    const { data: line } = logLineSchema.safeParse(JSON.parse(text));
    if (!line) {
      this.#dropped++;
      return;
    }
    this.#waiting.push(text.length > MOST_CHARS ? shorten(line) : line);
    if (this.#waiting.length <= MOST_WAITING) return;
    this.#waiting.shift();
    this.#dropped++;
  }

  /** Sends what there is, or a part of it if that is a lot. The rest is for the next time. Never fails. */
  flush(): Promise<void> {
    this.#sending ??= this.#sendAll().finally(() => {
      this.#sending = undefined;
    });
    return this.#sending;
  }

  async #sendAll(): Promise<void> {
    for (let i = 0; i < MOST_REQUESTS; i++) {
      const lines = this.#waiting.splice(0, MOST_AT_ONCE);
      const [first] = lines;
      if (!first) return;
      const { time } = first;
      const dropped = this.#dropped;
      const lost = { time, level: 'error' as const, message: 'lines were lost', dropped };
      try {
        await this.#send(dropped > 0 ? [lost, ...lines] : lines);
        this.#dropped -= dropped;
        this.#hasFailed = false;
      } catch (error) {
        // It would refuse the same lines again.
        if (error instanceof RefusedError) this.#dropped += lines.length;
        else this.#waiting.unshift(...lines);
        if (!this.#hasFailed) this.#failed(error);
        this.#hasFailed = true;
        return;
      }
    }
  }
}

/** What a tool said can be long. The start of it has to do, and the rest of the line stays. */
function shorten(line: LogLine): LogLine {
  const parts = Object.entries(line)
    .filter(([, value]) => typeof value !== 'object')
    .map(([name, value]) => [name, typeof value === 'string' ? value.slice(0, 2000) : value]);
  const { time, level, message } = line;
  return { time, level, message, ...Object.fromEntries(parts), isCut: true };
}

/** Logs what a worker sent, in a way that nobody takes it for something the service says. */
export function logForWorker(log: Log, lines: LogLine[]): void {
  for (const { time, message, ...details } of lines)
    log(message, { ...details, from: 'worker', loggedAt: time });
}
