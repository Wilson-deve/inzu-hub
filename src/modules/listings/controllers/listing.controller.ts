import type { Request as ExpressRequest } from 'express';
import {
  Body,
  Controller,
  Delete,
  Get,
  Middlewares,
  Patch,
  Path,
  Post,
  Request,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from '@tsoa/runtime';
import { expressAuthentication } from '../../../shared/middlewares/authentication.js';
import {
  loadTenantMembership,
  requireTenantRole,
} from '../../../shared/middlewares/tenantScope.js';
import type {
  CreateListingRequest,
  ListingResponse,
  SubmitListingRequest,
  CloseListingRequest,
  UpdateListingRequest,
} from '../dtos/listing.dto.js';
import { listingService } from '../services/listing.service.js';

@Route('listings')
@Tags('Listings')
export class ListingController extends Controller {
  /**
   * Public if published; tenant members also see their own drafts/pending listings.
   */
  @Get('/{id}')
  public async getById(
    @Request() req: ExpressRequest,
    @Path() id: string,
  ): Promise<ListingResponse> {
    // Optional auth: if caller sent a Bearer token, resolve their tenant context so they can view own drafts
    if (req.headers.authorization?.startsWith('Bearer ')) {
      try {
        await expressAuthentication(req, 'jwt');
        await loadTenantMembership(req);
      } catch {
        // Ignore invalid/unaffiliated auth on public GET; service enforces published-only visibility
      }
    }
    return listingService.getById(id);
  }

  /**
   * Create a new draft listing scoped to the authenticated caller's tenant.
   */
  @Post('/')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  @SuccessResponse('201', 'Created')
  public async create(@Body() body: CreateListingRequest): Promise<ListingResponse> {
    const created = await listingService.create(body);
    this.setStatus(201);
    return created;
  }

  /**
   * Edit an existing listing (owner agent or tenant admin).
   */
  @Patch('/{id}')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  public async update(
    @Path() id: string,
    @Body() body: UpdateListingRequest,
  ): Promise<ListingResponse> {
    return listingService.update(id, body);
  }

  /**
   * Soft-delete a draft or rejected listing (owner agent or tenant admin).
   */
  @Delete('/{id}')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  @SuccessResponse('204', 'No Content')
  public async remove(@Path() id: string): Promise<void> {
    await listingService.remove(id);
    this.setStatus(204);
  }

  /**
   * Submit a draft or rejected listing for review (auto-publishes if tenant is verified).
   */
  @Post('/{id}/submit')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  public async submit(
    @Path() id: string,
    @Body() body?: SubmitListingRequest,
  ): Promise<ListingResponse> {
    return listingService.submit(id, body);
  }

  /**
   * Close a published listing (cancels open viewing slots and active bookings).
   */
  @Post('/{id}/close')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  public async close(
    @Path() id: string,
    @Body() body: CloseListingRequest,
  ): Promise<ListingResponse> {
    return listingService.close(id, body);
  }
}
