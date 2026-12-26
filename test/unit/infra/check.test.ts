import { expect, it } from 'vitest';
import { findProblems, waitForRelease } from '../../../infra/check.ts';
import { LOOP, serve, smallSite } from './cloudfront.ts';

const { release, files } = smallSite();
const target = { url: 'https://site.test', domain: null, release };
const good = serve(release, files);
type Fetch = typeof good;

/** The same site, with other headers for some addresses. */
const changed =
  (part: string, headers: Record<string, string | null>): Fetch =>
  async (url, init) => {
    const response = await good(url, init);
    if (!url.includes(part)) return response;
    const all = new Headers(response.headers);
    for (const [name, value] of Object.entries(headers)) {
      if (value === null) all.delete(name);
      else all.set(name, value);
    }
    return new Response(response.body, { status: response.status, headers: all });
  };
const without = (part: string) =>
  serve(release, new Map([...files].filter(([name]) => !name.includes(part))));

it('is happy with a site that works', async () => {
  expect(await findProblems(target, good)).toEqual([]);
  expect(await findProblems({ ...target, domain: 'site.test' }, good)).toEqual([]);
  const empty = smallSite({ songs: [] });
  const site = serve(empty.release, empty.files);
  expect(await findProblems({ ...target, release: empty.release }, site)).toEqual([]);
});

it('knows whether the page may send songs somewhere', async () => {
  const fileOrigins = ['https://songs.test'];
  const site = serve(release, files, fileOrigins);
  expect(await findProblems({ ...target, fileOrigins }, site)).toEqual([]);
  const problems = await findProblems(target, site);
  expect(problems[0]).toContain("connect-src 'self' https://songs.test");
});

it.each([
  ['a script as text', changed('/app-', { 'content-type': 'text/plain' }), 'text/plain'],
  [
    'no policy',
    changed('/icon', { 'content-security-policy': null }),
    'content-security-policy: null',
  ],
  ['no compression', changed('test/', { 'content-encoding': null }), '/ is not compressed'],
  ['a player without ranges', changed('.mp4', { 'content-range': null }), 'content-range: '],
  ['a loop that is gone', without(`${LOOP}.mp4`), `/backdrop/${LOOP}.mp4 answers 404`],
  ['a song that is gone', without('a.mp3'), '/samples/a.mp3 answers 404'],
  ['a stream that is gone', without('a-1f-1080.mp4'), '/samples/a-1f-1080.mp4 answers 404'],
  ['a stream without its list', without('1080.m3u8'), '/samples/a-1f-1080.m3u8 is no playlist'],
  ['a list for HEVC that is gone', without('-hevc.m3u8'), '/samples/a-1f-hevc.m3u8 answers 404'],
  ['a source that is gone', without('source.milk'), 'source.milk answers 404'],
])('notices %s', async (_, site, problem) => {
  expect((await findProblems(target, site)).join('\n')).toContain(problem);
});

it('notices what is served although no list has it', async () => {
  const site: Fetch = async (url, init) =>
    url.includes('not-listed') ? new Response('') : good(url, init);
  expect((await findProblems(target, site)).join('\n')).toContain('not-listed.mp4 answers 200');
});

it('notices a www and http that lead nowhere', async () => {
  const site: Fetch = async (url, init) =>
    /www|http:/.test(url) ? new Response('') : good(url, init);
  const problems = await findProblems({ ...target, domain: 'site.test' }, site);
  expect(problems).toEqual(['www goes to null', 'http answers 200']);
});

it('notices another release, even with the same page', async () => {
  const newer = { ...target, release: smallSite({ songs: ['a', 'b'] }).release };
  expect((await findProblems(newer, good)).join('\n')).toContain('from another release');
  expect(await waitForRelease(newer, { fetcher: good, tries: 2, waitMs: 1 })).toBe(false);
  expect(await waitForRelease(target, { fetcher: good })).toBe(true);
});
