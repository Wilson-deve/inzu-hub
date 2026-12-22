import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../config/env.js';

export const PRESIGN_EXPIRES_SECONDS = 600;
export const MAX_MEDIA_BYTES = 8 * 1024 * 1024; // 8 MB

export const ALLOWED_MEDIA_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export type AllowedMediaMimeType = (typeof ALLOWED_MEDIA_MIME_TYPES)[number];

export interface PresignedPutResult {
  url: string;
  key: string;
  expiresIn: number;
  requiredHeaders: Record<string, string>;
}

export interface HeadObjectResult {
  exists: boolean;
  contentLength: number | null;
  contentType: string | null;
  etag: string | null;
}

export function createS3Client(): S3Client {
  return new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY,
      secretAccessKey: env.S3_SECRET_KEY,
    },
  });
}

export const s3Client: S3Client = createS3Client();

/**
 * Builds the canonical private storage key for raw uploaded originals:
 * `listings/{listingId}/{mediaId}/original`
 */
export function buildOriginalMediaKey(listingId: string, mediaId: string): string {
  return `listings/${listingId}/${mediaId}/original`;
}

/**
 * Generates a presigned PUT URL against the private `S3_BUCKET` expiring in 600 seconds.
 */
export async function createPresignedPut(
  key: string,
  contentType: AllowedMediaMimeType,
  maxBytes: number = MAX_MEDIA_BYTES,
  client: S3Client = s3Client,
): Promise<PresignedPutResult> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_MEDIA_BYTES) {
    throw new Error(`maxBytes must be between 1 and ${String(MAX_MEDIA_BYTES)}`);
  }

  const command = new PutObjectCommand({
    Bucket: env.S3_BUCKET,
    Key: key,
    ContentType: contentType,
  });

  const url = await getSignedUrl(client, command, {
    expiresIn: PRESIGN_EXPIRES_SECONDS,
  });

  return {
    url,
    key,
    expiresIn: PRESIGN_EXPIRES_SECONDS,
    requiredHeaders: {
      'Content-Type': contentType,
    },
  };
}

/**
 * Checks object existence, byte size, and content-type in `S3_BUCKET` (or a specified bucket).
 */
export async function headObject(
  key: string,
  bucket: string = env.S3_BUCKET,
  client: S3Client = s3Client,
): Promise<HeadObjectResult> {
  try {
    const res = await client.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
    );

    return {
      exists: true,
      contentLength: res.ContentLength ?? null,
      contentType: res.ContentType ?? null,
      etag: res.ETag ?? null,
    };
  } catch (err: unknown) {
    const statusCode =
      typeof err === 'object' && err !== null && '$metadata' in err
        ? (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
        : undefined;

    if (statusCode === 404 || (err instanceof Error && err.name === 'NotFound')) {
      return {
        exists: false,
        contentLength: null,
        contentType: null,
        etag: null,
      };
    }

    throw err;
  }
}

/**
 * Downloads a raw object from the private bucket into a Buffer (used by the Sharp image worker).
 */
export async function getPrivateObjectBuffer(
  key: string,
  client: S3Client = s3Client,
): Promise<Buffer> {
  const res = await client.send(
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: key,
    }),
  );

  if (!res.Body) {
    throw new Error(`Empty response body for private object: ${key}`);
  }

  const byteArray = await res.Body.transformToByteArray();
  return Buffer.from(byteArray);
}

/**
 * Uploads a processed WebP variant to `S3_PUBLIC_BUCKET` with immutable cache headers.
 */
export async function putPublicObject(
  key: string,
  body: Buffer,
  contentType = 'image/webp',
  client: S3Client = s3Client,
): Promise<void> {
  await client.send(
    new PutObjectCommand({
      Bucket: env.S3_PUBLIC_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable',
    }),
  );
}

/**
 * Deletes an object from the specified bucket (defaults to `S3_BUCKET`).
 */
export async function deleteObject(
  key: string,
  bucket: string = env.S3_BUCKET,
  client: S3Client = s3Client,
): Promise<void> {
  await client.send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: key,
    }),
  );
}

/**
 * Builds the public CDN URL for a processed object key (`S3_PUBLIC_BASE_URL + '/' + key`).
 */
export function getPublicUrl(key: string): string {
  const normalizedBase = env.S3_PUBLIC_BASE_URL.replace(/\/+$/, '');
  const normalizedKey = key.replace(/^\/+/, '');
  return `${normalizedBase}/${normalizedKey}`;
}
