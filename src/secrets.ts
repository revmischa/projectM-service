import type { Config } from './config.ts';

type Role = NonNullable<Config['role']>;
const BOTH = ['LINK_SECRET', 'DOWNLOADS_PRIVATE_KEY'];
const SECRETS: Record<Role, string[]> = {
  public: BOTH,
  back: [...BOTH, 'WORKER_TOKEN', 'OPERATOR_TOKEN'],
};

/**
 * Settings with the secrets of this half added, if `SECRETS_PATH` says where they are. The settings of a function
 * can be read by whoever may look at it, so they aren't in there. `read` gets one by its whole name.
 */
export async function withSecrets(
  env: NodeJS.ProcessEnv,
  read: (name: string) => Promise<string>,
): Promise<NodeJS.ProcessEnv> {
  const { SECRETS_PATH: path, ROLE: role } = env;
  if (!path) return env;
  if (role !== 'public' && role !== 'back') throw new Error('SECRETS_PATH needs a ROLE');
  const names = SECRETS[role];
  const twice = names.filter((name) => env[name]);
  if (twice.length > 0)
    throw new Error(`${twice.join(', ')} are at SECRETS_PATH, so don't set them`);
  const found = await Promise.all(names.map(async (name) => [name, await read(`${path}/${name}`)]));
  return { ...env, ...Object.fromEntries(found) };
}
