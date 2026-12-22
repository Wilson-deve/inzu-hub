import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { listings } from '../../../db/schema/listings.js';
import type { ListingMedia } from '../../../db/schema/media.js';
import { env } from '../../../config/env.js';
import { getContext } from '../../../shared/context/request-context.js';
import {
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../../shared/errors/index.js';
import { mediaQueue } from '../../../shared/queue/queues.js';
import {
  ALLOWED_MEDIA_MIME_TYPES,
  buildOriginalMediaKey,
  createPresignedPut,
  deleteObject,
  getPublicUrl,
  headObject,
  MAX_MEDIA_BYTES,
  //   type AllowedMediaMimeType,
} from '../../../shared/storage/s3.js';
import type {
  CompleteMediaRequest,
  MediaItemResponse,
  PresignMediaRequest,
  PresignMediaResponse,
} from '../dtos/media.dto.js';
import { MediaRepository } from '../repositories/media.repository.js';

export const MAX_PHOTOS_PER_LISTING = 15;

export interface MediaListingOwnership {
  id: string;
  tenantId: string;
  createdBy: string;
}

export interface MediaServiceDeps {
  findListing(listingId: string): Promise<MediaListingOwnership | null>;
  presignPut: typeof createPresignedPut;
  head: typeof headObject;
  removeObject: typeof deleteObject;
  enqueueImageProcess(payload: {
    mediaId: string;
    listingId: string;
    storageKey: string;
  }): Promise<void>;
}

const defaultDeps: MediaServiceDeps = {
  async findListing(listingId: string): Promise<MediaListingOwnership | null> {
    const [row] = await db
      .select({
        id: listings.id,
        tenantId: listings.tenantId,
        createdBy: listings.createdBy,
      })
      .from(listings)
      .where(and(eq(listings.id, listingId), isNull(listings.deletedAt)))
      .limit(1);

    return row ?? null;
  },
  presignPut: createPresignedPut,
  head: headObject,
  removeObject: deleteObject,
  async enqueueImageProcess(payload): Promise<void> {
    await mediaQueue.add('image-process', payload);
  },
};

export function toMediaItemResponse(row: ListingMedia): MediaItemResponse {
  const fullKey = row.thumbKey ? row.thumbKey.replace(/\/thumb\.webp$/, '/full.webp') : null;
  return {
    id: row.id,
    listingId: row.listingId,
    storageKey: row.storageKey,
    thumbKey: row.thumbKey,
    publicUrl: row.status === 'ready' && fullKey ? getPublicUrl(fullKey) : null,
    thumbnailUrl: row.status === 'ready' && row.thumbKey ? getPublicUrl(row.thumbKey) : null,
    status: row.status,
    position: row.position,
    width: row.width,
    height: row.height,
    createdAt: row.createdAt.toISOString(),
  };
}

export class MediaService {
  constructor(
    private readonly mediaRepo: MediaRepository = new MediaRepository(),
    private readonly deps: MediaServiceDeps = defaultDeps,
  ) {}

  private async requireListingManager(listingId: string): Promise<MediaListingOwnership> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    if (!ctx.tenantId || !ctx.tenantRole) {
      throw new ForbiddenError('Active workspace membership required', ERROR_CODES.FORBIDDEN);
    }

    const listing = await this.deps.findListing(listingId);
    if (!listing || listing.tenantId !== ctx.tenantId) {
      throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
        listingId,
      });
    }

    if (ctx.tenantRole === 'agent' && listing.createdBy !== ctx.userId) {
      throw new ForbiddenError(
        'Agents can only manage photos on listings they created',
        ERROR_CODES.FORBIDDEN,
      );
    }

    return listing;
  }

  /**
   * Generates a presigned PUT URL and inserts a `status = 'uploaded'` media row.
   */
  public async presign(
    listingId: string,
    input: PresignMediaRequest,
  ): Promise<PresignMediaResponse> {
    await this.requireListingManager(listingId);

    if (!ALLOWED_MEDIA_MIME_TYPES.includes(input.contentType)) {
      throw new ValidationError(
        `Unsupported contentType. Allowed types: ${ALLOWED_MEDIA_MIME_TYPES.join(', ')}`,
      );
    }

    if (
      input.sizeBytes !== undefined &&
      (!Number.isInteger(input.sizeBytes) ||
        input.sizeBytes < 1 ||
        input.sizeBytes > MAX_MEDIA_BYTES)
    ) {
      throw new ValidationError(
        `File size must be between 1 byte and ${String(MAX_MEDIA_BYTES)} bytes (8 MB)`,
      );
    }

    const currentCount = await this.mediaRepo.countByListing(listingId);
    if (currentCount >= MAX_PHOTOS_PER_LISTING) {
      throw new ValidationError(
        `A listing can have at most ${String(MAX_PHOTOS_PER_LISTING)} photos`,
      );
    }

    const mediaId = randomUUID();
    const storageKey = buildOriginalMediaKey(listingId, mediaId);
    const presigned = await this.deps.presignPut(storageKey, input.contentType, MAX_MEDIA_BYTES);

    await this.mediaRepo.insert({
      id: mediaId,
      listingId,
      storageKey,
      status: 'uploaded',
      position: currentCount,
      contentHash: `pending:${mediaId}`,
    });

    return {
      mediaId,
      uploadUrl: presigned.url,
      storageKey: presigned.key,
      expiresIn: presigned.expiresIn,
      requiredHeaders: presigned.requiredHeaders,
    };
  }

  /**
   * Verifies the uploaded object exists in storage and is <= 8 MB (deletes and throws 400 if larger),
   * sets status = 'processing', and enqueues the `image-process` BullMQ job.
   */
  public async complete(
    listingId: string,
    input: CompleteMediaRequest,
  ): Promise<MediaItemResponse> {
    await this.requireListingManager(listingId);

    const media = await this.mediaRepo.findByIdAndListing(input.mediaId, listingId);
    if (!media) {
      throw new NotFoundError(`Media ${input.mediaId} not found`, ERROR_CODES.NOT_FOUND, {
        mediaId: input.mediaId,
      });
    }

    if (media.status === 'ready') {
      return toMediaItemResponse(media);
    }

    const objMeta = await this.deps.head(media.storageKey, env.S3_BUCKET);
    if (!objMeta.exists || objMeta.contentLength === null || objMeta.contentLength <= 0) {
      throw new ValidationError('Uploaded file was not found in storage or is empty');
    }

    // Enforce 8 MB hard cap; delete oversized object and return 400
    if (objMeta.contentLength > MAX_MEDIA_BYTES) {
      await this.deps.removeObject(media.storageKey, env.S3_BUCKET);
      await this.mediaRepo.deleteById(media.id);
      throw new ValidationError('Uploaded file exceeds the maximum allowed size of 8 MB');
    }

    const updated = await this.mediaRepo.update(media.id, {
      status: 'processing',
      ...(input.position !== undefined ? { position: input.position } : {}),
    });
    if (!updated) {
      throw new ConflictError('Failed to transition media to processing', ERROR_CODES.CONFLICT);
    }

    await this.deps.enqueueImageProcess({
      mediaId: updated.id,
      listingId: updated.listingId,
      storageKey: updated.storageKey,
    });

    return toMediaItemResponse(updated);
  }

  /**
   * Removes a media item from PostgreSQL and deletes its raw and public storage objects.
   */
  public async remove(listingId: string, mediaId: string): Promise<void> {
    await this.requireListingManager(listingId);

    const media = await this.mediaRepo.findByIdAndListing(mediaId, listingId);
    if (!media) {
      throw new NotFoundError(`Media ${mediaId} not found`, ERROR_CODES.NOT_FOUND, {
        mediaId,
      });
    }

    await this.mediaRepo.deleteById(media.id);
    await this.deps.removeObject(media.storageKey, env.S3_BUCKET);

    if (media.thumbKey) {
      const fullKey = media.thumbKey.replace(/\/thumb\.webp$/, '/full.webp');
      await this.deps.removeObject(media.thumbKey, env.S3_PUBLIC_BUCKET);
      await this.deps.removeObject(fullKey, env.S3_PUBLIC_BUCKET);
    }
  }
}

export const mediaService = new MediaService();
