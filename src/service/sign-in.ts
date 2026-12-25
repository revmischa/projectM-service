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
import type { Log } from '../log.ts';
import { ServiceError } from './errors.ts';
import { limitsFor } from './network.ts';
import type { OpenIdProvider, OpenIdRequest } from './openid.ts';
import { hash, newApiKey, type RenderService } from './service.ts';
import { type Account, lockOf, type SignInMethod, type Store } from './store.ts';
import { SIGN_INS_PER_MINUTE } from './tiers.ts';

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
  log?: Log;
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

  async account(token: string | undefined): Promise<Account | undefined> {
    const session = token ? await this.#store.session(hash(token), this.#now()) : undefined;
    if (!session?.accountId || (await this.#store.isClosed(session.accountId))) return undefined;
    return this.#store.account(session.accountId);
  }

  /** Returns whether it lasts longer now, which happens once a day. */
  async renew(token: string): Promise<boolean> {
    const session = await this.#store.session(hash(token), this.#now());
    const expiresAt = this.#now() + SESSION_MS;
    if (!session?.accountId || session.expiresAt > expiresAt - DAY_MS) return false;
    await this.#store.renewSession(hash(token), expiresAt);
    return true;
  }

  /** Makes an account that only this browser can use, unless it has one already. */
  async start(token: string | undefined, ip: string): Promise<string | undefined> {
    const started = await this.#store.transaction(async () => {
      if (await this.account(token)) return undefined;
      const account = await this.#service.createWebAccount(ip);
      return { account, token: await this.#open(token, account.id) };
    });
    if (started) this.#service.logNewAccount(started.account);
    return started?.token;
  }

  /** Whether this browser is in the account that gets what someone bought, which may have moved. */
  async hasAccount(token: string | undefined, id: string): Promise<boolean> {
    return (await this.account(token))?.id === (await this.#store.currentAccount(id));
  }

  /**
   * The API keys that the website used to keep, or that someone wrote down. The first one opens its
   * account if there is none in this browser. Moving the others into that one makes their keys
   * useless and leaves their free credits behind, so it only happens when someone asks for it.
   * Lists count the keys from 0.
   */
  async exchangeKeys(token: string | undefined, keys: string[], { move = false } = {}) {
    return this.#store.transaction(async () => {
      const all: (string | undefined)[] = [];
      for (const key of keys) all.push((await this.#store.accountByKeyHash(hash(key)))?.id);
      const isForScripts = (i: number) =>
        all[i] !== undefined && Boolean(keys[i]?.startsWith(`${SCRIPT_KEY}_`));
      const accounts = all.filter((_, i) => !isForScripts(i));
      const known = [...new Set(accounts.filter((id) => id !== undefined))];
      await this.#lock(...known);
      const saved = new Set<string>();
      for (const id of known) {
        if ((await this.#store.signIns(id)).length > 0) saved.add(id);
      }
      const current = (await this.account(token))?.id;
      // A key doesn't open an account that has a sign-in, or it would be a second one.
      const open = known.filter((id) => !saved.has(id));
      const target = current ?? open[0];
      const others = open.filter((id) => id !== target);
      if (target && move) {
        for (const id of others) await this.#store.moveAccount(id, target, this.#now());
      }
      // The answer to an earlier try may have been lost.
      const movedHere = new Set<string>();
      for (const key of keys) {
        if (target && (await this.#store.movedByKeyHash(hash(key))) === target) movedHere.add(key);
      }
      const indexes = (matches: (id: string | undefined) => boolean) =>
        all.flatMap((id, i) => (matches(id) && !isForScripts(i) ? [i] : []));
      return {
        token: target && !current ? await this.#open(token, target) : undefined,
        /** The account that this opened, if the browser had none. */
        opened: target && !current ? target : null,
        /** Which of the keys nobody knows. */
        unknown: indexes((id) => id === undefined).filter((i) => !movedHere.has(keys[i] ?? '')),
        /** Which ones lead to accounts that could be moved into this one. */
        others: move ? [] : indexes((id) => id !== undefined && others.includes(id)),
        /** Which ones belong to accounts that have a sign-in, so that is the way in. */
        needsSignIn: indexes((id) => id !== undefined && id !== target && saved.has(id)),
        forScripts: all.flatMap((_, i) => (isForScripts(i) ? [i] : [])),
      };
    });
  }

  async signOut(token: string | undefined, { everywhere = false } = {}): Promise<void> {
    await this.#store.transaction(async () => {
      const account = await this.account(token);
      if (account && (await this.signIns(account)).length === 0) {
        const message = 'There is no way back into this account yet. Save it first, or delete it';
        throw new ServiceError('conflict', message);
      }
      if (account && everywhere) await this.#store.deleteSessions(account.id);
      if (token) await this.#store.deleteSession(hash(token));
    });
  }

  // Ways to sign in

  /** Throws if this address tries too often. */
  async countTry(ip: string): Promise<void> {
    const minute = Math.floor(this.#now() / MINUTE_MS);
    for (const { network, limit } of limitsFor(ip, SIGN_INS_PER_MINUTE)) {
      if ((await this.#store.countRequest(`sign-in ${network}`, minute)) > limit) {
        throw new ServiceError('rate_limited', 'Too many requests. Wait a minute');
      }
    }
  }

  async signIns(account: Account): Promise<SignInMethod[]> {
    return this.#store.signIns(account.id);
  }

  /**
   * Before changes to a saved account that can't be undone, or that would let someone else in later.
   * Having the session isn't enough for those.
   */
  async checkConfirmed(token: string | undefined): Promise<void> {
    if ((await this.signIns(await this.#need(token))).length === 0) return;
    const signedInAt = (await this.#store.session(hash(token ?? ''), this.#now()))?.signedInAt ?? 0;
    if (signedInAt >= this.#now() - CONFIRMED_MS) return;
    throw new ServiceError('confirm_first', 'Sign in again first, to show that it is you');
  }

  /** Also ends the sessions in other browsers, since a lost device may be the reason. */
  async remove(
    token: string | undefined,
    { provider, id }: { provider: string; id: string },
  ): Promise<void> {
    const accountId = await this.#store.transaction(async () => {
      await this.checkConfirmed(token);
      const account = await this.#need(token);
      await this.#lock(account.id);
      const signIns = await this.signIns(account);
      if (!signIns.some((signIn) => signIn.provider === provider && signIn.id === id)) {
        throw new ServiceError('not_found', 'There is no such way to sign in');
      }
      if (signIns.length === 1) {
        const message = 'This is the only way into your account. Add another one first';
        throw new ServiceError('conflict', message);
      }
      await this.#store.removeSignIn(account.id, { provider, id });
      await this.#store.deleteSessions(account.id, { except: hash(token ?? '') });
      return account.id;
    });
    this.#log('sign-in removed', { accountId, provider });
  }

  async startPasskey(token: string | undefined) {
    await this.checkConfirmed(token);
    const account = await this.#need(token);
    const today = new Date(this.#now()).toISOString().slice(0, 10);
    const options = await generateRegistrationOptions({
      rpName: 'Trackmelt',
      rpID: this.#rpId,
      // Tells several accounts apart in the browser's list. We don't know who it is.
      userName: `My videos, ${today}`,
      userID: new Uint8Array(Buffer.from(account.id)),
      excludeCredentials: (await this.signIns(account))
        .filter(({ provider }) => provider === 'passkey')
        .map(({ id }) => ({ id })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: ALGORITHMS,
    });
    const { challenge } = options;
    await this.#expect(token, { type: 'save', accountId: account.id, challenge });
    return options;
  }

  async addPasskey(token: string | undefined, response: RegistrationResponseJSON): Promise<string> {
    const { accountId, challenge } = await this.#answer(token, 'save');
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
    const opened = await this.#store.transaction(async () => {
      await this.#lock(accountId);
      // Something else may have happened to the account while this was checked.
      if ((await this.#need(token)).id !== accountId) this.#failed('another account');
      await this.checkConfirmed(token);
      await this.#endOthersOnFirstSave(accountId);
      const passkey = { id, accountId, publicKey, counter, transports };
      if (!(await this.#store.addPasskey(passkey, this.#now()))) {
        throw new ServiceError('conflict', 'This passkey is in use already');
      }
      // Whoever knew the token from before doesn't get into the saved account.
      return this.#open(token, accountId, { signedIn: true });
    });
    this.#log('sign-in added', { accountId, provider: 'passkey' });
    return opened;
  }

  /** Opens a session without an account for those who have none, to remember the challenge. */
  async startSignIn(token: string | undefined) {
    const options = await generateAuthenticationOptions({
      rpID: this.#rpId,
      userVerification: 'required',
    });
    const visitor = await this.#visitor(token);
    await this.#expect(visitor ?? token, { type: 'sign-in', challenge: options.challenge });
    return { options, token: visitor };
  }

  async signIn(token: string | undefined, response: AuthenticationResponseJSON): Promise<string> {
    const { challenge } = await this.#answer(token, 'sign-in');
    const passkey = await this.#store.passkey(response.id);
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
    const opened = await this.#store.transaction(async () => {
      await this.#checkStillOpen(token);
      if (!(await this.#store.countPasskey(passkey.id, authenticationInfo.newCounter))) {
        this.#failed('the passkey was removed');
      }
      return this.#enter(token, accountId);
    });
    this.#log('signed in', { accountId, provider: 'passkey' });
    return opened;
  }

  /** With `link`, a saved account gets another way in. Otherwise only an account without any does. */
  async startGoogle(token: string | undefined, { link = false } = {}) {
    if (link) await this.checkConfirmed(token);
    const request = { state: random(), nonce: random(), verifier: random() };
    const url = await this.#google()
      .signInUrl(request)
      .catch((error: unknown) => this.#failed(error));
    const visitor = await this.#visitor(token);
    const accountId = (await this.account(token))?.id ?? null;
    await this.#expect(visitor ?? token, { type: 'provider', accountId, link, ...request });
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
    const expected = await this.#answer(token, 'provider', (started) => started.state === state);
    if (!code) return this.#failed('no code');
    const subject = await google
      .subject(code, expected)
      .catch((error: unknown) => this.#failed(error));
    const done = await this.#store.transaction(async () => {
      // Another browser may be the first to sign in with it at the same time.
      await this.#store.lock([lockOf.identity(google.name, hash(subject))], this.#now());
      await this.#checkStillOpen(token);
      const owner = await this.#store.identityOwner(google.name, subject);
      const current = await this.account(token);
      // Another tab may have signed in while we asked Google.
      if ((current?.id ?? null) !== expected.accountId) this.#failed('another account');
      const signIns = current ? await this.signIns(current) : [];
      if (owner) {
        if (signIns.length > 0 && owner !== current?.id) {
          const message = 'This Google account belongs to another account here';
          throw new ServiceError('conflict', message);
        }
        return { event: 'signed in', accountId: owner, token: await this.#enter(token, owner) };
      }
      if (signIns.some(({ provider }) => provider === google.name)) {
        throw new ServiceError('conflict', 'Another Google account is connected already');
      }
      if (signIns.length > 0) {
        if (!expected.link) {
          throw new ServiceError('conflict', 'This Google account is not connected to yours');
        }
        await this.checkConfirmed(token);
      }
      const account = current ?? (await this.#service.createWebAccount(ip));
      const { id } = account;
      await this.#lock(id);
      await this.#endOthersOnFirstSave(id);
      await this.#store.addIdentity(google.name, subject, id, this.#now());
      const opened = await this.#open(token, id, { signedIn: true });
      const made = current ? undefined : account;
      return { event: 'sign-in added', accountId: id, token: opened, made };
    });
    if (done.made) this.#service.logNewAccount(done.made);
    this.#log(done.event, { accountId: done.accountId, provider: google.name });
    return done.token;
  }

  // The API key, for scripts and agents

  async hasKey(account: Account): Promise<boolean> {
    return this.#store.hasKey(account.id);
  }

  async createKey(token: string | undefined, { replace = false } = {}): Promise<string> {
    const made = await this.#store.transaction(async () => {
      const account = await this.#need(token);
      await this.#lock(account.id);
      if ((await this.hasKey(account)) && !replace) {
        throw new ServiceError('conflict', 'There is a key already. Revoke that one first');
      }
      await this.checkConfirmed(token);
      if (replace) await this.#deleteKey(token);
      const { apiKey, keyHash } = newApiKey(this.keysOpenAccounts ? undefined : SCRIPT_KEY);
      await this.#store.setKey(account.id, keyHash);
      return { accountId: account.id, apiKey };
    });
    this.#log('key made', { accountId: made.accountId, replaced: replace });
    return made.apiKey;
  }

  /** A key opens accounts without a sign-in, so what it opened ends too. */
  async revokeKey(token: string | undefined): Promise<void> {
    this.#log('key deleted', { accountId: await this.#deleteKey(token) });
  }

  async #deleteKey(token: string | undefined): Promise<string> {
    return this.#store.transaction(async () => {
      const account = await this.#need(token);
      await this.#lock(account.id);
      await this.#store.setKey(account.id, null);
      if ((await this.signIns(account)).length === 0) {
        await this.#store.deleteSessions(account.id, { except: hash(token ?? '') });
      }
      return account.id;
    });
  }

  /** From here on only the sign-in counts, not who had the key or the cookie before. */
  async #endOthersOnFirstSave(accountId: string): Promise<void> {
    if ((await this.#store.signIns(accountId)).length > 0) return;
    await this.#store.deleteSessions(accountId);
  }

  /** Before going by the ways into an account, or adding a session to it. */
  async #lock(...accountIds: string[]): Promise<void> {
    await this.#store.lock(accountIds.map(lockOf.account), this.#now());
  }

  async #need(token: string | undefined): Promise<Account> {
    const account = await this.account(token);
    if (!account) throw new ServiceError('unauthorized', 'You are not signed in');
    return account;
  }

  #google(): OpenIdProvider {
    if (!this.google) throw new ServiceError('not_found', 'Google is not set up here');
    return this.google;
  }

  /** What went wrong is only for the log. */
  #failed(reason: unknown): never {
    // Libraries quote what they got, which can be a challenge or anything that someone sent.
    const text = String(reason).replace(/".*"/s, '…').slice(0, 200);
    this.#log('sign-in failed', { reason: text });
    throw new ServiceError('sign_in_failed', 'That did not work. Please try again');
  }

  /**
   * Another tab may have got a new session while an answer was checked. The one from here would
   * replace it in the browser, and that can be the only way into an account.
   */
  async #checkStillOpen(token: string | undefined): Promise<void> {
    const session = await this.#store.session(hash(token ?? ''), this.#now());
    if (!session) this.#failed('another session');
  }

  /** After someone has proved whose account it is. What this browser has so far comes along. */
  async #enter(token: string | undefined, accountId: string): Promise<string> {
    const current = await this.account(token);
    await this.#lock(accountId, ...(current ? [current.id] : []));
    if (await this.#store.isClosed(accountId)) this.#failed('the account is closed');
    if (current && current.id !== accountId && (await this.signIns(current)).length === 0) {
      await this.#store.moveAccount(current.id, accountId, this.#now());
    }
    return this.#open(token, accountId, { signedIn: true });
  }

  async #open(
    before: string | undefined,
    accountId: string | null,
    { expiresAt = this.#now() + SESSION_MS, signedIn = false } = {},
  ): Promise<string> {
    if (before) await this.#store.deleteSession(hash(before));
    const token = random();
    await this.#store.addSession(hash(token), {
      ...{ accountId, expiresAt },
      signedInAt: signedIn ? this.#now() : null,
    });
    return token;
  }

  async #visitor(token: string | undefined): Promise<string | undefined> {
    const now = this.#now();
    return this.#store.transaction(async () => {
      if (token && (await this.#store.session(hash(token), now))?.accountId) return undefined;
      return this.#open(token, null, { expiresAt: now + CHALLENGE_MS });
    });
  }

  async #expect(token: string | undefined, challenge: Challenge): Promise<void> {
    const expiresAt = this.#now() + CHALLENGE_MS;
    await this.#store.setChallenge(hash(token ?? ''), JSON.stringify(challenge), expiresAt);
  }

  /** Whatever the answer turns out to be, there is no second one. */
  async #answer<T extends Challenge['type']>(
    token: string | undefined,
    type: T,
    matches: (started: Challenge & { type: T }) => boolean = () => true,
  ) {
    const isWanted = (text: string) => {
      const started: Challenge = JSON.parse(text);
      return started.type === type && matches(started as Challenge & { type: T });
    };
    const text = await this.#store.takeChallenge(hash(token ?? ''), this.#now(), isWanted);
    if (text === undefined) {
      throw new ServiceError('sign_in_failed', 'That took too long. Please try again');
    }
    return JSON.parse(text) as Challenge & { type: T };
  }
}

const random = () => randomBytes(32).toString('base64url');
