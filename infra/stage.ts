import { z } from 'zod';

export const stageSchema = z.enum(['dev', 'prod']);
export type Stage = z.infer<typeof stageSchema>;

/** What differs between the two. They share nothing, not even the bucket of Alchemy's state. */
export const STAGES = {
  /** At an address of CloudFront's, and gone again with `alchemy destroy`. */
  dev: { domain: null, isProtected: false },
  prod: { domain: 'trackmelt.com', isProtected: true },
} as const satisfies Record<Stage, { domain: string | null; isProtected: boolean }>;

export const REGION = 'us-west-2';
export const stateStoreName = (stage: Stage) => `trackmelt-${stage}`;
