import { randomBytes } from 'node:crypto';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { ServiceError } from './errors.ts';
import type { OpenIdProvider, OpenIdRequest } from './openid.ts';
import { hash, newApiKey, type RenderService } from './service.ts';
import type { Account, SignInMethod, Store } from './store.ts';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Counted from the last visit. Without a sign-in, the session is the only way to an account. */
export const SESSION_MS = 180 * DAY_MS;
/** How long signing in may take. */
const CHALLENGE_MS = 10 * MINUTE_MS;
/** EdDSA, ES256 and RS256. Every authenticator has one of these. */
const ALGORITHMS = [-8, -7, -257];

type Challenge =
  /** Making a passkey for an account. */
  | { type: 'save'; accountId: string; challenge: string }
  | { type: 'sign-in'; challenge: string }
  /** Null for someone who has no account yet. */
  | ({ type: 'provider'; accountId: string | null } & OpenIdRequest);

export interface SignInOptions {
  store: Store;
  service: RenderService;
  /** Passkeys only work on this site. */
  publicUrl: string;
  /** Left out if people can't sign in with it. */
  google?: OpenIdProvider | undefined;
  log?: (message: string, details: Record<string, unknown>) => void;
  now?: () => number;
}

/**
 * Sessions on the website, and the ways to get back into an account. What returns a token opened a
 * new session, which replaces the one before.
 */
export class SignIn {
  readonly origin: string;
  readonly google: OpenIdProvider | undefined;
  readonly #store: Store;
  readonly #service: RenderService;
  readonly #rpId: string;
  readonly #log: NonNullable<SignInOptions['log']>;
  readonly #now: () => number;

  constructor(options: SignInOptions) {
    const { origin, hostname } = new URL(options.publicUrl);
    this.origin = origin;
    this.#rpId = hostname;
    this.google = options.google;
    this.#store = options.store;
    this.#service = options.service;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
  }

  // Sessions

  account(token: string | undefined): Account | undefined {
    const session = token ? this.#store.session(hash(token), this.#now()) : undefined;
    return session?.accountId ? this.#store.account(session.accountId) : undefined;
  }

  /** Returns whether it lasts longer now, which happens once a day. */
  renew(token: string): boolean {
    const session = this.#store.session(hash(token), this.#now());
    const expiresAt = this.#now() + SESSION_MS;
    if (!session?.accountId || session.expiresAt > expiresAt - DAY_MS) return false;
    this.#store.renewSession(hash(token), expiresAt);
    return true;
  }

  /** Makes an account that only this browser can use, unless it has one already. */
  start(token: string | undefined, ip: string): string | undefined {
    if (this.account(token)) return undefined;
    return this.#store.transaction(() => this.#open(token, this.#service.createWebAccount(ip).id));
  }

  /** Whether this browser is in the account that gets what someone bought, which may have moved. */
  hasAccount(token: string | undefined, id: string): boolean {
    return this.account(token)?.id === this.#store.currentAccount(id);
  }

