/** What stays of the top of a mail. Everything else is about its way here, or signed by a server before us. */
const KEPT = /^(subject|date|mime-version|content-[\w-]+|in-reply-to|references|auto-submitted)$/;
/** Longer than any real field with an address. */
const MOST_CHARACTERS = 2000;
/** Far more than a mail needs. Reading fields without end would use up the memory. */
const MOST_TOP_BYTES = 256 * 1024;
/** All that an address may have without quotes, and nothing before or after it. */
const ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i;

/** One character for each byte, so that nothing of a mail changes on the way. */
const BYTES = 'latin1';

/**
 * The one address in a field, or null. A stranger wrote it, and an answer goes there, so anything unclear is null: a
 * part of an address would be somebody else's.
 */
export function addressIn(field: string): string | null {
  if (field.length > MOST_CHARACTERS) return null;
  // The name can have a false address in it.
  const text = field.replaceAll(/"(?:[^"\\]|\\[\s\S])*"/g, ' ');
  const inBrackets = [...text.matchAll(/<([^<>]*)>/g)].map(([, inside = '']) => inside);
  if (inBrackets.length > 1) return null;
  const address = (inBrackets[0] ?? text).trim();
  return ADDRESS.test(address) ? address : null;
}

/** Without line ends of its own. Some programs take each half of one for a whole, and would see another field. */
const cleanValue = (value: string) =>
  value
    .replaceAll(/\r?\n(?=[ \t])/g, '\n')
    .replaceAll(/[\r\0]/g, ' ')
    .trim()
    .replaceAll('\n', '\r\n');

/** The fields at the top, each with the lines that it goes on in, and where they end. Null if they don't. */
function readTop(mail: Buffer) {
  const start = mail.subarray(0, MOST_TOP_BYTES).toString(BYTES);
  const end = /\r?\n\r?\n/.exec(start);
  if (!end && mail.length > MOST_TOP_BYTES) return null;
  const fields = new Map<string, string>();
  for (const field of start.slice(0, end?.index).split(/\r?\n(?![ \t])/)) {
    const [, name, value] = /^([!-9;-~]+)[ \t]*:([\s\S]*)$/.exec(field) ?? [];
    // Two of the same are against the rules, and AWS refuses them.
    if (name && value !== undefined && !fields.has(name.toLowerCase())) {
      fields.set(name.toLowerCase(), cleanValue(value));
    }
  }
  return { fields, bodyAt: end ? end.index + end[0].length : mail.length };
}

export interface Way {
  /** Our address, which it comes from now. */
  contact: string;
  /** Who gets it. */
  to: string;
  /** Whether it surely isn't from the domain that it says. Nobody can see that later, since we sign it. */
  isForged: boolean;
}

/**
 * The same mail, now from `contact`. AWS sends nothing in the name of a domain that isn't ours, and other servers would
 * take it for a fake. An answer goes to who wrote it. Null if its top is too long.
 */
export function rewriteMail(mail: Uint8Array, { contact, to, isForged }: Way): Uint8Array | null {
  const bytes = Buffer.from(mail.buffer, mail.byteOffset, mail.byteLength);
  const read = readTop(bytes);
  if (!read) return null;
  const { fields, bodyAt } = read;
  const writer = addressIn(fields.get('from') ?? '');
  const answerTo = [addressIn(fields.get('reply-to') ?? ''), writer].find(
    (it) => it && it.toLowerCase() !== contact.toLowerCase(),
  );
  const name = `${isForged ? 'Not verified: ' : ''}${writer ?? 'unknown sender'} via Trackmelt`;
  // Without an address to answer to, this is all that is left of who wrote it.
  const others = [...(answerTo ? [] : ['from']), 'to', 'cc'].flatMap((it) => {
    const value = fields.get(it);
    // As they are, AWS may take these for more people to send it to.
    return value ? [`X-Original-${it}: ${value}`] : [];
  });
  const top = [
    ...[`From: "${name}" <${contact}>`, `To: ${to}`],
    ...(answerTo ? [`Reply-To: ${answerTo}`] : []),
    ...[...fields].filter(([it]) => KEPT.test(it)).map(([it, value]) => `${it}: ${value}`),
    ...others,
  ];
  return Buffer.concat([Buffer.from(`${top.join('\r\n')}\r\n\r\n`, BYTES), bytes.subarray(bodyAt)]);
}
