import { expect, it } from 'vitest';
import { missingLogins } from '../../../infra/logins.ts';

const ROLE = 'arn:aws:iam::111122223333:role/trackmelt-Public-dev-abc';
const OLD = 'arn:aws:iam::111122223333:role/trackmelt-Public-dev-old';

/** Plays the parts of a DSQL cluster that know who may sign in. */
const cluster = (roles: string[], links: Record<string, string>) => ({
  query: async (sql: string) => ({
    rows: sql.includes('pg_roles')
      ? roles.map((rolname) => ({ rolname }))
      : Object.entries(links).map(([arn, pg_role_name]) => ({ arn, pg_role_name })),
    changes: 0,
  }),
});

it('makes a login and links it to its role', async () => {
  expect(await missingLogins(cluster(['admin'], {}), { visitors: ROLE })).toEqual([
    'CREATE ROLE visitors WITH LOGIN',
    `AWS IAM GRANT visitors TO '${ROLE}'`,
  ]);
});

it('goes on where it stopped, and does nothing once all is there', async () => {
  const half = cluster(['admin', 'visitors'], {});
  expect(await missingLogins(half, { visitors: ROLE })).toEqual([
    `AWS IAM GRANT visitors TO '${ROLE}'`,
  ]);
  const whole = cluster(['admin', 'visitors'], { [ROLE]: 'visitors' });
  expect(await missingLogins(whole, { visitors: ROLE })).toEqual([]);
});

it('takes the login from a role that is no longer the one', async () => {
  const links = { [OLD]: 'visitors', 'arn:aws:iam::111122223333:role/other': 'back' };
  expect(await missingLogins(cluster(['visitors', 'back'], links), { visitors: ROLE })).toEqual([
    `AWS IAM REVOKE visitors FROM '${OLD}'`,
    `AWS IAM GRANT visitors TO '${ROLE}'`,
  ]);
});

it.each([
  ['a b', ROLE],
  ['admin; DROP TABLE accounts', ROLE],
  ['visitors', "arn:aws:iam::111122223333:role/x'; DROP TABLE accounts"],
  ['visitors', ''],
])('refuses %s with %s', async (login, role) => {
  await expect(missingLogins(cluster([], {}), { [login]: role })).rejects.toThrow('Not a login');
});
