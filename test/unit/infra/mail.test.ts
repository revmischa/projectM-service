import { S3Client } from '@aws-sdk/client-s3';
import { MessageRejected, SESv2Client } from '@aws-sdk/client-sesv2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addressIn, rewriteMail } from '../../../infra/mail/rewrite.ts';

const CONTACT = 'contact@site.example';
const OWNER = 'owner@inbox.example';

const mailOf = (...lines: string[]) => Buffer.from(lines.join('\r\n'), 'latin1');
const WAY = { contact: CONTACT, to: OWNER, isForged: false };
const passOn = (mail: Uint8Array, way = WAY) => {
  const passed = rewriteMail(mail, way);
  if (!passed) throw new Error('It is not passed on');
  return Buffer.from(passed);
};
const rewritten = (mail: Uint8Array, way = WAY) =>
  passOn(mail, way).toString('latin1').split('\r\n');

describe('a mail that is passed on', () => {
  it('comes from us, and is answered to who wrote it', () => {
    const mail = mailOf(
      ...['Return-Path: <bounce@far.example>', 'DKIM-Signature: v=1; a=rsa-sha256;', '\tb=abc'],
      ...['From: "Ann, B." <ann@far.example>', 'To: contact@site.example', 'Cc: bob@far.example'],
      ...['Subject: Hi', 'Message-ID: <1@far.example>', 'Auto-Submitted: no'],
      ...['Content-Type: multipart/mixed;', ' boundary="x"', ''],
      ...['--x', 'From: inside', '', '--x--'],
    );
    expect(rewritten(mail)).toEqual([
      ...[`From: "ann@far.example via Trackmelt" <${CONTACT}>`, `To: ${OWNER}`],
      ...['Reply-To: ann@far.example', 'subject: Hi', 'auto-submitted: no'],
      ...['content-type: multipart/mixed;', ' boundary="x"'],
      // Nobody else gets it from us.
      ...['X-Original-to: contact@site.example', 'X-Original-cc: bob@far.example', ''],
      ...['--x', 'From: inside', '', '--x--'],
    ]);
  });

  const answerOf = (...fields: string[]) =>
    rewritten(mailOf(...fields, '', 'x')).find((line) => line.startsWith('Reply-To: '));

  it('is answered where its writer wants it, but never to us', () => {
    const from = 'From: ann@far.example';
    expect(answerOf(from, 'Reply-To: Office <office@far.example>')).toBe(
      'Reply-To: office@far.example',
    );
    expect(answerOf(from, 'Reply-To: Contact@site.example')).toBe('Reply-To: ann@far.example');
    expect(answerOf(`From: ${CONTACT}`)).toBeUndefined();
  });

  it('says so if nobody knows who wrote it, or if it is a fake', () => {
    expect(rewritten(mailOf('From: nobody', '', 'x'))).toEqual([
      ...[`From: "unknown sender via Trackmelt" <${CONTACT}>`, `To: ${OWNER}`],
      ...['X-Original-from: nobody', '', 'x'],
    ]);
    const fake = rewritten(mailOf('From: a@bank.example', '', 'x'), { ...WAY, isForged: true });
    expect(fake[0]).toBe(`From: "Not verified: a@bank.example via Trackmelt" <${CONTACT}>`);
  });

  it('keeps each byte of what was written', () => {
    const body = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const mail = Buffer.concat([mailOf('From: ann@far.example', '', ''), body]);
    expect(passOn(mail).subarray(-256)).toEqual(body);
  });

  it('takes the first of two fields, and lines that end the old way', () => {
    const mail = Buffer.from('From: ann@far.example\nSubject: one\nSubject: two\n\ntext\n');
    expect(rewritten(mail).slice(3)).toEqual(['subject: one', '', 'text\n']);
  });

  it('has no field that a stranger has hidden in another', () => {
    const mail = mailOf(
      ...['From: ann@far.example', 'Subject: x\rBcc: v@w.example\0\rFrom: fake@f.example'],
      ...['Date: a\r\r\n b', 'Bcc: e@f.example', '', 'x'],
    );
    expect(rewritten(mail).slice(3)).toEqual([
      ...['subject: x Bcc: v@w.example  From: fake@f.example', 'date: a ', ' b', '', 'x'],
    ]);
    expect(passOn(mail).toString('latin1')).not.toMatch(/\r(?!\n)/);
  });

  it('has a top that ends soon enough', () => {
    const top = Buffer.from(`From: ann@far.example\r\nSubject: x${'\r\n x'.repeat(100_000)}`);
    expect(rewriteMail(top, WAY)).toBeNull();
  });
});

