import { createPrivateKey, createPublicKey } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  ensureSecrets,
  previewPublicKey,
  SECRETS,
  SECRETS_OF,
  secretName,
  secretsPath,
} from '../../../infra/secrets.ts';
import { loadConfig } from '../../../src/config.ts';
import { withSecrets } from '../../../src/secrets.ts';

const storeOf = (values = new Map<string, string>()) => ({
  values,
  read: async (name: string) => values.get(name) ?? null,
  create: async (name: string, value: string) => {
    if (values.has(name)) throw new Error('There is one already');
    values.set(name, value);
  },
});

it('makes what is missing, and never changes what is there', async () => {
  const store = storeOf(new Map([[secretName('dev', 'WORKER_TOKEN'), 'ours']]));
  const publicKey = await ensureSecrets(store, 'dev');
  const first = new Map(store.values);
  expect([...first.keys()].sort()).toEqual(SECRETS.map((name) => secretName('dev', name)).sort());
  expect(first.get(secretName('dev', 'WORKER_TOKEN'))).toBe('ours');
  expect(new Set(first.values()).size).toBe(4);
  expect(await ensureSecrets(store, 'dev')).toBe(publicKey);
  expect(store.values).toEqual(first);
  expect(await previewPublicKey(store, 'dev')).toBe(publicKey);
});

it('makes them as the service wants them', async () => {
  const store = storeOf();
  const publicKey = await ensureSecrets(store, 'prod');
  const secrets = Object.fromEntries(
    SECRETS.map((name) => [name, store.values.get(secretName('prod', name))]),
  );
  const { DOWNLOADS_PRIVATE_KEY = '', LINK_SECRET } = secrets;
  const files = { S3_BUCKET: 'files', DOWNLOADS_URL: 'https://a.example', DOWNLOADS_KEY_ID: 'K1' };
  const config = loadConfig({ ...secrets, ...files });
  expect(config.linkSecret).toBe(LINK_SECRET);
  expect(config.bucket?.downloads.privateKey).toBe(DOWNLOADS_PRIVATE_KEY);
  // CloudFront only takes RSA with 2048 bits, or one kind of elliptic curve.
  const key = createPrivateKey(DOWNLOADS_PRIVATE_KEY);
  expect(key.asymmetricKeyDetails).toMatchObject({ modulusLength: 2048 });
  const pem = createPublicKey(key).export({ type: 'spki', format: 'pem' });
  expect(publicKey).toBe(pem);
  // More would cost something.
  for (const value of store.values.values()) expect(value.length).toBeLessThan(4096);
});

it.each(['public', 'back'] as const)('are the ones that the %s half asks for', async (role) => {
  const asked: string[] = [];
  await withSecrets({ ROLE: role, SECRETS_PATH: secretsPath('dev') }, async (name) => {
    asked.push(name);
    return 'x';
  });
  const allowed = SECRETS_OF[role].map((secret) => secretName('dev', secret));
  expect(asked.sort()).toEqual(allowed.sort());
});

it('makes nothing for a preview', async () => {
  const store = storeOf();
  expect(await previewPublicKey(store, 'dev')).toContain('BEGIN PUBLIC KEY');
  expect(store.values.size).toBe(0);
});

it('gives what visitors talk to no token of the worker or the watcher', () => {
  expect(SECRETS_OF.public).toEqual(['LINK_SECRET', 'DOWNLOADS_PRIVATE_KEY']);
  expect(SECRETS_OF.back.toSorted()).toEqual(SECRETS.toSorted());
});
