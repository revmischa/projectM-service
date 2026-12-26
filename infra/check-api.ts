import { setTimeout as sleep } from 'node:timers/promises';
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

/** Everything that is wrong with the two functions behind the site, or nothing. */
export async function findApiProblems(
  { url, urls, commit, token, off }: ApiTarget,
  {
    fetcher = fetch,
    tries = 30,
    waitMs = 10_000,
  }: Partial<{ fetcher: Fetch; tries: number; waitMs: number }> = {},
): Promise<string[]> {
  const problems: string[] = [];
  const ask = async (address: string, init: RequestInit = {}) =>
    fetcher(address, { redirect: 'manual', signal: AbortSignal.timeout(35_000), ...init });
  /** CloudFront and the rights take a while to get everywhere, so a wrong answer may still become right. */
  const expectSoon = async (what: string, wanted: number, get: () => Promise<Response>) => {
    let seen = '';
    for (let i = 0; i < tries; i++) {
      if (i > 0) await sleep(waitMs);
      try {
        const response = await get();
        if (response.status === wanted) return response;
        await response.body?.cancel();
        seen = String(response.status);
      } catch (error) {
        seen = String(error);
      }
    }
    problems.push(`${what} answers ${seen}, not ${wanted}`);
    return null;
  };
  const post = (path: string, headers: Record<string, string> = {}) =>
    ask(`${url}${path}`, {
      ...{ method: 'POST', body: '{}' },
      headers: { 'content-type': 'application/json', ...headers },
    });

  if (!off.includes('back')) {
    const healthPath = '/v1/back/health';
    const health = await expectSoon(healthPath, 200, () => ask(`${url}${healthPath}`));
    const running = health && ((await health.json()) as { commit?: string }).commit;
    if (health && running !== commit) problems.push(`The back is ${running}, not ${commit}`);
    if (health) {
      // Without a time, this changes nothing. The service says so only to someone with the token, so a 401 means
      // that CloudFront keeps the header to itself.
      const pause = '/v1/back/pause';
      const authorization = `Bearer ${token}`;
      await expectSoon(`${pause} with the token`, 400, () => post(pause, { authorization }));
      await expectSoon(`${pause} without the token`, 401, () => post(pause));
    }
  }
  if (!off.includes('public')) {
    const offer = '/v1/offer';
    if (await expectSoon(offer, 200, () => ask(`${url}${offer}`))) {
      await expectSoon('/mcp without a key', 401, () => post('/mcp'));
    }
  }
  // The function at CloudFront lets any id through, so S3 answers. Without the right to list, that is a 403.
  const missing = '/presets/000000000000/source.milk';
  await expectSoon(missing, 404, () => ask(`${url}${missing}`));
  for (const [role, direct] of Object.entries(urls)) {
    await expectSoon(`The ${role} function by itself`, 403, () => ask(`${direct}/v1/offer`));
  }
  return problems;
}
