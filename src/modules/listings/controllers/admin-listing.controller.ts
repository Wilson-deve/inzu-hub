import {
  Body,
  Controller,
  Get,
  Path,
  Post,
  QueryParams,
  Route,
  Security,
  Tags,
} from '@tsoa/runtime';
import type { Page } from '../../../shared/utils/pagination.js';
import type { TenantResponse } from '../../agencies/dtos/agency.dto.js';
import { agencyService } from '../../agencies/services/agency.service.js';
import type {
  AdminListListingsQuery,
  ApproveListingRequest,
  ListingResponse,
} from '../dtos/listing.dto.js';
import {
  listingReviewService,
  type ModerationQueueItemDto,
} from '../services/listing-review.service.js';

export interface RejectListingRequest {
  /**
   * Required rejection reason (10-500 chars)
   * @minLength 10
   * @maxLength 500
   */
  reason: string;
}

@Route('admin')
@Tags('Admin')
export class AdminListingController extends Controller {
  /**
   * List listings for platform admin moderation (defaults to status = 'pending_review').
   */
  @Get('listings')
  @Security('jwt', ['platform_admin'])
  public async listListings(
    @QueryParams() query: AdminListListingsQuery,
  ): Promise<Page<ModerationQueueItemDto>> {
    return listingReviewService.queue(query);
  }

  /**
   * Approve a pending_review listing -> published (writes listing_reviews + audit_log).
   */
  @Post('listings/{id}/approve')
  @Security('jwt', ['platform_admin'])
  public async approveListing(
    @Path() id: string,
    @Body() body?: ApproveListingRequest,
  ): Promise<ListingResponse> {
    const result = await listingReviewService.approve(id, body?.note);
    return result.listing;
  }

  /**
   * Reject a pending_review listing -> rejected with reason (writes listing_reviews + audit_log).
   */
  @Post('listings/{id}/reject')
  @Security('jwt', ['platform_admin'])
  public async rejectListing(
    @Path() id: string,
    @Body() body: RejectListingRequest,
  ): Promise<ListingResponse> {
    const result = await listingReviewService.reject(id, body.reason);
    return result.listing;
  }

  /**
   * Verify a tenant workspace (sets verified_at so future submissions auto-publish).
   */
  @Post('tenants/{id}/verify')
  @Security('jwt', ['platform_admin'])
  public async verifyTenant(@Path() id: string): Promise<TenantResponse> {
    return agencyService.verify(id, true);
  }
}
