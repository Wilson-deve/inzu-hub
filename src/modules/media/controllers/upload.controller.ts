import {
  Body,
  Controller,
  Delete,
  Middlewares,
  Path,
  Post,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from '@tsoa/runtime';
import { requireTenantRole } from '../../../shared/middlewares/tenantScope.js';
import type {
  CompleteMediaRequest,
  MediaItemResponse,
  PresignMediaRequest,
  PresignMediaResponse,
} from '../dtos/media.dto.js';
import { mediaService } from '../services/media.service.js';

@Route('listings/{id}/media')
@Tags('Media')
export class UploadController extends Controller {
  /**
   * Request a presigned PUT URL to upload a listing photo (`jpeg`, `png`, `webp`, max 8 MB).
   */
  @Post('/presign')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  @SuccessResponse('201', 'Created')
  public async presign(
    @Path() id: string,
    @Body() body: PresignMediaRequest,
  ): Promise<PresignMediaResponse> {
    const result = await mediaService.presign(id, body);
    this.setStatus(201);
    return result;
  }

  /**
   * Confirm upload completion; verifies object existence & size <= 8 MB and queues image processing.
   */
  @Post('/complete')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  public async complete(
    @Path() id: string,
    @Body() body: CompleteMediaRequest,
  ): Promise<MediaItemResponse> {
    return mediaService.complete(id, body);
  }

  /**
   * Remove a photo from a listing and delete its storage objects.
   */
  @Delete('/{mediaId}')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  @SuccessResponse('204', 'No Content')
  public async remove(@Path() id: string, @Path() mediaId: string): Promise<void> {
    await mediaService.remove(id, mediaId);
    this.setStatus(204);
  }
}
