import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  BadRequestException,
  type EmailContent,
  MessageRejected,
  SESv2Client,
  SendEmailCommand,
} from '@aws-sdk/client-sesv2';
import { z } from 'zod';
import { createLog } from '../../src/log.ts';
import { addressIn, rewriteMail } from './rewrite.ts';

const env = z
  .object({ BUCKET: z.string(), CONTACT: z.email(), FORWARD_TO: z.email() })
  .parse(process.env);

const verdict = z.object({ status: z.string() });
/** A mail must not get lost because AWS says less than it promises. */
const optionalVerdict = verdict.default({ status: 'GRAY' });
/** What AWS says about a mail that it has put into the bucket. */
const eventSchema = z.object({
  Records: z.tuple([
    z.object({
      ses: z.object({
        mail: z.object({
          messageId: z.string().regex(/^[\w-]+$/),
          commonHeaders: z.object({ from: z.array(z.string()).default([]) }),
        }),
        receipt: z.object({
          spamVerdict: optionalVerdict,
          virusVerdict: verdict,
          dmarcVerdict: optionalVerdict,
        }),
      }),
    }),
  ]),
});

const s3 = new S3Client();
const ses = new SESv2Client();
const log = createLog();

async function send(Content: EmailContent) {
  const command = new SendEmailCommand({
    FromEmailAddress: env.CONTACT,
    Destination: { ToAddresses: [env.FORWARD_TO] },
    // Otherwise a mail that comes back would go to the contact address, and round and round from there.
    FeedbackForwardingEmailAddress: env.FORWARD_TO,
    Content,
  });
  await ses.send(command);
}

/** In place of a mail that can't be passed on, so that nobody waits for an answer without anyone knowing. */
async function sendNote(id: string, from: string | null, why: string) {
  const text = [
    `${from ?? 'Somebody'} wrote to ${env.CONTACT}, but the mail could not be passed on: ${why}`,
    `It is in the bucket ${env.BUCKET} as ${id} for 30 days.`,
  ].join('\n\n');
  await send({
    Simple: {
      Subject: { Data: 'A mail to Trackmelt could not be passed on' },
      Body: { Text: { Data: text } },
    },
  });
}

/** Passes one mail on. If this throws, Lambda tries it twice more. */
export default async (event: unknown) => {
  const [{ ses: received }] = eventSchema.parse(event).Records;
  const { messageId: id, commonHeaders } = received.mail;
  const { spamVerdict, virusVerdict, dmarcVerdict } = received.receipt;
  const from = addressIn(commonHeaders.from[0] ?? '');
  if (virusVerdict.status === 'FAIL') {
    await sendNote(id, from, 'it has a virus.');
    log('held back a mail', { id });
    return;
  }
  const { Body } = await s3.send(new GetObjectCommand({ Bucket: env.BUCKET, Key: id }));
  if (!Body) throw new Error(`The mail ${id} is empty`);
  const mail = await Body.transformToByteArray();
  const isForged = dmarcVerdict.status === 'FAIL';
  const Data = rewriteMail(mail, { contact: env.CONTACT, to: env.FORWARD_TO, isForged });
  if (!Data) {
    await sendNote(id, from, 'its header is too long.');
    log('held back a mail', { id });
    return;
  }
  try {
    await send({ Raw: { Data } });
  } catch (error) {
    // Trying these again gives the same answer.
    if (!(error instanceof BadRequestException || error instanceof MessageRejected)) throw error;
    await sendNote(id, from, 'AWS refuses to send it.');
    log('could not pass a mail on', { level: 'error', id, error: error.name });
    return;
  }
  // Also what looks like spam: a complaint about copyright may well do.
  log('passed a mail on', { id, bytes: mail.length, spam: spamVerdict.status });
};
