import { SQSClient } from '@aws-sdk/client-sqs';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { Config } from './config.ts';
import { type DoorbellLogin, doorbell } from './service/doorbell.ts';
import { cloudFrontLinks } from './storage/cloudfront.ts';
import { S3Storage, s3Client } from './storage/s3.ts';

const LOGIN_SECONDS = 60 * 60;

/** Files in S3 instead of the folder. The region and the login come from the environment. */
export async function bucketStorage({
  name,
  downloads,
  endpoint,
}: NonNullable<Config['bucket']>): Promise<{ storage: S3Storage; origins: string[] }> {
  const client = s3Client(endpoint ? { endpoint, forcePathStyle: true } : {});
  const downloadUrl = cloudFrontLinks(downloads);
  const storage = new S3Storage({ client, bucket: name, downloadUrl });
  const expiresAt = Date.now() + 60_000;
  try {
    // Or a bad key would only show once the first video is done.
    await downloadUrl('videos/example.mp4', { filename: 'example.mp4', expiresAt });
  } catch (error) {
    throw new Error('DOWNLOADS_PRIVATE_KEY is not a key that can sign links', { cause: error });
  }
  // Where the page sends songs, which depends on the region and the name.
  const example = await storage.sourceUrl('uploads/example', { expiresAt });
  return { storage, origins: [new URL(example).origin, new URL(downloads.url).origin] };
}

/** Calls the worker through SQS, and lets it listen there. */
export function queueDoorbell({ url, listenerRole, endpoint }: NonNullable<Config['queue']>): {
  ring: () => Promise<void>;
  login: () => Promise<DoorbellLogin>;
} {
  const sqs = new SQSClient(endpoint ? { endpoint, useQueueUrlAsEndpoint: false } : {});
  const sts = new STSClient(endpoint ? { endpoint } : {});
  const login = async () => {
    const { Credentials } = await sts.send(
      new AssumeRoleCommand({
        ...{ RoleArn: listenerRole, RoleSessionName: 'worker', DurationSeconds: LOGIN_SECONDS },
      }),
    );
    const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = Credentials ?? {};
    if (!AccessKeyId || !SecretAccessKey || !SessionToken || !Expiration) {
      throw new Error('AWS gave no login for the worker');
    }
    const credentials = {
      ...{ accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, sessionToken: SessionToken },
    };
    return { url, credentials, expiresAt: Expiration.getTime() };
  };
  return { ring: doorbell(sqs, url), login };
}
