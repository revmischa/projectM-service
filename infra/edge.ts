import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECURITY_HEADERS } from './headers.ts';
import type { Release } from './release.ts';

/** CloudFront refuses functions that are larger. */
export const MAX_FUNCTION_BYTES = 10 * 1024;

const NOT_FOUND = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found</title>
<h1>Page not found</h1>
<p><a href="/">Go to Trackmelt</a></p>
</html>
`;

/** Before the first release there is nothing to show. */
const NOTHING: Pick<Release, 'files' | 'page' | 'lists' | 'backdrop' | 'presets' | 'samples'> = {
  ...{ files: [], page: '', lists: '', backdrop: '', presets: '', samples: {} },
};

function withConstants(file: string, constants: Record<string, unknown>): string {
  const code = readFileSync(join(import.meta.dirname, 'edge', file), 'utf8');
  const lines = Object.entries(constants).map(
    ([name, value]) => `const ${name} = ${JSON.stringify(value)};\n`,
  );
  const all = lines.join('') + code.replace(/^\/\/.*\n/gm, '');
  const size = Buffer.byteLength(all);
  if (size > MAX_FUNCTION_BYTES)
    throw new Error(`${file} has ${size} bytes, too many for CloudFront`);
  return all;
}

export function requestFunction(release?: Release): string {
  const { files, page, lists, backdrop, presets, samples } = release ?? NOTHING;
  return withConstants('request.js', {
    RELEASE: { files, page, lists, backdrop, presets, samples },
    HEADERS: SECURITY_HEADERS,
    NOT_FOUND,
  });
}

export const responseFunction = () => withConstants('response.js', { HEADERS: SECURITY_HEADERS });
