import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECURITY_HEADERS } from './headers.ts';
import type { Release } from './release.ts';

/** CloudFront refuses functions that are larger. */
export const MAX_FUNCTION_BYTES = 10 * 1024;

/**
 * How much of a visual's id the function knows. All the songs use hundreds of visuals, and their
 * whole ids don't fit. Another id that starts the same gets its 404 from S3.
 */
const SOURCE_ID_LENGTH = 4;

const NOT_FOUND = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found</title>
<h1>Page not found</h1>
<p><a href="/">Go to Trackmelt</a></p>
</html>
`;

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

export function requestFunction(release: Release): string {
  const { index: _, loops, sources, hasAllPresets, presetCount: __, ...rest } = release;
  // Not even that fits for all visuals. Then it lets any id through, and S3 answers for those that don't exist.
  const idLength = hasAllPresets ? 0 : SOURCE_ID_LENGTH;
  return withConstants('request.js', {
    // Ids all have the same length, and as one text they take less room than as a list.
    RELEASE: {
      ...rest,
      loops: loops.join(' '),
      sources: sources.map((id) => id.slice(0, idLength)).join(' '),
    },
    SOURCE_ID_LENGTH: idLength,
    HEADERS: SECURITY_HEADERS,
    NOT_FOUND,
  });
}

/** Lets a link to a video be read, and a link for an upload send one file. */
export const customerFunction = () => withConstants('customer.js', {});

/** Says what a video is called. */
export const nameFunction = () => withConstants('name.js', {});

export const responseFunction = () => withConstants('response.js', { HEADERS: SECURITY_HEADERS });
