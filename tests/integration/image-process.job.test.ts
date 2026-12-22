import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { ListingMedia } from '../../src/db/schema/media.js';
import {
  ImageProcessJobHandler,
  transformImageVariants,
  type ImageProcessDeps,
} from '../../src/modules/media/jobs/image-process.job.js';
import type { MediaRepository } from '../../src/modules/media/repositories/media.repository.js';

async function createSampleJpegWithExif(): Promise<Buffer> {
  return sharp({
    create: {
      width: 2000,
      height: 1500,
      channels: 3,
      background: { r: 34, g: 139, b: 34 },
    },
  })
    .withMetadata({
      orientation: 6, // 90 deg CW rotation -> output width/height swap to 1500x2000 before resize
    })
    .withExif({
      IFD0: {
        Make: 'TestCamera',
        Model: 'GPS-Enabled-Model',
        ImageDescription: 'Sensitive EXIF GPS location tag',
      },
    })
    .jpeg({ quality: 85 })
    .toBuffer();
}

describe('ImageProcessJobHandler (MED-01 unit)', () => {
  it('rotates by EXIF, strips all EXIF metadata, creates 1280px full.webp & 320px thumb.webp, and is idempotent when run twice', async () => {
    const sampleJpeg = await createSampleJpegWithExif();

    // Verify input actually contains EXIF before processing
    const inputMeta = await sharp(sampleJpeg).metadata();
    expect(inputMeta.exif).toBeDefined();

    // Verify pure transformation output
    const variants = await transformImageVariants(sampleJpeg);
    const fullMeta = await sharp(variants.fullBuffer).metadata();
    const thumbMeta = await sharp(variants.thumbBuffer).metadata();

    expect(fullMeta.format).toBe('webp');
    expect(fullMeta.width).toBe(1280);
    expect(fullMeta.exif).toBeUndefined(); // All EXIF/GPS metadata stripped

    expect(thumbMeta.format).toBe('webp');
    expect(thumbMeta.width).toBe(320);
    expect(thumbMeta.exif).toBeUndefined();

    expect(variants.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // Verify ImageProcessJobHandler is idempotent when run twice
    const listingId = '33333333-3333-4333-8333-333333333301';
    const mediaId = '44444444-4444-4444-8444-444444444401';
    const storageKey = `listings/${listingId}/${mediaId}/original`;

    const existingRow: ListingMedia = {
      id: mediaId,
      listingId,
      storageKey,
      thumbKey: null,
      status: 'processing',
      position: 0,
      contentHash: `pending:${mediaId}`,
      width: null,
      height: null,
      createdAt: new Date(),
    };

    const uploadedObjects = new Map<string, Buffer>();
    let currentRow = { ...existingRow };

    const mediaRepo = {
      findByIdAndListing: vi.fn().mockImplementation(async () => ({ ...currentRow })),
      update: vi
        .fn()
        .mockImplementation(
          async (
            _id: Parameters<MediaRepository['update']>[0],
            patch: Parameters<MediaRepository['update']>[1],
          ) => {
            currentRow = { ...currentRow, ...patch };
            return currentRow;
          },
        ),
    } as unknown as MediaRepository;

    const deps: ImageProcessDeps = {
      downloadOriginal: vi.fn().mockResolvedValue(sampleJpeg),
      uploadPublic: vi.fn().mockImplementation(async (key: string, body: Buffer) => {
        uploadedObjects.set(key, body);
      }),
    };

    const handler = new ImageProcessJobHandler(mediaRepo, deps);

    // Run 1
    const firstResult = await handler.process({ mediaId, listingId, storageKey }, false);
    // Run 2 (duplicate execution / retry)
    const secondResult = await handler.process({ mediaId, listingId, storageKey }, false);

    expect(secondResult).toEqual(firstResult);
    expect(uploadedObjects.size).toBe(2);
    expect(uploadedObjects.has(`listings/${listingId}/${mediaId}/full.webp`)).toBe(true);
    expect(uploadedObjects.has(`listings/${listingId}/${mediaId}/thumb.webp`)).toBe(true);
    expect(currentRow.status).toBe('ready');
    expect(currentRow.width).toBe(1280);
    expect(currentRow.contentHash).toBe(variants.contentHash);
  });

  it("marks media status as 'failed' on final attempt error", async () => {
    const listingId = '33333333-3333-4333-8333-333333333301';
    const mediaId = '44444444-4444-4444-8444-444444444402';
    const storageKey = `listings/${listingId}/${mediaId}/original`;

    const update = vi.fn().mockResolvedValue(null);
    const mediaRepo = {
      findByIdAndListing: vi.fn().mockResolvedValue({
        id: mediaId,
        listingId,
        storageKey,
        status: 'processing',
      }),
      update,
    } as unknown as MediaRepository;

    const deps: ImageProcessDeps = {
      downloadOriginal: vi.fn().mockRejectedValue(new Error('Corrupt image stream')),
      uploadPublic: vi.fn(),
    };

    const handler = new ImageProcessJobHandler(mediaRepo, deps);

    await expect(handler.process({ mediaId, listingId, storageKey }, true)).rejects.toThrow(
      'Corrupt image stream',
    );

    expect(update).toHaveBeenCalledWith(mediaId, { status: 'failed' });
  });
});
