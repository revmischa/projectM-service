import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';

const flag = z.stringbool().default(false);

const envSchema = z.object({
  PORT: z.coerce.number().int().default(8080),
  /** What links in responses start with. */
  PUBLIC_URL: z.url().optional(),
  /** Database, uploads, videos and presets. */
  DATA_DIR: z.string().default('data'),
  RENDERER_IMAGE: z.string().default('projectm-renderer'),
  RENDERER_CPUS: z.coerce.number().positive().optional(),
  RENDERER_GPU: flag,
  /** Signs file links. Without it, links stop working when the server restarts. */
  LINK_SECRET: z.string().min(32).optional(),
  /** Trust X-Forwarded-For. Only behind a proxy that sets it. */
  TRUST_PROXY: flag,
  /** `fake` gives credits away on a pretend payment page. `stripe` needs the two keys below. */
  PAYMENTS: z.enum(['off', 'fake', 'stripe']).default('off'),
  STRIPE_SECRET_KEY: z.string().startsWith('sk_').optional(),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_').optional(),
  /** Free credits for new accounts, once a day per IP address. For previews and trying things out. */
  STARTING_CREDITS: z.coerce.number().int().min(0).default(0),
  /** Everyone's renders together. Set this wherever rendering costs money. */
  MAX_RENDERS_PER_DAY: z.coerce.number().int().min(0).optional(),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv) {
  const values = envSchema.parse(env);
  const { STRIPE_SECRET_KEY: secretKey, STRIPE_WEBHOOK_SECRET: webhookSecret } = values;
  if (values.PAYMENTS === 'stripe' && !(secretKey && webhookSecret)) {
    throw new Error('PAYMENTS=stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET');
  }
  return {
    payments: values.PAYMENTS,
    stripe: secretKey && webhookSecret ? { secretKey, webhookSecret } : undefined,
    port: values.PORT,
    publicUrl: values.PUBLIC_URL ?? `http://localhost:${values.PORT}`,
    dataDir: resolve(values.DATA_DIR),
    renderer: {
      image: values.RENDERER_IMAGE,
      gpu: values.RENDERER_GPU,
      ...(values.RENDERER_CPUS ? { cpus: values.RENDERER_CPUS } : {}),
    },
    linkSecret: values.LINK_SECRET ?? randomBytes(32).toString('hex'),
    trustProxy: values.TRUST_PROXY,
    startingCredits: values.STARTING_CREDITS,
    maxRendersPerDay: values.MAX_RENDERS_PER_DAY,
  };
}
