import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  paginateListObjectsV2,
  S3Client,
  type S3ClientConfig,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { KEY, type KnownFiles, type Storage, type Transfer } from './storage.ts';

/** A request can have 5 GB at most, and a video 10,000 parts. After a break, one part is sent again. */
const PART_BYTES = 64 * 1024 ** 2;

/** Not next to songs or videos, where a rule of the bucket may delete what is old. */
const ORIGIN_KEY = 'database-name';

/** Without this, the links would ask for the checksum of an empty file, and S3 would refuse every other. */
export const s3Client = (config: S3ClientConfig) =>
  new S3Client({ ...config, requestChecksumCalculation: 'WHEN_REQUIRED' });

export interface S3StorageOptions {
  /** From `s3Client`. */
  client: S3Client;
  bucket: string;
  /** Downloads don't come from S3, where they cost more, but from what is in front of it. */
  downloadUrl: Storage['downloadUrl'];
  partBytes?: number;
  now?: () => number;
}

/**
 * Files in a bucket of S3. It needs a lifecycle rule that deletes parts of uploads that were never
 * finished. A link stops working early if the login that signed it ends before.
 */
export class S3Storage implements Storage {
  readonly downloadUrl: Storage['downloadUrl'];
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #partBytes: number;
  readonly #now: () => number;

  constructor({ client, bucket, downloadUrl, partBytes, now }: S3StorageOptions) {
    this.#client = client;
    this.#bucket = bucket;
    this.downloadUrl = downloadUrl;
    this.#partBytes = partBytes ?? PART_BYTES;
    this.#now = now ?? Date.now;
  }

  #at(key: string) {
    if (!KEY.test(key)) throw new Error(`Bad storage key: ${key}`);
    return { Bucket: this.#bucket, Key: key };
  }

  #until(expiresAt: number) {
    const now = this.#now();
    return { signingDate: new Date(now), expiresIn: Math.floor((expiresAt - now) / 1000) };
  }

  /** The size is a part of the signature, so S3 refuses any other. */
  async uploadUrl(key: string, { bytes, expiresAt }: { bytes: number; expiresAt: number }) {
    const put = new PutObjectCommand({ ...this.#at(key), ContentLength: bytes });
    return getSignedUrl(this.#client, put, this.#until(expiresAt));
  }

  async sourceUrl(key: string, { expiresAt }: { expiresAt: number }) {
    return getSignedUrl(this.#client, new GetObjectCommand(this.#at(key)), this.#until(expiresAt));
  }

  async startTransfer(
    key: string,
    { bytes, expiresAt, id: earlier }: { bytes: number; expiresAt: number; id?: string },
  ): Promise<Transfer> {
    const at = this.#at(key);
    const id = earlier ?? (await this.#create(at));
    const partBytes = this.#partBytes;
    const urls = Array.from({ length: Math.ceil(bytes / partBytes) }, (_, i) => {
      const ContentLength = Math.min(partBytes, bytes - i * partBytes);
      const part = new UploadPartCommand({ ...at, UploadId: id, PartNumber: i + 1, ContentLength });
      return getSignedUrl(this.#client, part, this.#until(expiresAt));
    });
    return { id, partBytes, urls: await Promise.all(urls) };
  }

  async #create(at: { Bucket: string; Key: string }): Promise<string> {
    const create = new CreateMultipartUploadCommand({ ...at, ContentType: 'video/mp4' });
    const { UploadId: id } = await this.#client.send(create);
    if (!id) throw new Error('S3 did not start the upload');
    return id;
  }

  async finishTransfer(key: string, id: string, etags: string[]): Promise<boolean> {
    if (etags.includes('')) throw new Error('A part of the video has no etag');
    const Parts = etags.map((ETag, i) => ({ ETag, PartNumber: i + 1 }));
    try {
      await this.#client.send(
        new CompleteMultipartUploadCommand({
          ...{ ...this.#at(key), UploadId: id, MultipartUpload: { Parts } },
        }),
      );
      return true;
    } catch (error) {
      if (nameOf(error) !== 'NoSuchUpload') throw error;
      // It may have worked before, and the answer got lost.
      return this.exists(key);
    }
  }

  async start(key: string, bytes: number): Promise<Buffer> {
    const get = new GetObjectCommand({ ...this.#at(key), Range: `bytes=0-${bytes - 1}` });
    try {
      const { Body } = await this.#client.send(get);
      return Buffer.from((await Body?.transformToByteArray()) ?? []);
    } catch (error) {
      // An empty file has no range.
      if (['NoSuchKey', 'InvalidRange'].includes(nameOf(error))) return Buffer.alloc(0);
      throw error;
    }
  }

  async #find(key: string): Promise<number | null> {
    try {
      const { ContentLength } = await this.#client.send(new HeadObjectCommand(this.#at(key)));
      return ContentLength ?? 0;
    } catch (error) {
      if (nameOf(error) === 'NotFound') return null;
      throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.#find(key)) !== null;
  }

  async size(key: string): Promise<number> {
    return (await this.#find(key)) ?? 0;
  }

  async fetch(key: string, path: string): Promise<void> {
    const { Body } = await this.#client.send(new GetObjectCommand(this.#at(key)));
    await pipeline(Body as Readable, createWriteStream(path));
  }

  /** Up to 5 GB, for a worker next to the service. Others send larger ones in parts. */
  async store(key: string, path: string): Promise<void> {
    const { size: ContentLength } = await stat(path);
    const Body = createReadStream(path);
    const put = { ...this.#at(key), Body, ContentLength, ContentType: 'video/mp4' };
    await this.#client.send(new PutObjectCommand(put));
  }

  async delete(key: string): Promise<void> {
    await this.#client.send(new DeleteObjectCommand(this.#at(key)));
  }

  /** A bucket never gets full. What it may cost is up to the limit on what is stored. */
  async hasRoom(): Promise<boolean> {
    return true;
  }

  /**
   * To another database, all files here would look like leftovers. So the first one that cleans up leaves its name.
   */
  async #checkOrigin(origin: string): Promise<void> {
    const at = { Bucket: this.#bucket, Key: ORIGIN_KEY };
    try {
      const put = { ...at, Body: origin, ContentType: 'text/plain', IfNoneMatch: '*' };
      await this.#client.send(new PutObjectCommand(put));
      return;
    } catch (error) {
      if (!['PreconditionFailed', 'ConditionalRequestConflict'].includes(nameOf(error))) {
        throw error;
      }
    }
    const { Body } = await this.#client.send(new GetObjectCommand(at));
    if ((await Body?.transformToString()) === origin) return;
    throw new Error(
      `The files in this bucket belong to another database, so none were deleted. If that is wrong, delete ${ORIGIN_KEY}`,
    );
  }

  async deleteLeftovers(knownOf: KnownFiles, changedBefore: number, origin: string): Promise<void> {
    await this.#checkOrigin(origin);
    for (const Prefix of ['uploads/', 'videos/']) {
      const pages = paginateListObjectsV2(
        { client: this.#client },
        { Bucket: this.#bucket, Prefix },
      );
      for await (const { Contents = [] } of pages) {
        // At most 1000 in each page.
        const old = Contents.flatMap(({ Key: key = '', LastModified }) =>
          LastModified && LastModified.getTime() < changedBefore && KEY.test(key) ? [key] : [],
        );
        if (old.length === 0) continue;
        const known = await knownOf(old);
        for (const key of old) if (!known.has(key)) await this.delete(key);
      }
    }
  }
}

const nameOf = (error: unknown) => (error instanceof Error ? error.name : '');
