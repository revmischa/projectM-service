import { SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { Config } from './config.ts';
import { type DoorbellLogin, doorbell } from './service/doorbell.ts';
import { cloudFrontLinks, cloudFrontUploads } from './storage/cloudfront.ts';
import { S3Storage, s3Client } from './storage/s3.ts';
import type { Storage } from './storage/storage.ts';

const LOGIN_SECONDS = 60 * 60;

/**
 * Files in S3 instead of the folder. The region and the login come from the environment. `downloadUrl`
 * makes the links that people get, and `cloudFrontUrl` those that the files come from.
 */
export async function bucketStorage(
  { name, downloads, endpoint }: NonNullable<Config['bucket']>,
  downloadUrl: Storage['downloadUrl'],
): Promise<{
  storage: S3Storage;
  /** Where the page sends songs and gets videos. */
  origin: string;
  /** Where the worker gets songs and sends videos. */
  workerOrigin: string;
  cloudFrontUrl: Storage['downloadUrl'];
}> {
  const client = s3Client(endpoint ? { endpoint, forcePathStyle: true } : {});
  const cloudFrontUrl = cloudFrontLinks(downloads);
  const storage = new S3Storage({
    ...{ client, bucket: name, downloadUrl, uploadUrl: cloudFrontUploads(downloads) },
  });
  const expiresAt = Date.now() + 60_000;
  try {
    // Or a bad key would only show once the first video is done.
    cloudFrontUrl('videos/example.mp4', { filename: 'example.mp4', expiresAt });
  } catch (error) {
    throw new Error('DOWNLOADS_PRIVATE_KEY is not a key that can sign links', { cause: error });
  }
  // It depends on the region and the name.
  const example = await storage.sourceUrl('uploads/example', { expiresAt });
  return {
    ...{ storage, cloudFrontUrl },
    origin: new URL(downloads.url).origin,
    workerOrigin: new URL(example).origin,
  };
}

/** One value from the Parameter Store, also an encrypted one. */
export async function readParameter(name: string): Promise<string> {
  const endpoint = process.env.AWS_ENDPOINT_URL;
  const ssm = new SSMClient(endpoint ? { endpoint } : {});
  try {
    const get = new GetParameterCommand({ Name: name, WithDecryption: true });
    const { Parameter } = await ssm.send(get);
    if (!Parameter?.Value) throw new Error('It is empty');
    return Parameter.Value;
  } catch (error) {
    throw new Error(`Could not read the parameter ${name}`, { cause: error });
  } finally {
    ssm.destroy();
  }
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
