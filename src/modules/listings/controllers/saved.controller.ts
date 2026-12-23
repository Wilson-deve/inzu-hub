import type { Request as ExpressRequest } from 'express';
import {
  Controller,
  Delete,
  Get,
  Path,
  Post,
  QueryParam,
  Request,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from '@tsoa/runtime';
import { getAuthenticatedUser } from '../../../shared/middlewares/tenantScope.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type { ListingSummary } from '../dtos/listing.dto.js';
import { savedService } from '../services/saved.service.js';

@Route()
@Tags('Listings')
export class SavedController extends Controller {
  /**
   * Idempotently save a published listing to the authenticated user's saved list (`POST /v1/listings/{id}/save`).
   */
  @Post('listings/{id}/save')
  @Security('jwt')
  public async saveListing(
    @Request() req: ExpressRequest,
    @Path() id: string,
  ): Promise<{ saved: true }> {
    const user = getAuthenticatedUser(req);
    return savedService.save(user.userId, id);
  }

  /**
   * Idempotently remove a listing from the authenticated user's saved list (`DELETE /v1/listings/{id}/save`).
   */
  @Delete('listings/{id}/save')
  @Security('jwt')
  @SuccessResponse('204', 'No Content')
  public async unsaveListing(@Request() req: ExpressRequest, @Path() id: string): Promise<void> {
    const user = getAuthenticatedUser(req);
    await savedService.unsave(user.userId, id);
    this.setStatus(204);
  }

  /**
   * List the authenticated user's saved published listings (`GET /v1/me/saved`).
   */
  @Get('me/saved')
  @Security('jwt')
  public async listSavedListings(
    @Request() req: ExpressRequest,
    @QueryParam() cursor?: string,
    /**
     * @isInt
     * @minimum 1
     * @maximum 50
     */
    @QueryParam() limit = 20,
  ): Promise<Page<ListingSummary>> {
    const user = getAuthenticatedUser(req);
    return savedService.listSaved(user.userId, cursor, limit);
  }
}
