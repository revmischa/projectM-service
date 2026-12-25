import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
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
/** After this, permanent changes to a saved account need another sign-in first. */
const CONFIRMED_MS = 10 * MINUTE_MS;
/** Keys that start with this are for scripts, and don't open an account on the website. */
const SCRIPT_KEY = 'pms';
/** EdDSA, ES256 and RS256. Every authenticator has one of these. */
const ALGORITHMS = [-8, -7, -257];

type Challenge =
  /** Making a passkey for an account. */
  | { type: 'save'; accountId: string; challenge: string }
  | { type: 'sign-in'; challenge: string }
  /** `accountId` is null for someone who has no account yet. With `link`, it is to become a way into a saved one. */
  | ({ type: 'provider'; accountId: string | null; link: boolean } & OpenIdRequest);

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
  /**
   * Without HTTPS and Google nobody can save an account here, so a key is the only way back into
   * one. Keys made here open it then.
   */
  readonly keysOpenAccounts: boolean;
  readonly #store: Store;
  readonly #service: RenderService;
  readonly #rpId: string;
  readonly #log: NonNullable<SignInOptions['log']>;
  readonly #now: () => number;

  constructor(options: SignInOptions) {
    const { origin, protocol, hostname } = new URL(options.publicUrl);
    const isTrusted = protocol === 'https:' || /(^|\.)localhost$/.test(hostname);
    const hasPasskeys = isTrusted && !isIP(hostname.replace(/^\[|\]$/g, ''));
    this.origin = origin;
    this.#rpId = hostname;
    this.google = options.google;
    this.keysOpenAccounts = !hasPasskeys && !options.google;
    this.#store = options.store;
    this.#service = options.service;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
  }

  // Sessions

  account(token: string | undefined): Account | undefined {
    const session = token ? this.#store.session(hash(token), this.#now()) : undefined;
    if (!session?.accountId || this.#store.isClosed(session.accountId)) return undefined;
    return this.#store.account(session.accountId);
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
   * Lists count the keys from 0.
   */
  exchangeKeys(token: string | undefined, keys: string[], { move = false } = {}) {
    return this.#store.transaction(() => {
      const all = keys.map((key) => this.#store.accountByKeyHash(hash(key))?.id);
      const isForScripts = (i: number) =>
        all[i] !== undefined && Boolean(keys[i]?.startsWith(`${SCRIPT_KEY}_`));
      const accounts = all.filter((_, i) => !isForScripts(i));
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
      // The answer to an earlier try may have been lost.
      const isMovedHere = (i: number) =>
        target !== undefined && this.#store.movedByKeyHash(hash(keys[i] ?? '')) === target;
      const indexes = (matches: (id: string | undefined) => boolean) =>
        all.flatMap((id, i) => (matches(id) && !isForScripts(i) ? [i] : []));
      return {
        token: target && !current ? this.#open(token, target) : undefined,
        /** The account that this opened, if the browser had none. */
        opened: target && !current ? target : null,
        /** Which of the keys nobody knows. */
        unknown: indexes((id) => id === undefined).filter((i) => !isMovedHere(i)),
        /** Which ones lead to accounts that could be moved into this one. */
        others: move ? [] : indexes((id) => id !== undefined && others.includes(id)),
        /** Which ones belong to accounts that have a sign-in, so that is the way in. */
        needsSignIn: indexes((id) => id !== undefined && id !== target && isSaved(id)),
        forScripts: all.flatMap((_, i) => (isForScripts(i) ? [i] : [])),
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

  /**
   * Before changes to a saved account that can't be undone, or that would let someone else in later.
   * Having the session isn't enough for those.
   */
  checkConfirmed(token: string | undefined): void {
    if (this.signIns(this.#need(token)).length === 0) return;
    const signedInAt = this.#store.session(hash(token ?? ''), this.#now())?.signedInAt ?? 0;
    if (signedInAt >= this.#now() - CONFIRMED_MS) return;
    throw new ServiceError('confirm_first', 'Sign in again first, to show that it is you');
  }

  /** Also ends the sessions in other browsers, since a lost device may be the reason. */
  remove(token: string | undefined, { provider, id }: { provider: string; id: string }): void {
    this.#store.transaction(() => {
      this.checkConfirmed(token);
      const account = this.#need(token);
      const signIns = this.signIns(account);
      if (!signIns.some((signIn) => signIn.provider === provider && signIn.id === id)) {
        throw new ServiceError('not_found', 'There is no such way to sign in');
      }
      if (signIns.length === 1) {
        const message = 'This is the only way into your account. Add another one first';
        throw new ServiceError('conflict', message);
      }
      this.#store.removeSignIn(account.id, { provider, id });
      this.#store.deleteSessions(account.id, { except: hash(token ?? '') });
    });
  }

  async startPasskey(token: string | undefined) {
    this.checkConfirmed(token);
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
      this.checkConfirmed(token);
      this.#endOthersOnFirstSave(accountId);
      const passkey = { id, accountId, publicKey, counter, transports };
      if (!this.#store.addPasskey(passkey, this.#now())) {
        throw new ServiceError('conflict', 'This passkey is in use already');
      }
      // Whoever knew the token from before doesn't get into the saved account.
      return this.#open(token, accountId, { signedIn: true });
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
      this.#checkStillOpen(token);
      if (!this.#store.countPasskey(passkey.id, authenticationInfo.newCounter)) {
        this.#failed('the passkey was removed');
      }
      return this.#enter(token, accountId);
    });
  }

  /** With `link`, a saved account gets another way in. Otherwise only an account without any does. */
  async startGoogle(token: string | undefined, { link = false } = {}) {
    if (link) this.checkConfirmed(token);
    const request = { state: random(), nonce: random(), verifier: random() };
    const url = await this.#google()
      .signInUrl(request)
      .catch((error: unknown) => this.#failed(error));
    const visitor = this.#visitor(token);
    const accountId = this.account(token)?.id ?? null;
    this.#expect(visitor ?? token, { type: 'provider', accountId, link, ...request });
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
    // Other sites can send people here too. That must not use up what has been started.
    const expected = this.#answer(token, 'provider', (started) => started.state === state);
    if (!code) return this.#failed('no code');
    const subject = await google
      .subject(code, expected)
      .catch((error: unknown) => this.#failed(error));
    return this.#store.transaction(() => {
      this.#checkStillOpen(token);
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
      if (signIns.length > 0) {
        if (!expected.link) {
          throw new ServiceError('conflict', 'This Google account is not connected to yours');
        }
        this.checkConfirmed(token);
      }
      const id = current?.id ?? this.#service.createWebAccount(ip).id;
      this.#endOthersOnFirstSave(id);
      this.#store.addIdentity(google.name, subject, id, this.#now());
      return this.#open(token, id, { signedIn: true });
    });
  }

  // The API key, for scripts and agents

  hasKey(account: Account): boolean {
    return this.#store.hasKey(account.id);
  }

  createKey(token: string | undefined, { replace = false } = {}): string {
    return this.#store.transaction(() => {
      const account = this.#need(token);
      if (this.hasKey(account) && !replace) {
        throw new ServiceError('conflict', 'There is a key already. Revoke that one first');
      }
      this.checkConfirmed(token);
      if (replace) this.revokeKey(token);
      const { apiKey, keyHash } = newApiKey(this.keysOpenAccounts ? undefined : SCRIPT_KEY);
      this.#store.setKey(account.id, keyHash);
      return apiKey;
    });
  }

  /** A key opens accounts without a sign-in, so what it opened ends too. */
  revokeKey(token: string | undefined): void {
    this.#store.transaction(() => {
      const account = this.#need(token);
      this.#store.setKey(account.id, null);
      if (this.signIns(account).length === 0) {
        this.#store.deleteSessions(account.id, { except: hash(token ?? '') });
      }
    });
  }

  /** From here on only the sign-in counts, not who had the key or the cookie before. */
  #endOthersOnFirstSave(accountId: string): void {
    if (this.#store.signIns(accountId).length === 0) this.#store.deleteSessions(accountId);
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

  /**
   * Another tab may have got a new session while an answer was checked. The one from here would
   * replace it in the browser, and that can be the only way into an account.
   */
  #checkStillOpen(token: string | undefined): void {
    if (!this.#store.session(hash(token ?? ''), this.#now())) this.#failed('another session');
  }

  /** After someone has proved whose account it is. What this browser has so far comes along. */
  #enter(token: string | undefined, accountId: string): string {
    if (this.#store.isClosed(accountId)) this.#failed('the account is closed');
    const current = this.account(token);
    if (current && current.id !== accountId && this.signIns(current).length === 0) {
      this.#store.moveAccount(current.id, accountId, this.#now());
    }
    return this.#open(token, accountId, { signedIn: true });
  }

  #open(
    before: string | undefined,
    accountId: string | null,
    { expiresAt = this.#now() + SESSION_MS, signedIn = false } = {},
  ): string {
    if (before) this.#store.deleteSession(hash(before));
    const token = random();
    this.#store.addSession(hash(token), {
      ...{ accountId, expiresAt },
      signedInAt: signedIn ? this.#now() : null,
    });
    return token;
  }

  #visitor(token: string | undefined): string | undefined {
    const now = this.#now();
    if (token && this.#store.session(hash(token), now)?.accountId) return undefined;
    return this.#open(token, null, { expiresAt: now + CHALLENGE_MS });
  }

  #expect(token: string | undefined, challenge: Challenge): void {
    const expiresAt = this.#now() + CHALLENGE_MS;
    this.#store.setChallenge(hash(token ?? ''), JSON.stringify(challenge), expiresAt);
  }

  /** Whatever the answer turns out to be, there is no second one. */
  #answer<T extends Challenge['type']>(
    token: string | undefined,
    type: T,
    matches: (started: Challenge & { type: T }) => boolean = () => true,
  ) {
    const isWanted = (text: string) => {
      const started: Challenge = JSON.parse(text);
      return started.type === type && matches(started as Challenge & { type: T });
    };
    const text = this.#store.takeChallenge(hash(token ?? ''), this.#now(), isWanted);
    if (text === undefined) {
      throw new ServiceError('sign_in_failed', 'That took too long. Please try again');
    }
    return JSON.parse(text) as Challenge & { type: T };
  }
}

const random = () => randomBytes(32).toString('base64url');