  /**
   * The API keys that the website used to keep, or that someone wrote down. The first one opens its
   * account if there is none in this browser. Moving the others into that one makes their keys
   * useless and leaves their free credits behind, so it only happens when someone asks for it.
   */
  exchangeKeys(token: string | undefined, keys: string[], { move = false } = {}) {
    return this.#store.transaction(() => {
      const accounts = keys.map((key) => this.#store.accountByKeyHash(hash(key))?.id);
      const isSaved = (id: string) => this.#store.signIns(id).length > 0;
      const known = [...new Set(accounts.filter((id) => id !== undefined))];
      const current = this.account(token)?.id;
      // A key doesn't open an account that has a sign-in, or it would be a second one.
      const open = known.filter((id) => !isSaved(id));
      const target = current ?? open[0];
      const others = open.filter((id) => id !== target);
      if (target && move) {
        for (const id of others) this.#store.moveAccount(id, target, this.#now());
      }
      const indexes = (matches: (id: string | undefined) => boolean) =>
        accounts.flatMap((id, i) => (matches(id) ? [i] : []));
      return {
        token: target && !current ? this.#open(token, target) : undefined,
        /** Which of the keys nobody knows. */
        unknown: indexes((id) => id === undefined),
        /** Which ones lead to accounts that could be moved into this one. */
        others: move ? [] : indexes((id) => id !== undefined && others.includes(id)),
        needsSignIn: known.some((id) => id !== target && isSaved(id)),
      };
    });
  }

  signOut(token: string | undefined, { everywhere = false } = {}): void {
    const account = this.account(token);
    if (account && this.#store.signIns(account.id).length === 0) {
      const message = 'There is no way back into this account yet. Save it first, or delete it';
      throw new ServiceError('conflict', message);
    }
    if (account && everywhere) this.#store.deleteSessions(account.id);
    if (token) this.#store.deleteSession(hash(token));
  }

  // Ways to sign in

  signIns(account: Account): SignInMethod[] {
    return this.#store.signIns(account.id);
  }

  /** Also ends the sessions in other browsers, since a lost device may be the reason. */
  remove(token: string | undefined, id: string): void {
    this.#store.transaction(() => {
      const account = this.#need(token);
      const signIns = this.signIns(account);
      if (!signIns.some((signIn) => signIn.id === id)) {
        throw new ServiceError('not_found', 'There is no such way to sign in');
      }
      if (signIns.length === 1) {
        const message = 'This is the only way into your account. Add another one first';
        throw new ServiceError('conflict', message);
      }
      this.#store.removeSignIn(account.id, id);
      this.#store.deleteSessions(account.id, { except: hash(token ?? '') });
    });
  }

  async startPasskey(token: string | undefined) {
    const account = this.#need(token);
    const today = new Date(this.#now()).toISOString().slice(0, 10);
    const options = await generateRegistrationOptions({
      rpName: 'projectM video maker',
      rpID: this.#rpId,
      // Tells several accounts apart in the browser's list. We don't know who it is.
      userName: `My videos, ${today}`,
      userID: new Uint8Array(Buffer.from(account.id)),
      excludeCredentials: this.signIns(account)
        .filter(({ provider }) => provider === 'passkey')
        .map(({ id }) => ({ id })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: ALGORITHMS,
    });
    const { challenge } = options;
    this.#expect(token, { type: 'save', accountId: account.id, challenge });
    return options;
  }

  async addPasskey(token: string | undefined, response: RegistrationResponseJSON): Promise<string> {
    const { accountId, challenge } = this.#answer(token, 'save');
    const { registrationInfo } = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: this.origin,
      expectedRPID: this.#rpId,
      supportedAlgorithmIDs: ALGORITHMS,
    }).catch((error: unknown) => this.#failed(error));
    if (!registrationInfo) return this.#failed('not verified');
    const { id, publicKey, counter } = registrationInfo.credential;
    const transports = response.response.transports ?? [];
    return this.#store.transaction(() => {
      // Something else may have happened to the account while this was checked.
      if (this.#need(token).id !== accountId) this.#failed('another account');
      const passkey = { id, accountId, publicKey, counter, transports };
      if (!this.#store.addPasskey(passkey, this.#now())) {
        throw new ServiceError('conflict', 'This passkey is in use already');
      }
      // Whoever knew the token from before doesn't get into the saved account.
      return this.#open(token, accountId);
    });
  }

  /** Opens a session without an account for those who have none, to remember the challenge. */
  async startSignIn(token: string | undefined) {
    const options = await generateAuthenticationOptions({
      rpID: this.#rpId,
      userVerification: 'required',
    });
    const visitor = this.#visitor(token);
    this.#expect(visitor ?? token, { type: 'sign-in', challenge: options.challenge });
    return { options, token: visitor };
  }

  async signIn(token: string | undefined, response: AuthenticationResponseJSON): Promise<string> {
    const { challenge } = this.#answer(token, 'sign-in');
    const passkey = this.#store.passkey(response.id);
    if (!passkey) {
      const message = 'We do not know this passkey. Its account may have been deleted';
      throw new ServiceError('sign_in_failed', message);
    }
    const { accountId, publicKey, counter, transports } = passkey;
    const owner = Buffer.from(response.response.userHandle ?? '', 'base64url').toString();
    if (owner !== accountId) this.#failed('the passkey says it is for another account');
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: this.origin,
      expectedRPID: this.#rpId,
      credential: { id: passkey.id, publicKey, counter, transports },
    }).catch((error: unknown) => this.#failed(error));
    if (!verified) this.#failed('not verified');
    return this.#store.transaction(() => {
      if (!this.#store.countPasskey(passkey.id, authenticationInfo.newCounter)) {
        this.#failed('the passkey was removed');
      }
      return this.#enter(token, accountId);
    });
  }

  async startGoogle(token: string | undefined) {
    const request = { state: random(), nonce: random(), verifier: random() };
    const url = await this.#google()
      .signInUrl(request)
      .catch((error: unknown) => this.#failed(error));
    const visitor = this.#visitor(token);
    const accountId = this.account(token)?.id ?? null;
    this.#expect(visitor ?? token, { type: 'provider', accountId, ...request });
    return { url, token: visitor };
  }

  /**
   * Signs in to the account that belongs to this Google account. If there is none, it becomes a way
   * into the one in this browser, or into a new one.
   */
  async finishGoogle(
    token: string | undefined,
    { code, state }: { code?: string | undefined; state?: string | undefined },
    ip: string,
  ): Promise<string> {
    const google = this.#google();
    const expected = this.#answer(token, 'provider');
    if (!code || state !== expected.state) return this.#failed('no code, or another state');
    const subject = await google
      .subject(code, expected)
      .catch((error: unknown) => this.#failed(error));
    return this.#store.transaction(() => {
      const owner = this.#store.identityOwner(google.name, subject);
      const current = this.account(token);
      // Another tab may have signed in while we asked Google.
      if ((current?.id ?? null) !== expected.accountId) this.#failed('another account');
      const signIns = current ? this.signIns(current) : [];
      if (owner) {
        if (signIns.length > 0 && owner !== current?.id) {
          const message = 'This Google account belongs to another account here';
          throw new ServiceError('conflict', message);
        }
        return this.#enter(token, owner);
      }
      if (signIns.some(({ provider }) => provider === google.name)) {
        throw new ServiceError('conflict', 'Another Google account is connected already');
      }
      const id = current?.id ?? this.#service.createWebAccount(ip).id;
      this.#store.addIdentity(google.name, subject, id, this.#now());
      return this.#open(token, id);
    });
  }

  // The API key, for scripts and agents

  hasKey(account: Account): boolean {
    return this.#store.hasKey(account.id);
  }

  createKey(token: string | undefined): string {
    return this.#store.transaction(() => {
      const account = this.#need(token);
      if (this.hasKey(account)) {
        throw new ServiceError('conflict', 'There is a key already. Revoke that one first');
      }
      const { apiKey, keyHash } = newApiKey();
      this.#store.setKey(account.id, keyHash);
      return apiKey;
    });
  }

  revokeKey(token: string | undefined): void {
    this.#store.setKey(this.#need(token).id, null);
  }

  #need(token: string | undefined): Account {
    const account = this.account(token);
    if (!account) throw new ServiceError('unauthorized', 'You are not signed in');
    return account;
  }

  #google(): OpenIdProvider {
    if (!this.google) throw new ServiceError('not_found', 'Google is not set up here');
    return this.google;
  }

  /** What went wrong is only for the log. */
  #failed(reason: unknown): never {
    this.#log('sign-in failed', { reason: String(reason) });
    throw new ServiceError('sign_in_failed', 'That did not work. Please try again');
  }

  /** After someone has proved whose account it is. What this browser has so far comes along. */
  #enter(token: string | undefined, accountId: string): string {
    const current = this.account(token);
    if (current && current.id !== accountId && this.signIns(current).length === 0) {
      this.#store.moveAccount(current.id, accountId, this.#now());
    }
    return this.#open(token, accountId);
  }

  #open(
    before: string | undefined,
    accountId: string | null,
    expiresAt = this.#now() + SESSION_MS,
  ): string {
    if (before) this.#store.deleteSession(hash(before));
    const token = random();
    this.#store.addSession(hash(token), { accountId, expiresAt });
    return token;
  }

  #visitor(token: string | undefined): string | undefined {
    const now = this.#now();
    if (token && this.#store.session(hash(token), now)?.accountId) return undefined;
    return this.#open(token, null, now + CHALLENGE_MS);
  }

  #expect(token: string | undefined, challenge: Challenge): void {
    const expiresAt = this.#now() + CHALLENGE_MS;
    this.#store.setChallenge(hash(token ?? ''), JSON.stringify(challenge), expiresAt);
  }

  /** Whatever the answer turns out to be, there is no second one. */
  #answer<T extends Challenge['type']>(token: string | undefined, type: T) {
    const text = this.#store.takeChallenge(hash(token ?? ''), this.#now());
    const challenge: Challenge | undefined = text === undefined ? undefined : JSON.parse(text);
    if (challenge?.type !== type) {
      throw new ServiceError('sign_in_failed', 'That took too long. Please try again');
    }
    return challenge as Challenge & { type: T };
  }
}

const random = () => randomBytes(32).toString('base64url');
