import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Role } from './watcher/decide.ts';

export interface ApiTarget {
  /** The site, without a slash at the end. */
  url: string;
  /** Where each function is, which only CloudFront may use. */
  urls: Record<Role, string>;
  commit: string;
  /** Of the watcher. */
  token: string;
  /** These answer 503, and nothing else can be seen of them. */
  off: readonly Role[];
}
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** For all of it together. A new function, CloudFront and the rights take a while to get everywhere. */
const LIMIT_MS = 5 * 60_000;
const healthSchema = z.object({ commit: z.string() });
const errorSchema = z.object({ error: z.object({ message: z.string() }) });

/** Everything that is wrong with the two functions behind the site, or nothing. */
export async function findApiProblems(
  { url, urls, commit, token, off }: ApiTarget,
  {
    fetcher = fetch,
    limitMs = LIMIT_MS,
    waitMs = 5000,
  }: Partial<{ fetcher: Fetch; limitMs: number; waitMs: number }> = {},
): Promise<string[]> {
  const end = Date.now() + limitMs;
  const ask = (address: string, init: RequestInit = {}) =>
    fetcher(address, { redirect: 'manual', signal: AbortSignal.timeout(35_000), ...init });
  const post = (path: string, headers: Record<string, string> = {}) =>
    ask(`${url}${path}`, {
      ...{ method: 'POST', body: '{}' },
      headers: { 'content-type': 'application/json', ...headers },
    });

  /** `find` says what is wrong, if anything. That may still become right. */
  const waitFor = async (find: () => Promise<string | null>): Promise<string[]> => {
    for (;;) {
      const problem = await find().catch((error: unknown) => String(error));
      if (problem === null) return [];
      if (Date.now() + waitMs >= end) return [problem];
      await sleep(waitMs);
    }
  };
  const expectStatus = (what: string, wanted: number, get: () => Promise<Response>) =>
    waitFor(async () => {
      const { status, body } = await get();
      await body?.cancel();
      return status === wanted ? null : `${what} answers ${status}, not ${wanted}`;
    });
  const messageOf = async (headers = {}) => {
    const response = await ask(`${url}/v1/account`, { headers });
    const { data } = errorSchema.safeParse(await response.json().catch(() => null));
    if (response.status === 401 && data) return data.error.message;
    throw new Error(`/v1/account answers ${response.status}, not 401`);
  };

  const pause = '/v1/back/pause';
  const missing = '/presets/000000000000/source.milk';
  const checks = [
    ...(off.includes('back')
      ? []
      : [
          waitFor(async () => {
            const response = await ask(`${url}/v1/back/health`);
            const { data } = healthSchema.safeParse(await response.json().catch(() => null));
            if (response.status !== 200)
              return `/v1/back/health answers ${response.status}, not 200`;
            return data?.commit === commit ? null : `The back is ${data?.commit}, not ${commit}`;
          }),
          // Without a time, this changes nothing. The service says so only to someone with the token, so a 401
          // means that the header got lost on the way.
          expectStatus(`${pause} with the token`, 400, () =>
            post(pause, { authorization: `Bearer ${token}` }),
          ),
          expectStatus(`${pause} without the token`, 401, () => post(pause)),
        ]),
    ...(off.includes('public')
      ? []
      : [
          expectStatus('/v1/offer', 200, () => ask(`${url}/v1/offer`)),
          expectStatus('/mcp without a key', 401, () => post('/mcp')),
          // The service says something else about a wrong key than about none.
          waitFor(async () => {
            const wrong = await messageOf({ authorization: 'Bearer made-up-key-of-a-deploy' });
            return wrong === (await messageOf()) ? "Visitors' keys don't get to the service" : null;
          }),
        ]),
    // The function at CloudFront lets any id through, so S3 answers. Without the right to list, that is a 403.
    expectStatus(missing, 404, () => ask(`${url}${missing}`)),
    ...(['public', 'back'] as const)
      .filter((role) => !off.includes(role))
      .map((role) =>
        expectStatus(`The ${role} function by itself`, 403, () => ask(`${urls[role]}/v1/offer`)),
      ),
  ];
  return (await Promise.all(checks)).flat();
}
