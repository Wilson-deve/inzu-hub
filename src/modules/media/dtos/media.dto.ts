import type { AllowedMediaMimeType } from '../../../shared/storage/s3.js';

export type MediaStatus = 'uploaded' | 'processing' | 'ready' | 'failed';

export interface PresignMediaRequest {
  contentType: AllowedMediaMimeType;
  /**
   * Expected file size in bytes (1 byte to 8 MB)
   * @isInt
   * @minimum 1
   * @maximum 8388608
   */
  sizeBytes?: number;
}

export interface PresignMediaResponse {
  mediaId: string;
  uploadUrl: string;
  storageKey: string;
  expiresIn: number;
  requiredHeaders: Record<string, string>;
}

export interface CompleteMediaRequest {
  mediaId: string;
  /**
   * Optional display order position (0-based)
   * @isInt
   * @minimum 0
   * @maximum 14
   */
  position?: number;
}

export interface MediaItemResponse {
  id: string;
  listingId: string;
  storageKey: string;
  thumbKey: string | null;
  publicUrl: string | null;
  thumbnailUrl: string | null;
  status: MediaStatus;
  position: number;
  width: number | null;
  height: number | null;
  createdAt: string;
}
