import {
  Body,
  Controller,
  Middlewares,
  Path,
  Post,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from '@tsoa/runtime';
import { getContext } from '../../../shared/context/request-context.js';
import { ERROR_CODES, ForbiddenError } from '../../../shared/errors/index.js';
import { requireTenantRole } from '../../../shared/middlewares/tenantScope.js';
import type { CreateInviteRequest, InviteResponse } from '../dtos/agency.dto.js';
import { inviteService } from '../services/invite.service.js';

@Route()
@Tags('Tenants')
export class InviteController extends Controller {
  @Post('tenants/{id}/invites')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin'))
  @SuccessResponse('201', 'Created')
  public async createInvite(
    @Path() id: string,
    @Body() body: CreateInviteRequest,
  ): Promise<InviteResponse> {
    const ctx = getContext();
    // TEN-05: Cross-tenant isolation check
    if (!ctx || !ctx.tenantId || !ctx.userId) {
      throw new ForbiddenError('Tenant context required', ERROR_CODES.FORBIDDEN);
    }
    if (ctx.tenantId !== id) {
      throw new ForbiddenError('Cross-tenant access denied', ERROR_CODES.FORBIDDEN);
    }
    const created = await inviteService.create(id, ctx.userId, body);
    this.setStatus(201);
    return created;
  }

  @Post('invites/{token}/accept')
  @Security('jwt')
  public async acceptInvite(@Path() token: string): Promise<InviteResponse> {
    const ctx = getContext();
    if (!ctx || !ctx.userId) {
      throw new ForbiddenError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    return inviteService.accept(token, ctx.userId);
  }
}
