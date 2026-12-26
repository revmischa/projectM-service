import { z } from 'zod';

const account = z.string().regex(/^\d{12}$/, 'the 12 digits of the account');

const settingsSchema = z.object({
  SITE_AWS_ACCOUNT_ID: account,
  SITE_AWS_REGION: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/, 'a region like us-west-2'),
  /** Where `prod` is, and with it the files of both stages. The same account if it isn't set. */
  SITE_PROD_ACCOUNT_ID: account.optional(),
  /** Where `dev` is, for the policy of the bucket. The same account if it isn't set. */
  SITE_DEV_ACCOUNT_ID: account.optional(),
  /** For `dev`: a folder that stays, for what Alchemy knows about it. */
  SITE_STATE_DIR: z.string().startsWith('/', 'the full path of a folder').optional(),
  SITE_ALERT_EMAIL: z.email('the address for alerts about spending'),
  /** For `prod`: who gets the mail to contact@ the domain. AWS has to know the address already. */
  SITE_CONTACT_EMAIL: z.email('the address that gets the mail').optional(),
});
export type Settings = z.infer<typeof settingsSchema>;

/** Where the site belongs and who hears about its costs. None of it is in the repository. */
export function readSettings(env: NodeJS.ProcessEnv): Settings {
  const { data, error } = settingsSchema.safeParse(env);
  if (data) return data;
  const lines = error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`);
  throw new Error(`These have to be set, see docs/HOSTING.md\n${lines.join('\n')}`);
}

export interface Place {
  account: string;
  region: string | null;
}

/** Stops before anything else happens if the AWS CLI is set up for another account or region. */
export function checkPlace(settings: Settings, { account, region }: Place): void {
  if (region !== settings.SITE_AWS_REGION) {
    throw new Error(
      `The AWS CLI uses ${region ?? 'no region'}, but SITE_AWS_REGION is ${settings.SITE_AWS_REGION}`,
    );
  }
  if (account !== settings.SITE_AWS_ACCOUNT_ID) {
    throw new Error('The AWS CLI uses another account than SITE_AWS_ACCOUNT_ID');
  }
}
