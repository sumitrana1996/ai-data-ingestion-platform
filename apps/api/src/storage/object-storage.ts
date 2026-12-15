import { DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { AppConfig } from '../config.js';

/** Where uploaded files live. S3 in production and SeaweedFS locally; in memory for tests. */
export abstract class ObjectStorage {
  abstract readonly bucket: string;
  abstract put(key: string, body: Buffer, contentType?: string): Promise<void>;
  abstract delete(key: string): Promise<void>;
  /** Deletes every object under a prefix. Used when a source is removed. */
  abstract deletePrefix(prefix: string): Promise<number>;
  /** Keys under a prefix, in ascending order. */
  abstract list(prefix: string): Promise<string[]>;
}

export class S3ObjectStorage extends ObjectStorage {
  private readonly client: S3Client;
  readonly bucket: string;
  /** SSE-S3 is requested on AWS only. SeaweedFS rejects the header unless it has a key configured, which failed every upload. */
  private readonly serverSideEncryption: boolean;

  constructor(config: AppConfig) {
    super();
    this.bucket = config.S3_BUCKET;
    this.serverSideEncryption = !config.S3_ENDPOINT;
    this.client = new S3Client({
      region: config.S3_REGION,
      // Self-hosted S3 (SeaweedFS, MinIO) does not always understand the SDK's default CRC32 trailer checksums.
      ...(config.S3_ENDPOINT ? { requestChecksumCalculation: 'WHEN_REQUIRED' as const, responseChecksumValidation: 'WHEN_REQUIRED' as const } : {}),
      ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT, forcePathStyle: true } : {}),
      ...(config.S3_ACCESS_KEY_ID && config.S3_SECRET_ACCESS_KEY
        ? { credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY } }
        : {}),
    });
  }

  async put(key: string, body: Buffer, contentType?: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, ...(this.serverSideEncryption ? { ServerSideEncryption: 'AES256' as const } : {}) }),
    );
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys.sort();
  }

  async deletePrefix(prefix: string): Promise<number> {
    let deleted = 0;
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
      if (keys.length) {
        await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys } }));
        deleted += keys.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return deleted;
  }
}

export class InMemoryObjectStorage extends ObjectStorage {
  readonly bucket = 'test-bucket';
  readonly objects = new Map<string, { body: Buffer; contentType?: string }>();

  async put(key: string, body: Buffer, contentType?: string): Promise<void> {
    this.objects.set(key, { body, contentType });
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async deletePrefix(prefix: string): Promise<number> {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix));
    keys.forEach((k) => this.objects.delete(k));
    return keys.length;
  }
}
