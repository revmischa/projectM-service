import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { APP, type Stage } from './stage.ts';
import type { Role } from './watcher/decide.ts';

/** Which of the settings of the service nobody else may know. By name, as the service has them. */
const TOKENS = ['LINK_SECRET', 'WORKER_TOKEN', 'OPERATOR_TOKEN'] as const;
const PRIVATE_KEY = 'DOWNLOADS_PRIVATE_KEY';
export type Secret = (typeof TOKENS)[number] | typeof PRIVATE_KEY;
export const SECRETS: readonly Secret[] = [...TOKENS, PRIVATE_KEY];
/**
 * Which of them each function may read, and no others. What visitors talk to has no use for the tokens of the
 * worker and the watcher, and refuses to start with them.
 */
export const SECRETS_OF: Record<Role, readonly Secret[]> = {
  public: ['LINK_SECRET', PRIVATE_KEY],
  back: SECRETS,
};

/**
 * Where they are in the Parameter Store of AWS, encrypted. Alchemy only gets to know these names, so they are
 * neither in what it prints nor in what it notes about a stage.
 */
export const secretsPath = (stage: Stage) => `/${APP}/${stage}/secrets`;
export const secretName = (stage: Stage, secret: Secret) => `${secretsPath(stage)}/${secret}`;
/** What the watcher has to know at its next run. It makes this itself, so a deploy never resets it. */
/** The versions of the functions that passed the checks after a deploy. None before the first did. */
export const passedName = (stage: Stage) => `/${APP}/${stage}/passed`;
export const watcherStateName = (stage: Stage) => `/${APP}/${stage}/watcher`;

export interface SecretStore {
  /** Null if there is none. */
  read(name: string): Promise<string | null>;
  /** Fails if there is one already. */
  create(name: string, value: string): Promise<void>;
}

const newPrivateKey = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;

const publicKeyOf = (privateKey: string) =>
  createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();

/**
 * Makes the secrets that a stage doesn't have yet, and leaves the others alone. Returns the public key for links
 * to videos, which is all that CloudFront needs.
 */
export async function ensureSecrets(store: SecretStore, stage: Stage): Promise<string> {
  for (const secret of TOKENS) {
    const name = secretName(stage, secret);
    if ((await store.read(name)) === null) {
      await store.create(name, randomBytes(32).toString('base64url'));
    }
  }
  const name = secretName(stage, PRIVATE_KEY);
  const existing = await store.read(name);
  if (existing !== null) return publicKeyOf(existing);
  const made = newPrivateKey();
  await store.create(name, made);
  return publicKeyOf(made);
}

/** For a preview, which changes nothing: before the first deploy, a key that is thrown away. */
export async function previewPublicKey(store: SecretStore, stage: Stage): Promise<string> {
  return publicKeyOf((await store.read(secretName(stage, PRIVATE_KEY))) ?? newPrivateKey());
}