describe('the address in a field', () => {
  it.each([
    ['ann@far.example', 'ann@far.example'],
    [' Ann <ann@far.example> ', 'ann@far.example'],
    ["Pat O'Brien <pat.o'brien@far.example>", "pat.o'brien@far.example"],
    ['a!b@far.example', 'a!b@far.example'],
    ['"boss@bank.example" <ann@far.example>', 'ann@far.example'],
    ['"<boss@bank.example>" <ann@far.example>', 'ann@far.example'],
    ['"a \\" <boss@bank.example>" <ann@far.example>', 'ann@far.example'],
  ])('is found in %s', (field, address) => {
    expect(addressIn(field)).toBe(address);
  });

  it.each([
    Buffer.from('<jürgen@far.example>').toString('latin1'),
    'jörg@far.example',
    '"a b"@far.example',
    'Ann <ann@far.example> <bob@far.example>',
    'ann@far.example, bob@far.example',
    'Ann <ann@far.example',
    'ann@far',
    `${'a'.repeat(5_000_000)}@far.example`,
    `${' '.repeat(1990)}ann@far.example`,
  ])('is nobody rather than somebody else', (field) => {
    expect(addressIn(field)).toBeNull();
  });
});

describe('the function', () => {
  let sent: Record<string, unknown>[] = [];
  let mail: Uint8Array = Buffer.alloc(0);
  let refuse: (nth: number) => Error | null = () => null;
  const asked: unknown[] = [];
  const written: string[] = [];

  const run = async ({ virus = 'PASS', dmarc = 'PASS', id = 'abc123' } = {}) => {
    vi.resetModules();
    const { default: handler } = await import('../../../infra/mail/main.ts');
    const about = { messageId: id, commonHeaders: { from: ['Ann <ann@far.example>'] } };
    const receipt = {
      ...{ spamVerdict: { status: 'FAIL' }, virusVerdict: { status: virus } },
      dmarcVerdict: { status: dmarc },
    };
    await handler({ Records: [{ ses: { mail: about, receipt } }] });
  };

  beforeEach(() => {
    sent = [];
    mail = mailOf('From: ann@far.example', 'Subject: Hi', '', 'x');
    refuse = () => null;
    asked.length = 0;
    written.length = 0;
    const env = { AWS_REGION: 'us-west-2', BUCKET: 'mail', CONTACT, FORWARD_TO: OWNER };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.spyOn(process.stdout, 'write').mockImplementation((line) => written.push(`${line}`) > 0);
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (command: {
      input: unknown;
    }) => {
      asked.push(command.input);
      return { Body: { transformToByteArray: async () => mail } };
    }) as never);
    vi.spyOn(SESv2Client.prototype, 'send').mockImplementation((async (command: {
      input: Record<string, unknown>;
    }) => {
      sent.push(command.input);
      const error = refuse(sent.length);
      if (error) throw error;
      return {};
    }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('passes a mail on to one address only, also if it looks like spam', async () => {
    await run();
    expect(asked).toEqual([{ Bucket: 'mail', Key: 'abc123' }]);
    expect(sent).toEqual([
      {
        FromEmailAddress: CONTACT,
        Destination: { ToAddresses: [OWNER] },
        // One that comes back must not go to the contact address again.
        FeedbackForwardingEmailAddress: OWNER,
        Content: { Raw: { Data: expect.any(Uint8Array) } },
      },
    ]);
  });

  it('logs neither an address nor a subject', async () => {
    await run();
    expect(written.join('')).toContain('abc123');
    expect(written.join('')).not.toMatch(/@|Hi/);
  });

  it('passes a mail on if AWS leaves out what it thinks of it', async () => {
    const { default: handler } = await import('../../../infra/mail/main.ts');
    const about = { messageId: 'abc123', commonHeaders: {} };
    const receipt = { virusVerdict: { status: 'PASS' } };
    await handler({ Records: [{ ses: { mail: about, receipt } }] });
    expect(sent).toHaveLength(1);
  });

  it('only tells about a mail with a virus', async () => {
    await run({ virus: 'FAIL' });
    expect(asked).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toMatch(/ann@far\.example wrote to .* it has a virus/);
  });

  it('says that a mail is a fake if AWS does', async () => {
    await run({ dmarc: 'FAIL' });
    const [first] = sent as { Content: { Raw: { Data: Uint8Array } } }[];
    expect(Buffer.from(first?.Content.Raw.Data ?? []).toString()).toContain(
      'Not verified: ann@far.example',
    );
  });

  it('only tells about a mail with a top that is too long', async () => {
    mail = Buffer.from(`Subject: x${'\r\n x'.repeat(100_000)}`);
    await run();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toContain('its header is too long');
  });

  it('tells about a mail that AWS refuses to send', async () => {
    refuse = (nth) => (nth === 1 ? new MessageRejected({ message: 'No', $metadata: {} }) : null);
    await run();
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[1])).toContain('in the bucket mail as abc123');
  });

  it('fails if AWS is busy, so that Lambda tries again', async () => {
    refuse = () => new Error('Busy');
    await expect(run()).rejects.toThrow('Busy');
    expect(sent).toHaveLength(1);
  });

  it('asks for nothing by a name that is not one of AWS', async () => {
    await expect(run({ id: '../x' })).rejects.toThrow();
    expect(asked).toEqual([]);
  });
});
