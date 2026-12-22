import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import sharp from 'sharp';
import { logger } from '../../../shared/middlewares/requestLogger.js';
import { getPrivateObjectBuffer, putPublicObject } from '../../../shared/storage/s3.js';
import { MediaRepository } from '../repositories/media.repository.js';

export interface ImageProcessJobData {
  mediaId: string;
  listingId: string;
  storageKey: string;
}

export interface ProcessedImageVariants {
  fullBuffer: Buffer;
  thumbBuffer: Buffer;
  width: number;
  height: number;
  contentHash: string;
}

export interface ImageProcessDeps {
  downloadOriginal(storageKey: string): Promise<Buffer>;
  uploadPublic(key: string, body: Buffer, contentType: string): Promise<void>;
}

const defaultDeps: ImageProcessDeps = {
  downloadOriginal: getPrivateObjectBuffer,
  uploadPublic: putPublicObject,
};

/**
 * Pure Sharp transformation pipeline:
 * 1. Auto-rotates based on EXIF orientation (`rotate()`)
 * 2. Strips all EXIF/GPS metadata (default Sharp behavior when `withMetadata()` is omitted)
 * 3. Generates a max-1280px wide WebP (`full.webp`) and a max-320px wide WebP (`thumb.webp`)
 * 4. Computes SHA-256 content hash of the normalized full WebP and extracts final width & height
 */
export async function transformImageVariants(rawBuffer: Buffer): Promise<ProcessedImageVariants> {
  // Orient once via EXIF and materialize a clean metadata-free buffer
  const orientedBuffer = await sharp(rawBuffer).rotate().toBuffer();

  const fullResult = await sharp(orientedBuffer)
    .resize({ width: 1280, withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer({ resolveWithObject: true });

  const thumbBuffer = await sharp(orientedBuffer)
    .resize({ width: 320, withoutEnlargement: true })
    .webp({ quality: 75 })
    .toBuffer();

  const contentHash = createHash('sha256').update(fullResult.data).digest('hex');

  return {
    fullBuffer: fullResult.data,
    thumbBuffer,
    width: fullResult.info.width,
    height: fullResult.info.height,
    contentHash,
  };
}

export class ImageProcessJobHandler {
  constructor(
    private readonly mediaRepo: MediaRepository = new MediaRepository(),
    private readonly deps: ImageProcessDeps = defaultDeps,
  ) {}

  /**
   * Processes a single media item idempotently.
   * On final failure (`isFinalAttempt === true`), marks `listing_media.status = 'failed'`.
   */
  public async process(
    data: ImageProcessJobData,
    isFinalAttempt = true,
  ): Promise<{ mediaId: string; fullKey: string; thumbKey: string; contentHash: string }> {
    const { mediaId, listingId, storageKey } = data;
    const fullKey = `listings/${listingId}/${mediaId}/full.webp`;
    const thumbKey = `listings/${listingId}/${mediaId}/thumb.webp`;

    try {
      const existing = await this.mediaRepo.findByIdAndListing(mediaId, listingId);
      if (!existing) {
        logger.warn({ mediaId, listingId }, 'Media record deleted before processing; skipping');
        return { mediaId, fullKey, thumbKey, contentHash: '' };
      }

      const rawBuffer = await this.deps.downloadOriginal(storageKey);
      const variants = await transformImageVariants(rawBuffer);

      await Promise.all([
        this.deps.uploadPublic(fullKey, variants.fullBuffer, 'image/webp'),
        this.deps.uploadPublic(thumbKey, variants.thumbBuffer, 'image/webp'),
      ]);

      await this.mediaRepo.update(mediaId, {
        status: 'ready',
        thumbKey,
        contentHash: variants.contentHash,
        width: variants.width,
        height: variants.height,
      });

      return {
        mediaId,
        fullKey,
        thumbKey,
        contentHash: variants.contentHash,
      };
    } catch (err: unknown) {
      if (isFinalAttempt) {
        await this.mediaRepo.update(mediaId, { status: 'failed' });
      }
      throw err;
    }
  }

  /**
   * BullMQ Job processor entry point (`name: "image-process"`).
   */
  public async handleBullJob(job: Job<ImageProcessJobData>): Promise<unknown> {
    const maxAttempts = job.opts.attempts ?? 5;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
    return this.process(job.data, isFinalAttempt);
  }
}

export const imageProcessJobHandler = new ImageProcessJobHandler();
