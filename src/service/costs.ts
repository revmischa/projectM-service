import type { RenderSpec } from '../render/spec.ts';
import { creditCost, tierFor } from './tiers.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A video that was made, or that failed after a worker had started on it. */
export interface Rendered {
  spec: RenderSpec;
  isDone: boolean;
  durationSeconds: number;
  /** How long the machine was busy with it, since a worker took it the last time. */
  tookMs: number;
  bytes: number;
}

export interface Prices {
  /** Of the machine that renders, in dollars. */
  perHour: number;
  perGbMonth: number;
}

/** What videos of one quality and frame rate took. */
export interface Usage {
  kind: string;
  credits: number;
  videos: number;
  failed: number;
  minutes: number;
  /** For a minute of finished video, with the time that failed ones took. */
  machineSeconds: number;
  megabytes: number;
  /** Rendering a minute of it and keeping that for as long as we do, in dollars. */
  cost: number | null;
}

export const kindOf = ({ quality, fps }: RenderSpec) => `${quality}${fps}`;

/** Leaves out kinds of which none was finished. The cheapest to make comes first. */
export function usageByKind(rendered: Rendered[], prices?: Prices): Usage[] {
  const kinds = Map.groupBy(rendered, ({ spec }) => kindOf(spec));
  const sum = (all: Rendered[], of: (one: Rendered) => number) =>
    all.reduce((total, one) => total + of(one), 0);
  return [...kinds]
    .flatMap(([kind, all]) => {
      const [first] = all;
      const done = all.filter(({ isDone }) => isDone);
      const minutes = sum(done, (one) => one.durationSeconds) / 60;
      if (!first || minutes === 0) return [];
      const credits = creditCost(first.spec);
      const machineSeconds = sum(all, (one) => one.tookMs) / 1000 / minutes;
      const megabytes = sum(done, (one) => one.bytes) / 1e6 / minutes;
      const months = tierFor(credits).keepVideoMs / (30 * DAY_MS);
      const cost = prices
        ? (machineSeconds / 3600) * prices.perHour + (megabytes / 1000) * months * prices.perGbMonth
        : null;
      const counts = { videos: done.length, failed: all.length - done.length, minutes };
      return [{ kind, credits, ...counts, machineSeconds, megabytes, cost }];
    })
    .sort((a, b) => a.machineSeconds - b.machineSeconds);
}

/** What is left of the price of one credit after the card fee, in dollars. */
export function creditIncome(
  pack: { credits: number; usdCents: number },
  fee: { percent: number; cents: number },
): number {
  const left = pack.usdCents * (1 - fee.percent / 100) - fee.cents;
  return left / 100 / pack.credits;
}
