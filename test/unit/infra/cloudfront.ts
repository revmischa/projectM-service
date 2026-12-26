import { parse } from 'acorn';
import { requestFunction, responseFunction } from '../../../infra/edge.ts';
import { contentType, SECURITY_HEADERS } from '../../../infra/headers.ts';
import {
  createRelease,
  foldersOf,
  hashTexts,
  type Release,
  sha256,
} from '../../../infra/release.ts';

/**
 * Everything that our functions may consist of. It is what CloudFront lists for its runtime 2.0,
 * and leaves out what that doesn't list, such as destructuring, spreading and `for (… of …)`:
 * https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html
 */
const SYNTAX = new Set([
  ...['Program', 'VariableDeclaration', 'VariableDeclarator', 'FunctionDeclaration'],
  ...['BlockStatement', 'ReturnStatement', 'IfStatement', 'ForInStatement', 'ExpressionStatement'],
  ...['Identifier', 'Literal', 'TemplateLiteral', 'TemplateElement'],
  ...['ObjectExpression', 'ArrayExpression', 'Property', 'MemberExpression', 'CallExpression'],
  ...['AssignmentExpression', 'BinaryExpression', 'LogicalExpression', 'ConditionalExpression'],
  ...['UnaryExpression'],
]);
/** On texts, lists and regular expressions. */
const METHODS = ['startsWith', 'includes', 'slice', 'exec', 'test'];

interface Node {
  type: string;
  [name: string]: unknown;
}
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && 'type' in value;

/** What a function has in it that CloudFront may not run. */
export function findUnsupported(code: string): string[] {
  const found: string[] = [];
  const look = (node: Node) => {
    if (!SYNTAX.has(node.type)) found.push(node.type);
    if (node.type === 'FunctionDeclaration' && (node.async || node.generator)) found.push('async');
    if (node.type === 'CallExpression' && isNode(node.callee) && isNode(node.callee.property)) {
      const name = String(node.callee.property.name);
      if (!METHODS.includes(name)) found.push(`${name}()`);
    }
    // Of what came after ES 5.1, only named groups are listed.
    if (isNode(node.regex) || (node.regex && typeof node.regex === 'object')) {
      const { pattern, flags } = node.regex as unknown as { pattern: string; flags: string };
      if (/\(\?<[=!]|\\[pP]\{/.test(pattern) || /[^gim]/.test(flags)) found.push(`/${pattern}/`);
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) look(child);
    }
  };
  look(parse(code, { ecmaVersion: 2021, sourceType: 'script' }) as unknown as Node);
  return found;
}

export interface Answer {
  uri?: string;
  statusCode?: number;
  headers: Record<string, { value: string }>;
  body?: { data: string };
}

/** Functions run in strict mode there. */
export const load = (code: string) =>
  new Function(`'use strict';\n${code}\nreturn handler;`)() as (event: unknown) => Answer;

const html = '<!doctype html>';
const script = 'start();';
const page = {
  'index.html': html,
  [`app-${sha256(script).slice(0, 10)}.js`]: script,
  'icon.svg': '<svg/>',
};
export const LOOP = '83b798ff4cc9';
const LARGE = 'x'.repeat(5000);

/** A release of a small site, and its files by their place in the bucket. */
export function smallSite({ loops = [LOOP], songs = ['a'], text = '' } = {}) {
  const lists = {
    'backdrop/index.json': JSON.stringify(loops.map((id) => ({ id, name: id }))),
    'samples/index.json': JSON.stringify({
      samples: songs.map((id) => ({ id, video: `${id}-1f`, presets: [{ id: LOOP }] })),
    }),
  };
  const backdrop = Object.fromEntries(
    loops.flatMap((id) => ['jpg', 'mp4', 'milk'].map((type) => [`${id}.${type}`, LARGE])),
  );
  const ofSong = (id: string): Record<string, string> => ({
    [`${id}.jpg`]: LARGE,
    [`${id}.mp3`]: LARGE,
    [`${id}-1f.m3u8`]: `#EXTM3U\n${id}-1f-1080.m3u8\n`,
    [`${id}-1f-hevc.m3u8`]: `#EXTM3U\n${id}-1f-1080.m3u8\n`,
    [`${id}-1f-1080.m3u8`]: `#EXT-X-MAP:URI="${id}-1f-1080.mp4"\n`,
    [`${id}-1f-1080.mp4`]: LARGE,
  });
  const sources: Record<string, string> =
    songs.length > 0 ? { [`${LOOP}/source.milk`]: LARGE } : {};
  const ownPage = { ...page, 'index.html': html + text };
  const release = createRelease({
    index: sha256(ownPage['index.html']),
    files: Object.keys(ownPage).map((name) => `/${name}`),
    page: hashTexts(ownPage),
    lists: hashTexts(lists),
    backdrop: hashTexts(backdrop),
    loops,
    presets: hashTexts(sources),
    sources: songs.length > 0 ? [LOOP] : [],
    samples: Object.fromEntries(
      songs.map((id) => [id, { version: hashTexts(ofSong(id)), video: `${id}-1f` }]),
    ),
    streams: songs.length > 0 ? ['-1080.m3u8', '-1080.mp4', '-hevc.m3u8', '.m3u8'] : [],
  });
  const sets = [ownPage, lists, backdrop, sources, ...songs.map(ofSong)];
  const files = new Map(
    foldersOf(release).flatMap((folder, i) =>
      Object.entries(sets[i] ?? {}).map(([name, content]) => [`${folder}/${name}`, content]),
    ),
  );
  return { release, files };
}

const flat = (headers: Answer['headers']) =>
  Object.fromEntries(Object.entries(headers).map(([name, { value }]) => [name, value]));

/** Answers like CloudFront with our two functions and a bucket. */
export function serve(
  release: Release,
  files: ReadonlyMap<string, string>,
  fileOrigins: string[] = [],
) {
  const codes = [requestFunction(release), responseFunction(fileOrigins)];
  const [onRequest, onResponse] = codes.map(load);
  return async (address: string, init?: RequestInit): Promise<Response> => {
    const { protocol, hostname, pathname } = new URL(address);
    if (protocol === 'http:') return new Response(null, { status: 301 });
    const event = { request: { uri: pathname, headers: { host: { value: hostname } } } };
    const asked = onRequest?.(event);
    if (asked?.statusCode) {
      const { statusCode: status, headers } = asked;
      return new Response(asked.body?.data, { status, headers: flat(headers) });
    }
    const uri = asked?.uri ?? '';
    const file = files.get(uri.slice(1));
    if (file === undefined) return new Response('', { status: 404, headers: SECURITY_HEADERS });
    const { headers = {} } = onResponse?.({ request: { uri }, response: { headers: {} } }) ?? {};
    const all = { ...flat(headers), 'content-type': contentType(uri), 'content-encoding': 'br' };
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range') ?? '');
    if (!range) return new Response(file, { headers: all });
    const part = file.slice(Number(range[1]), Number(range[2]) + 1);
    const sent = `bytes ${range[1]}-${range[2]}/${file.length}`;
    return new Response(part, { status: 206, headers: { ...all, 'content-range': sent } });
  };
}
