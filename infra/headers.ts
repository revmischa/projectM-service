/**
 * What the service sends with every answer, see `secureHeaders` in `src/api/app.ts`. A test compares
 * the two. Songs are sent to the site's own address.
 */
export const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; media-src 'self' blob:; frame-ancestors 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'origin-agent-cluster': '?1',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=15552000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-dns-prefetch-control': 'off',
  'x-download-options': 'noopen',
  'x-frame-options': 'SAMEORIGIN',
  'x-permitted-cross-domain-policies': 'none',
  'x-xss-protection': '0',
};

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  milk: 'text/plain; charset=utf-8',
  woff2: 'font/woff2',
  jpg: 'image/jpeg',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  m3u8: 'application/vnd.apple.mpegurl',
};

export function contentType(name: string): string {
  const type = TYPES[name.split('.').at(-1) ?? ''];
  if (!type) throw new Error(`No content type for ${name}`);
  return type;
}
