import { createHash } from 'node:crypto';
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';

const TIMEOUT_MS = 10_000;

const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  jwks_uri: z.url(),
});
const tokenSchema = z.object({ id_token: z.string() });

export interface OpenIdOptions {
  /** What identities are stored under. */
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Has to be registered with the provider, letter by letter. */
  redirectUri: string;
}

/** Random values of one sign-in. The answer has to match them. */
export interface OpenIdRequest {
  state: string;
  nonce: string;
  verifier: string;
}

/** Signs people in with an OpenID Connect provider, and learns nothing but who they are there. */
export class OpenIdProvider {
  readonly name: string;
  readonly #options: OpenIdOptions;
  #found: Promise<z.infer<typeof discoverySchema> & { keys: JWTVerifyGetKey }> | undefined;

  constructor(options: OpenIdOptions) {
    this.name = options.name;
    this.#options = options;
  }

  /** The page where people sign in. */
  async signInUrl({ state, nonce, verifier }: OpenIdRequest): Promise<string> {
    const url = new URL((await this.#discover()).authorization_endpoint);
    const query = {
      response_type: 'code',
      client_id: this.#options.clientId,
      redirect_uri: this.#options.redirectUri,
      scope: 'openid',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...{ state, nonce },
    };
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url.href;
  }

  /** Trades the code for who it is. Throws if anything about it is wrong. */
  async subject(code: string, { nonce, verifier }: OpenIdRequest): Promise<string> {
    const { clientId, clientSecret, redirectUri } = this.#options;
    const { issuer, token_endpoint, keys } = await this.#discover();
    const answer = await getJson(token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        code,
      }),
    });
    const { payload } = await jwtVerify(tokenSchema.parse(answer).id_token, keys, {
      // Google may leave out the https://.
      issuer: [issuer, issuer.replace(/^https:\/\//, '')],
      audience: clientId,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'],
      clockTolerance: 60,
    });
    if (payload.nonce !== nonce) throw new Error('The ID token is for another sign-in');
    // Who asked for it, if it is meant for several.
    const { aud, azp = Array.isArray(aud) ? undefined : aud } = payload;
    if (azp !== clientId) throw new Error('The ID token was made for someone else');
    return z.string().min(1).parse(payload.sub);
  }

  /** Asked once, and again if that fails. */
  #discover() {
    this.#found ??= this.#fetchDiscovery().catch((error: unknown) => {
      this.#found = undefined;
      throw error;
    });
    return this.#found;
  }

  async #fetchDiscovery() {
    const { issuer } = this.#options;
    const found = discoverySchema.parse(
      await getJson(`${issuer}/.well-known/openid-configuration`),
    );
    if (found.issuer !== issuer) throw new Error(`${issuer} says that it is ${found.issuer}`);
    return { ...found, keys: createRemoteJWKSet(new URL(found.jwks_uri)) };
  }
}

async function getJson(url: string, init: RequestInit = {}): Promise<unknown> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetch(url, { ...init, signal, redirect: 'error' });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}
