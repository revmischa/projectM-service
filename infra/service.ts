import { z } from 'zod';
import { ROLES } from './watcher/decide.ts';

/** What `infra/cloud.ts` finds out before a deploy, for `infra/stack.ts`. */
export const serviceSchema = z.object({
  /** Whether visitors get to it. Not before the database has its tables. */
  isOpen: z.boolean(),
  /** In PEM, for the links to videos. */
  downloadsKey: z.string(),
  commit: z.string(),
  /** Another one each time, so that each deploy makes new versions of the functions. */
  deploy: z.string(),
  address: z.string().optional(),
  off: z.array(z.enum(ROLES)),
});
export type Service = z.output<typeof serviceSchema>;
