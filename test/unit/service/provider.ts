import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { OpenIdProvider } from '../../../src/service/openid.ts';

/** An OpenID Connect provider on this machine, where everyone is signed in as `subject`. */
export async function fakeProvider(redirectUri: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const codes = new Map<string, Record<string, string | undefined>>();
  const it = {
    subject: 'someone',
    /** The answer to a code waits for this. */
    answers: Promise.resolve() as Promise<unknown>,
    /** Changes what is in the ID token. */
    claims: {} as Record<string, unknown>,
    wrongKey: false,
    asked: [] as Record<string, string | undefined>[],
  };
  const app = new Hono()
    .get('/.well-known/openid-configuration', (c) =>
      c.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/keys`,
      }),
    )
    .get('/keys', async (c) =>
      c.json({ keys: [{ ...(await exportJWK(publicKey)), kid: '1', alg: 'RS256' }] }),
    )
    .get('/authorize', (c) => {
      const query = c.req.query();
      const code = randomUUID();
      codes.set(code, query);
      it.asked.push(query);
      const back = new URL(query.redirect_uri ?? '');
      back.search = new URLSearchParams({ state: query.state ?? '', code }).toString();
      return c.redirect(back.href);
    })
    .post('/token', async (c) => {
      await it.answers;
      const body = Object.fromEntries(new URLSearchParams(await c.req.text()));
      const asked = codes.get(body.code ?? '');
      codes.delete(body.code ?? '');
      const verifier = createHash('sha256')
        .update(body.code_verifier ?? '')
        .digest('base64url');
      const matches =
        asked?.code_challenge === verifier &&
        asked.redirect_uri === body.redirect_uri &&
        body.client_secret === 'secret';
      if (!asked || !matches) return c.json({ error: 'invalid_grant' }, 400);
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        ...{ iss: issuer, aud: asked.client_id ?? '', sub: it.subject, nonce: asked.nonce },
        ...{ iat: now, exp: now + 3600, ...it.claims },
      };
      const key = it.wrongKey ? other.privateKey : privateKey;
      const token = new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: '1' });
      return c.json({ id_token: await token.sign(key) });
    });
  let server: ReturnType<typeof serve> | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) =>
      resolve(info.port),
    );
  });
  const issuer = `http://127.0.0.1:${port}`;
  const client = { clientId: 'client', clientSecret: 'secret', redirectUri };
  return Object.assign(it, {
    google: new OpenIdProvider({ name: 'google', issuer, ...client }),
    close: () => new Promise((done) => server?.close(done)),
  });
}
