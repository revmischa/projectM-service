import { expect, it } from 'vitest';
import { withSecrets } from '../../src/secrets.ts';

const read = async (name: string) => `the value of ${name}`;

it('reads only what the half needs', async () => {
  const env = { SECRETS_PATH: '/app/dev', COMMIT: 'c' };
  const visitors = await withSecrets({ ...env, ROLE: 'public' }, read);
  expect(visitors).toEqual({
    ...{ ...env, ROLE: 'public', LINK_SECRET: 'the value of /app/dev/LINK_SECRET' },
    DOWNLOADS_PRIVATE_KEY: 'the value of /app/dev/DOWNLOADS_PRIVATE_KEY',
  });
  const back = await withSecrets({ ...env, ROLE: 'back' }, read);
  expect(back).toMatchObject({
    WORKER_TOKEN: 'the value of /app/dev/WORKER_TOKEN',
    OPERATOR_TOKEN: 'the value of /app/dev/OPERATOR_TOKEN',
  });
});

it('leaves the settings alone without a path', async () => {
  const env = { ROLE: 'back', WORKER_TOKEN: 'a' };
  expect(await withSecrets(env, () => Promise.reject(new Error('asked')))).toEqual(env);
});

it('refuses a path without a role, and secrets in both places', async () => {
  const env = { SECRETS_PATH: '/app/dev' };
  await expect(withSecrets(env, read)).rejects.toThrow('needs a ROLE');
  const both = { ...env, ROLE: 'public', LINK_SECRET: 'a' };
  await expect(withSecrets(both, read)).rejects.toThrow('LINK_SECRET');
});
