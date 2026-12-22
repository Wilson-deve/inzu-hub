import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import {
  buildOriginalMediaKey,
  createPresignedPut,
  deleteObject,
  getPublicUrl,
  headObject,
  MAX_MEDIA_BYTES,
} from '../../src/shared/storage/s3.js';

const hasRealR2Endpoint =
  !env.S3_ENDPOINT.includes('localhost') && !env.S3_ENDPOINT.includes('127.0.0.1');

describe('S3 / Cloudflare R2 Storage Adapter (LST-02)', () => {
  it('formats getPublicUrl cleanly without duplicate slashes', () => {
    const url = getPublicUrl('listings/abc-123/media-456/thumb.webp');
    const expectedBase = env.S3_PUBLIC_BASE_URL.replace(/\/+$/, '');
    expect(url).toBe(`${expectedBase}/listings/abc-123/media-456/thumb.webp`);
  });

  it.runIf(hasRealR2Endpoint)(
    'presigns a PUT URL, uploads an image to the private R2 bucket, verifies headObject, and cleans up',
    async () => {
      const listingId = randomUUID();
      const mediaId = randomUUID();
      const key = buildOriginalMediaKey(listingId, mediaId);

      // 1x1 valid WebP binary payload
      const sampleWebp = Buffer.from(
        'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
        'base64',
      );

      try {
        const presigned = await createPresignedPut(key, 'image/webp', MAX_MEDIA_BYTES);
        expect(presigned.key).toBe(key);
        expect(presigned.expiresIn).toBe(600);

        // Upload directly to R2 via presigned PUT
        const uploadRes = await fetch(presigned.url, {
          method: 'PUT',
          headers: presigned.requiredHeaders,
          body: sampleWebp,
        });
        expect(uploadRes.status).toBe(200);

        // Verify metadata via headObject
        const meta = await headObject(key);
        expect(meta.exists).toBe(true);
        expect(meta.contentLength).toBe(sampleWebp.length);
        expect(meta.contentType).toBe('image/webp');
      } finally {
        await deleteObject(key);
      }

      const afterDelete = await headObject(key);
      expect(afterDelete.exists).toBe(false);
    },
  );
});
