/** What stays of the top of a mail. Everything else is about its way here, or signed by a server before us. */
const KEPT = /^(to|cc|subject|date|mime-version|content-[\w-]+|in-reply-to|references)$/;
/** Longer than any real field with an address. Looking through a huge one would take minutes. */
const MOST_CHARACTERS = 2000;
const ADDRESS = /[\w.+=-]+@[\w-]+(?:\.[\w-]+)+/;

/** One character for each byte, so that nothing of a mail changes on the way. */
const BYTES = 'latin1';

/** Only what is surely an address, since a stranger wrote this. */
export function addressIn(field: string): string | null {
  const text = field.slice(0, MOST_CHARACTERS);
  return text.match(new RegExp(`<(${ADDRESS.source})>`))?.[1] ?? text.match(ADDRESS)?.[0] ?? null;
}

/** The fields at the top, each with the lines that it goes on in, and where they end. */
function readTop(mail: string) {
  const end = /\r?\n\r?\n/.exec(mail);
  const top = mail.slice(0, end?.index ?? mail.length);
  const fields = new Map<string, string>();
  for (const field of top.split(/\r?\n(?![ \t])/)) {
    const [, name, value] = /^([!-9;-~]+)[ \t]*:([\s\S]*)$/.exec(field) ?? [];
    // Two of the same are against the rules, and AWS refuses them.
    if (name && value !== undefined && !fields.has(name.toLowerCase())) {
      fields.set(name.toLowerCase(), value.trim().replaceAll(/\r?\n/g, '\r\n'));
    }
  }
  return { fields, body: end ? mail.slice(end.index + end[0].length) : '' };
}

/**
 * The same mail, now from `contact`. AWS sends nothing in the name of a domain that isn't ours, and other servers would
 * take it for a fake. An answer goes to who wrote it.
 */
export function rewriteMail(mail: Uint8Array, contact: string): Uint8Array {
  const { fields, body } = readTop(Buffer.from(mail).toString(BYTES));
  const writer = addressIn(fields.get('from') ?? '');
  const answerTo = addressIn(fields.get('reply-to') ?? '') ?? writer;
  const top = [
    `From: "${writer ?? 'Somebody'} via Trackmelt" <${contact}>`,
    ...(answerTo ? [`Reply-To: ${answerTo}`] : []),
    ...[...fields].filter(([name]) => KEPT.test(name)).map(([name, value]) => `${name}: ${value}`),
  ];
  return Buffer.from(`${top.join('\r\n')}\r\n\r\n${body}`, BYTES);
}
