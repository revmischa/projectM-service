import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { CreateQueueCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bucketStorage } from '../../src/aws.ts';
import { PresetCatalog } from '../../src/presets/catalog.ts';
import { RemoteQueue } from '../../src/service/remote-queue.ts';
import { Worker } from '../../src/service/worker.ts';
import { client, killServices, startService } from '../processes/client.ts';
import { type StandIn, startStandIn } from './stand-in.ts';

const token = 'a-token-for-the-worker-of-40-characters!';
let aws: StandIn;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aws-'));
  aws = await startStandIn();
});
afterAll(async () => {
  await killServices();
  await aws?.stop();
  await rm(dir, { recursive: true, force: true });
});

/** One that anyone in the account may take. Only this test needs it, so without a client for IAM. */
async function makeRole({ endpoint, region }: StandIn['config']): Promise<string> {
  const arn = 'arn:aws:iam::000000000000:role/worker';
  const allow = { Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: '*' } };
  const trust = { Version: '2012-10-17', Statement: [allow] };
  const scope = `test/20270101/${region}/iam/aws4_request`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: `AWS4-HMAC-SHA256 Credential=${scope}, SignedHeaders=host, Signature=x`,
    },
    body: new URLSearchParams({
      ...{ Action: 'CreateRole', Version: '2010-05-08', RoleName: 'worker' },
      AssumeRolePolicyDocument: JSON.stringify(trust),
    }),
  });
  expect(await response.text()).toContain(arn);
  return arn;
}

it('makes a video with its files in a bucket, and calls the worker', async () => {
  const { config } = aws;
  const s3 = new S3Client({ ...config, forcePathStyle: true });
  const sqs = new SQSClient({ ...config, useQueueUrlAsEndpoint: false });
  await s3.send(new CreateBucketCommand({ Bucket: 'files' }));
  const { QueueUrl = '' } = await sqs.send(new CreateQueueCommand({ QueueName: 'work' }));
  const role = await makeRole(config);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

  const service = await startService(dir, {
    ...{ WORKER_TOKEN: token, S3_BUCKET: 'files', QUEUE_URL: QueueUrl },
    ...{ DOWNLOADS_URL: 'https://videos.example', DOWNLOADS_KEY_ID: 'K1' },
    DOWNLOADS_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    QUEUE_LISTENER_ROLE: role,
    ...{ AWS_ENDPOINT_URL: config.endpoint, AWS_REGION: config.region },
    ...{ AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' },
  });
  // The page may send songs to the bucket, and play videos from CloudFront.
  const policy = (await fetch(service.url)).headers.get('content-security-policy');
  expect(policy).toContain(`connect-src 'self' ${config.endpoint} https://videos.example`);

  const user = client(service);
  await user.signUp();
  const id = await user.render();
  const { Messages } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 5 }));
  expect(Messages).toHaveLength(1);
  const asked = await fetch(`${service.url}/v1/back/worker/doorbell`, {
    ...{ method: 'POST', headers: { authorization: `Bearer ${token}` } },
  });
  const { login } = (await asked.json()) as { login: { url: string; expiresAt: number } };
  expect(login).toMatchObject({ url: QueueUrl, credentials: { sessionToken: expect.any(String) } });
  expect(login.expiresAt).toBeGreaterThan(Date.now() + 50 * 60_000);

  const presets = JSON.parse(await readFile(join(dir, 'presets/index.json'), 'utf8'));
  const catalog = new PresetCatalog(presets);
  const url = service.url;
  const songs: string[] = [];
  const worker = new Worker({
    queue: new RemoteQueue({
      ...{ url, token, presets: catalog.version, filesOrigin: config.endpoint },
    }),
    ...{ catalog, presetPath: (path) => path, workDir: join(dir, 'far-away'), log: () => {} },
    render: async ({ audioPath, outputPath, choosePresets }) => {
      await choosePresets(1);
      songs.push(await readFile(audioPath, 'utf8'));
      await writeFile(outputPath, '\0\0\0 ftypisom');
      return { durationSeconds: 1, renderSeconds: 1 };
    },
  });
  await worker.runOnce();
  expect(songs).toEqual(['song']);
  const video = await user.video(id);
  expect(video.status).toBe('done');
  const { Contents = [] } = await s3.send(
    new ListObjectsV2Command({ Bucket: 'files', Prefix: 'videos/' }),
  );
  const [file] = Contents;
  // The service counts it, and then sends whoever opens it on to CloudFront.
  expect(video.videoUrl).toContain(`${service.url}/v1/files/videos/`);
  const opened = await fetch(video.videoUrl, { redirect: 'manual' });
  const { origin, pathname } = new URL(opened.headers.get('location') ?? '');
  expect([opened.status, origin, pathname]).toEqual([
    302,
    'https://videos.example',
    `/${file?.Key}`,
  ]);
  expect(file?.Size).toBe(12);
  s3.destroy();
  sqs.destroy();
});

it('stops at the start if the key for downloads is no good', async () => {
  const downloads = {
    url: 'https://videos.example',
    keyPairId: 'K1',
    privateKey: '-----BEGIN junk',
  };
  const { endpoint } = aws.config;
  await expect(bucketStorage({ name: 'files', downloads, endpoint }, () => '')).rejects.toThrow(
    'DOWNLOADS_PRIVATE_KEY',
  );
});
