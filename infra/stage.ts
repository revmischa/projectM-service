import { z } from 'zod';

export const stageSchema = z.enum(['dev', 'prod']);
export type Stage = z.infer<typeof stageSchema>;

/** What differs between the two. They share nothing, not even the bucket of Alchemy's state. */
export const STAGES = {
  /** At an address of CloudFront's, and gone again with `pnpm site destroy dev`. */
  dev: { domain: null, isProtected: false },
  prod: { domain: 'trackmelt.com', isProtected: true },
} as const satisfies Record<Stage, { domain: string | null; isProtected: boolean }>;

export const APP = 'trackmelt';
export const stateStoreName = (stage: Stage) => `${APP}-${stage}`;

/** What a resource is for. The bucket is `media`, since the page in it is small. */
export type Part = 'page' | 'media' | 'state' | 'budget';
/** On everything that takes tags, so that the bill can be split by them. */
export const tagsFor = (stage: Stage, part: Part) => ({ app: APP, stage, part });

export const siteUrl = (address: string, domain: string | null) => `https://${domain ?? address}`;
