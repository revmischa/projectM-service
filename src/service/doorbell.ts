import { setTimeout as sleep } from 'node:timers/promises';
import {
  DeleteMessageBatchCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  type SQSClientConfig,
} from '@aws-sdk/client-sqs';
import { z } from 'zod';
import type { Log } from '../log.ts';

/** The longest that SQS keeps a request open. */
const OPEN_SECONDS = 20;
/** In case a message gets lost. A new login, about once an hour, makes it look as well. Each look wakes the service. */
export const LOOK_ANYWAY_MS = 60 * 60_000;
/** For a service without a doorbell, which may get one. */
const ASK_FOR_DOORBELL_MS = 10 * 60_000;
/** When it can't listen, or the service has no doorbell, it asks as often as without one. */
export const ASK_MS = 5000;
const TRY_AGAIN_MS = 10_000;
/** Someone waits for their order to be taken. */
const RING_MS = 3000;
/** A new login before the old one ends. */
const EARLY_MS = 5 * 60_000;

/** What the service gives its worker, so that it can listen. Good for this one queue, and not for long. */
export const loginSchema = z.object({
  // The worker calls it with nothing else around it, so it can't be just any address.
  url: z.string().regex(/^https:\/\/sqs\.[a-z0-9-]+\.amazonaws\.com\/\d+\/[\w-]+$/),
  credentials: z.object({
    accessKeyId: z.string(),
    secretAccessKey: z.string(),
    sessionToken: z.string(),
  }),
  expiresAt: z.number(),
});
export type DoorbellLogin = z.output<typeof loginSchema>;

/** Tells the worker that there is something to do. The message says nothing else, so it may get lost. */
export function doorbell(client: SQSClient, url: string): () => Promise<void> {
  return async () => {
    await client.send(new SendMessageCommand({ QueueUrl: url, MessageBody: 'look' }), {
      abortSignal: AbortSignal.timeout(RING_MS),
    });
  };
}

export interface ListenerOptions {
  /** Asks for a login. Null if the service has no doorbell, or not yet. */
  login: () => Promise<DoorbellLogin | null>;
  /** While this is false it doesn't listen, so that the alarm goes off. */
  canWork?: () => boolean;
  log?: Log;
  /** For tests. */
  client?: SQSClientConfig;
  now?: () => number;
  tryAgainMs?: number;
}

/**
 * Keeps a request to SQS open all the time, also during a render, since that is the sign of life that an
 * alarm goes by. Except while the worker can't render: then nobody should think that it does.
 */
export class Listener {
  readonly #options: ListenerOptions;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #canWork: () => boolean;
  #hasRung = false;
  #isListening = false;
  #wake: () => void = () => {};

  constructor(options: ListenerOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.#canWork = options.canWork ?? (() => true);
  }

  /** Until it rings, also if it did since the last time, or until it is time to look anyway. */
  async wait(stopping: AbortSignal, lookAnywayMs = LOOK_ANYWAY_MS): Promise<void> {
    if (!this.#hasRung) {
      const rung = new AbortController();
      this.#wake = () => rung.abort();
      const signal = AbortSignal.any([stopping, rung.signal]);
      const ms = this.#isListening ? lookAnywayMs : ASK_MS;
      await sleep(ms, undefined, { signal }).catch(() => {});
    }
    this.#hasRung = false;
  }

  async run(stopping: AbortSignal): Promise<void> {
    const { login, tryAgainMs = TRY_AGAIN_MS } = this.#options;
    let failed = false;
    while (!stopping.aborted) {
      if (!this.#canWork()) {
        await sleep(tryAgainMs, undefined, { signal: stopping }).catch(() => {});
        continue;
      }
      let pauseMs = tryAgainMs;
      let client: SQSClient | undefined;
      try {
        const access = await login();
        if (access) {
          // With a clock that is wrong, it would get one after the other.
          if (this.#isEnding(access)) throw new Error('The login ends too soon');
          client = new SQSClient({
            region: new URL(access.url).hostname.split('.')[1] ?? '',
            credentials: access.credentials,
            ...this.#options.client,
          });
          await this.#listen(client, access, stopping, () => {
            if (failed) this.#log('listening again');
            failed = false;
          });
          continue;
        }
        pauseMs = ASK_FOR_DOORBELL_MS;
      } catch (error) {
        if (stopping.aborted) return;
        // Once, not every ten seconds for as long as it lasts.
        if (!failed) this.#log('could not listen', { level: 'error', error: String(error) });
        failed = true;
        // Whoever waits for a ring has to ask again.
        this.#isListening = false;
        this.#wake();
      } finally {
        client?.destroy();
        this.#isListening = false;
      }
      await sleep(pauseMs, undefined, { signal: stopping }).catch(() => {});
    }
  }

  /** Until the login is about to end, or the worker can't render anymore. */
  async #listen(
    client: SQSClient,
    access: DoorbellLogin,
    stopping: AbortSignal,
    works: () => void,
  ): Promise<void> {
    const { url } = access;
    do {
      const receive = new ReceiveMessageCommand({
        ...{ QueueUrl: url, MaxNumberOfMessages: 10 },
        // The first one shows whether it works.
        WaitTimeSeconds: this.#isListening ? OPEN_SECONDS : 0,
      });
      const signals = [stopping, AbortSignal.timeout((OPEN_SECONDS + 10) * 1000)];
      const { Messages = [] } = await client.send(receive, {
        abortSignal: AbortSignal.any(signals),
      });
      if (!this.#isListening) {
        works();
        // What came while nobody listened may be lost by now.
        this.#ring();
      }
      this.#isListening = true;
      if (Messages.length === 0) continue;
      this.#ring();
      const Entries = Messages.map(({ ReceiptHandle }, i) => ({ Id: `${i}`, ReceiptHandle }));
      await client.send(new DeleteMessageBatchCommand({ QueueUrl: url, Entries }));
    } while (!stopping.aborted && this.#canWork() && !this.#isEnding(access));
  }

  #isEnding({ expiresAt }: DoorbellLogin): boolean {
    return this.#now() >= expiresAt - EARLY_MS;
  }

  #ring(): void {
    this.#hasRung = true;
    this.#wake();
  }
}
