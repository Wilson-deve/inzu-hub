import {
  Body,
  Controller,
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
import type { Request as ExpressRequest } from 'express';
import { getContext } from '../../../shared/context/request-context.js';
import { ERROR_CODES, ForbiddenError } from '../../../shared/errors/index.js';
import {
  getAuthenticatedUser,
  requireTenantRole,
} from '../../../shared/middlewares/tenantScope.js';
import type {
  CreateTenantRequest,
  TenantResponse,
  UpdateTenantRequest,
} from '../dtos/agency.dto.js';
import { agencyService } from '../services/agency.service.js';

@Route('tenants')
@Tags('Tenants')
export class AgencyController extends Controller {
  @Post('/')
  @Security('jwt')
  @SuccessResponse('201', 'Created')
  public async createTenant(@Body() body: CreateTenantRequest): Promise<TenantResponse> {
    const ctx = getContext();
    if (!ctx || !ctx.userId) {
      throw new ForbiddenError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    const result = await agencyService.create(ctx.userId, body);
    this.setStatus(201);
    return result;
  }

  @Get('/{id}')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  public async getTenant(
    @Path() id: string,
    @Request() req: ExpressRequest,
  ): Promise<TenantResponse> {
    const user = getAuthenticatedUser(req);

    // Platform admins can view any tenant (admin oversight)
    if (user.systemRole === 'platform_admin') {
      return agencyService.get(id);
    }

    // TEN-05: Cross-tenant isolation check for regular users
    const ctx = getContext();
    if (!ctx || !ctx.tenantId) {
      throw new ForbiddenError('Tenant context required', ERROR_CODES.FORBIDDEN);
    }
    if (ctx.tenantId !== id) {
      throw new ForbiddenError('Cross-tenant access denied', ERROR_CODES.FORBIDDEN);
    }
    return agencyService.get(id);
  }

  @Patch('/{id}')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin'))
  public async updateTenant(
    @Path() id: string,
    @Body() body: UpdateTenantRequest,
  ): Promise<TenantResponse> {
    const ctx = getContext();
    // TEN-05: Cross-tenant isolation check
    if (!ctx || !ctx.tenantId || !ctx.userId) {
      throw new ForbiddenError('Tenant context required', ERROR_CODES.FORBIDDEN);
    }
    if (ctx.tenantId !== id) {
      throw new ForbiddenError('Cross-tenant access denied', ERROR_CODES.FORBIDDEN);
    }
    return agencyService.update(id, ctx.userId, body);
  }
}
