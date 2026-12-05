import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CreateBucketCommand, DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { config } from './config.js';
import { log } from './trace.js';

// Files (sheet images, upload chunks, admit-card PDFs, result snapshots) live
// in S3-compatible object storage. Keys are deterministic, so a retried write
// overwrites identical bytes instead of creating a second object.
export const s3 = new S3Client({
  endpoint: config.s3.endpoint,
  region: config.s3.region,
  forcePathStyle: true,
  credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
});
const Bucket = config.s3.bucket;

export async function ensureBucket() {
  for (let i = 0; i < 30; i++) {
    try {
      await s3.send(new CreateBucketCommand({ Bucket }));
      return;
    } catch (e: any) {
      if (e?.name === 'BucketAlreadyOwnedByYou' || e?.name === 'BucketAlreadyExists' || e?.Code === 'BucketAlreadyOwnedByYou') return;
      log.warn({ err: String(e?.name ?? e) }, 'object store not ready, retrying');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

export async function putObject(key: string, body: Buffer | string, contentType = 'application/octet-stream') {
  await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
}

export async function getObject(key: string): Promise<Buffer> {
  const r = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
  return Buffer.from(await r.Body!.transformToByteArray());
}

export async function objectExists(key: string) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

/** Test-only reset helper. */
export async function deletePrefix(prefix: string) {
  let token: string | undefined;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
    const keys = (r.Contents ?? []).map((c) => ({ Key: c.Key! }));
    if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys } }));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
}
