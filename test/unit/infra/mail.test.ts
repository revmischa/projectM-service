import { S3Client } from '@aws-sdk/client-s3';
import { MessageRejected, SESv2Client } from '@aws-sdk/client-sesv2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addressIn, rewriteMail } from '../../../infra/mail/rewrite.ts';

const CONTACT = 'contact@site.example';
const OWNER = 'owner@inbox.example';

const mailOf = (...lines: string[]) => Buffer.from(lines.join('\r\n'), 'latin1');
const rewritten = (mail: Uint8Array) =>
  Buffer.from(rewriteMail(mail, CONTACT)).toString('latin1').split('\r\n');

describe('a mail that is passed on', () => {
  it('comes from us, and is answered to who wrote it', () => {
    const mail = mailOf(
      ...['Return-Path: <bounce@far.example>', 'DKIM-Signature: v=1; a=rsa-sha256;', '\tb=abc'],
      ...['From: "Ann, B." <ann@far.example>', 'To: contact@site.example', 'Subject: Hi'],
      ...['Message-ID: <1@far.example>', 'Content-Type: multipart/mixed;', ' boundary="x"', ''],
      ...['--x', 'From: inside', '', '--x--'],
    );
    expect(rewritten(mail)).toEqual([
      ...[`From: "ann@far.example via Trackmelt" <${CONTACT}>`, 'Reply-To: ann@far.example'],
      ...['to: contact@site.example', 'subject: Hi', 'content-type: multipart/mixed;'],
      ...[' boundary="x"', '', '--x', 'From: inside', '', '--x--'],
    ]);
  });

  it('is answered where its writer wants it', () => {
    const [from, answerTo] = rewritten(
      mailOf('From: ann@far.example', 'Reply-To: Office <office@far.example>', '', 'x'),
    );
    expect(from).toContain('ann@far.example');
    expect(answerTo).toBe('Reply-To: office@far.example');
  });

  it('keeps each byte of what was written', () => {
    const body = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const mail = Buffer.concat([mailOf('From: ann@far.example', '', ''), body]);
    expect(Buffer.from(rewriteMail(mail, CONTACT)).subarray(-256)).toEqual(body);
  });

  it('takes the first of two fields, and lines that end the old way', () => {
    const mail = Buffer.from('From: ann@far.example\nSubject: one\nSubject: two\n\ntext\n');
    expect(rewritten(mail).slice(2)).toEqual(['subject: one', '', 'text\n']);
  });

  it('adds nothing that a stranger has made up', () => {
    const mail = mailOf('From: "x" <a@b.example>\r\n "\r\n\tBcc: c@d.example', 'Bcc: e@f.example');
    expect(rewritten(mail)).toEqual([
      ...[`From: "a@b.example via Trackmelt" <${CONTACT}>`, 'Reply-To: a@b.example', '', ''],
    ]);
    expect(rewritten(mailOf('From: nobody', '', 'x'))).toEqual([
      ...[`From: "Somebody via Trackmelt" <${CONTACT}>`, '', 'x'],
    ]);
  });
});

it('finds the address between the brackets, also after one in the name', () => {
  expect(addressIn('"boss@bank.example" <ann@far.example>')).toBe('ann@far.example');
  expect(addressIn('ann@far.example')).toBe('ann@far.example');
  expect(addressIn('"a"@b')).toBeNull();
});

it('gives up on a field that is far too long, instead of looking for minutes', () => {
  expect(addressIn(`${'a'.repeat(5_000_000)}@far.example`)).toBeNull();
});

describe('the function', () => {
  let sent: Record<string, unknown>[] = [];
  let refuse: (nth: number) => Error | null = () => null;
  const asked: unknown[] = [];
  const written: string[] = [];

  const run = async ({ virus = 'PASS', id = 'abc123' } = {}) => {
    vi.resetModules();
    const { default: handler } = await import('../../../infra/mail/main.ts');
    const mail = { messageId: id, commonHeaders: { from: ['Ann <ann@far.example>'] } };
    const receipt = { spamVerdict: { status: 'FAIL' }, virusVerdict: { status: virus } };
    await handler({ Records: [{ ses: { mail, receipt } }] });
  };

  beforeEach(() => {
    sent = [];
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
      const mail = mailOf('From: ann@far.example', 'Subject: Hi', '', 'x');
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

  it('only tells about a mail with a virus', async () => {
    await run({ virus: 'FAIL' });
    expect(asked).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toMatch(/ann@far\.example wrote to .* it has a virus/);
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
