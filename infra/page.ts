import { createHash } from 'node:crypto';

/** Files by name, as they are in `public/`. */
export type PageFiles = Map<string, Buffer>;

const HASHED = /\.(?:js|css|woff2)$/;
/** Whole quoted names in our own code: "/app.js", './stage.js', url("/fonts/x.woff2"). */
const REFERENCE = /(["'])(\.?\/)([\w./-]+\.(?:js|css|woff2))\1/g;

const NO_API = { from: '<html lang="en">', to: '<html lang="en" data-soon>' };

/**
 * Puts a hash of the content into the names of scripts, styles and fonts, and into what refers to
 * them, so that browsers can keep them for good. The page itself keeps its name.
 */
export function withHashedNames(files: PageFiles): PageFiles {
  const names = new Map<string, string>();
  const done: PageFiles = new Map();
  const add = (name: string, parents: string[]): string => {
    const known = names.get(name);
    if (known) return known;
    if (parents.includes(name)) throw new Error(`${name} refers to itself`);
    let content = files.get(name);
    if (!content) throw new Error(`${parents.at(-1)} refers to ${name}, which doesn't exist`);
    if (/\.(?:js|css|html)$/.test(name) && !name.startsWith('vendor/')) {
      const text = content
        .toString('utf8')
        .replace(REFERENCE, (_, quote: string, start: string, target: string) => {
          const folder = name.includes('/') ? name.replace(/[^/]*$/, '') : '';
          const path = start === '/' ? target : folder + target;
          // Always from the top, since the names are only known there.
          return `${quote}/${add(path, [...parents, name])}${quote}`;
        });
      content = Buffer.from(text);
    }
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 10);
    const newName = HASHED.test(name) ? name.replace(/(\.\w+)$/, `-${hash}$1`) : name;
    names.set(name, newName);
    done.set(newName, content);
    return newName;
  };
  for (const name of files.keys()) add(name, []);
  return done;
}

/** Tells the page that there is no API behind it yet. */
export function withoutApi(html: string): string {
  if (!html.includes(NO_API.from)) throw new Error(`index.html has no ${NO_API.from}`);
  return html.replace(NO_API.from, NO_API.to);
}
