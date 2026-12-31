import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  CreateBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { CreateQueueCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bucketStorage, readParameter } from '../../src/aws.ts';
import { PresetCatalog } from '../../src/presets/catalog.ts';
import { connect } from '../../src/service/database.ts';
import { RemoteQueue } from '../../src/service/remote-queue.ts';
import { checkRights } from '../../src/service/rights.ts';
import { Worker } from '../../src/service/worker.ts';
import { startPostgres } from '../postgres.ts';
import { client, killServices, startService } from '../processes/client.ts';
import { type StandIn, startStandIn } from './stand-in.ts';

const token = 'a-token-for-the-worker-of-40-characters!';
const operatorToken = 'a-token-for-schedules-of-32-or-more';
let aws: StandIn;
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let dir: string;
let role: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aws-'));
  [aws, postgres] = await Promise.all([startStandIn(), startPostgres()]);
  role = await makeRole(aws.config);
});
afterAll(async () => {
  await killServices();
  await Promise.all([aws?.stop(), postgres?.stop()]);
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

/** Prepares a database as a deploy does, and returns its address for the login of each half. */
async function deployTables(url: string) {
  const database = await connect({ url, dataDir: dir });
  for (const login of ['visitors', 'worker']) {
    await database.query(`CREATE ROLE ${login} LOGIN PASSWORD '${login}'`);
  }
  // Again, as after a deploy that stopped halfway.
  for (let i = 0; i < 2; i++) {
    await promisify(execFile)(process.execPath, ['scripts/tables.ts', 'visitors', 'worker'], {
      env: { ...process.env, DATABASE_URL: url },
    });
  }
  const as = (login: string) =>
    Object.assign(new URL(url), { username: login, password: login }).href;
  for (const login of ['visitors', 'worker']) {
    const theirs = await connect({ url: as(login), dataDir: dir });
    await expect(theirs.query('DROP TABLE sent')).rejects.toThrow('must be owner');
    await expect(theirs.query('CREATE TABLE more (n bigint)')).rejects.toThrow('permission denied');
    await expect(theirs.query('DELETE FROM migrations')).rejects.toThrow('permission denied');
    await checkRights(theirs);
    await database.query(`REVOKE SELECT ON sent FROM ${login}`);
    await expect(checkRights(theirs)).rejects.toThrow('permission denied for table sent');
    await database.query(`GRANT SELECT ON sent TO ${login}`);
    await theirs.close();
  }
  await database.close();
  return { visitors: as('visitors'), worker: as('worker') };
}

/** Puts them where the deploy does. */
async function saveSecrets(path: string, secrets: Record<string, string>) {
  const ssm = new SSMClient(aws.config);
  for (const [name, Value] of Object.entries(secrets)) {
    const put = { Name: `${path}/${name}`, Value, Type: 'SecureString' } as const;
    await ssm.send(new PutParameterCommand(put));
  }
  ssm.destroy();
}

it.each([
  ['one process', false],
  ['a public and a back one', true],
])('makes a video with its files in a bucket, and calls the worker, as %s', async (_, isSplit) => {
  const { config } = aws;
  const Bucket = isSplit ? 'files-split' : 'files';
  const s3 = new S3Client({ ...config, forcePathStyle: true });
  const sqs = new SQSClient({ ...config, useQueueUrlAsEndpoint: false });
  await s3.send(new CreateBucketCommand({ Bucket }));
  const { QueueUrl = '' } = await sqs.send(
    new CreateQueueCommand({ QueueName: isSplit ? 'work-split' : 'work' }),
  );
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

  const env = {
    ...{ S3_BUCKET: Bucket, QUEUE_URL: QueueUrl },
    ...{ DOWNLOADS_URL: 'https://videos.example', DOWNLOADS_KEY_ID: 'K1' },
    QUEUE_LISTENER_ROLE: role,
    ...{ AWS_ENDPOINT_URL: config.endpoint, AWS_REGION: config.region },
    ...{ AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' },
  };
  const secrets = {
    DOWNLOADS_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    LINK_SECRET: 'a-secret-for-links-of-32-or-more',
    ...{ WORKER_TOKEN: token, OPERATOR_TOKEN: operatorToken },
  };
  let databaseUrl = '';
  const startHalves = async () => {
    const SECRETS_PATH = '/test/secrets';
    await saveSecrets(SECRETS_PATH, secrets);
    const url = await postgres.createDatabase();
    databaseUrl = url;
    const { visitors, worker } = await deployTables(url);
    return Promise.all([
      startService(dir, { ...env, SECRETS_PATH, ROLE: 'public', DATABASE_URL: visitors }),
      startService(dir, { ...env, SECRETS_PATH, ROLE: 'back', DATABASE_URL: worker }),
    ]);
  };
  const [service, back = service] = isSplit
    ? await startHalves()
    : [await startService(dir, { ...env, ...secrets })];
  // The page may send songs to CloudFront, and play videos from there.
  const policy = (await fetch(service.url)).headers.get('content-security-policy');
  expect(policy).toContain(`connect-src 'self' https://videos.example`);

  // Plays CloudFront, which puts the song into the bucket.
  const user = client(service, async (link) => {
    const { origin, pathname, searchParams } = new URL(link);
    expect([origin, searchParams.get('bytes')]).toEqual(['https://videos.example', '4']);
    const Key = pathname.replace('/videos/upload/', 'uploads/');
    await s3.send(new PutObjectCommand({ Bucket, Key, Body: 'song' }));
  });
  await user.signUp();
  const id = await user.render();
  const { Messages } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 5 }));
  expect(Messages).toHaveLength(1);
  const asked = await fetch(`${back.url}/v1/back/worker/doorbell`, {
    ...{ method: 'POST', headers: { authorization: `Bearer ${token}` } },
  });
  const { login } = (await asked.json()) as { login: { url: string; expiresAt: number } };
  expect(login).toMatchObject({ url: QueueUrl, credentials: { sessionToken: expect.any(String) } });
  expect(login.expiresAt).toBeGreaterThan(Date.now() + 50 * 60_000);

  const presets = JSON.parse(await readFile(join(dir, 'presets/index.json'), 'utf8'));
  const catalog = new PresetCatalog(presets);
  const url = back.url;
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
  const { Contents = [] } = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: 'videos/' }));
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
  const cleaned = await fetch(`${back.url}/v1/back/clean-up`, {
    ...{ method: 'POST', headers: { authorization: `Bearer ${operatorToken}` } },
  });
  expect(cleaned.status).toBe(200);
  if (isSplit) {
    expect((await fetch(`${service.url}/v1/back/health`)).status).toBe(404);
    expect((await fetch(`${back.url}/v1/offer`)).status).toBe(404);
    // Saved with the link, since a function may never get to do it later.
    const database = await connect({ url: databaseUrl, dataDir: dir });
    const { rows } = await database.query('SELECT bytes FROM sent');
    await database.close();
    expect(Number(rows[0]?.bytes)).toBeGreaterThanOrEqual(12);
  }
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

it('names the secret that it could not read', async () => {
  const before = { ...process.env };
  const { config } = aws;
  Object.assign(process.env, {
    ...{ AWS_ENDPOINT_URL: config.endpoint, AWS_REGION: config.region },
    ...{ AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' },
  });
  await expect(readParameter('/test/none')).rejects.toThrow('the parameter /test/none');
  process.env = before;
});
