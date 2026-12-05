import { S3Client, PutObjectCommand, GetObjectCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { config } from './config.js';
import { log } from './trace.js';

export const s3 = new S3Client({
  endpoint: config.s3.endpoint,
  region: config.s3.region,
  forcePathStyle: true,
  credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
});
const Bucket = config.s3.bucket;

export async function ensureBucket() {
  for (let i = 0; i < 60; i++) {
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


