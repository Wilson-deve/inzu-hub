import {
  Body,
  Controller,
  Get,
  Middlewares,
  Patch,
  Path,
  QueryParams,
  Route,
  Security,
  Tags,
} from '@tsoa/runtime';
import { getContext } from '../../../shared/context/request-context.js';
import { ERROR_CODES, ForbiddenError, NotFoundError } from '../../../shared/errors/index.js';
import { requireTenantRole } from '../../../shared/middlewares/tenantScope.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type {
  ListMembersQuery,
  TenantMemberResponse,
  UpdateMemberRequest,
} from '../dtos/agency.dto.js';
import { memberRepository } from '../repositories/member.repository.js';
import { memberService } from '../services/member.service.js';

@Route('tenants')
@Tags('Tenants')
export class MemberController extends Controller {
  @Get('/{id}/members')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin'))
  public async listMembers(
    @Path() id: string,
    @QueryParams() query: ListMembersQuery,
  ): Promise<Page<TenantMemberResponse>> {
    const ctx = getContext();
    // TEN-05: Cross-tenant isolation check
    if (!ctx || !ctx.tenantId || !ctx.userId) {
      throw new ForbiddenError('Tenant context required', ERROR_CODES.FORBIDDEN);
    }
    if (ctx.tenantId !== id) {
      throw new ForbiddenError('Cross-tenant access denied', ERROR_CODES.FORBIDDEN);
    }
    return memberService.list(id, ctx.userId, query.cursor, query.limit ?? 20);
  }

  @Patch('/{id}/members/{userId}')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin'))
  public async updateMember(
    @Path() id: string,
    @Path() userId: string,
    @Body() body: UpdateMemberRequest,
  ): Promise<TenantMemberResponse> {
    const ctx = getContext();
    // TEN-05: Cross-tenant isolation check
    if (!ctx || !ctx.tenantId || !ctx.userId) {
      throw new ForbiddenError('Tenant context required', ERROR_CODES.FORBIDDEN);
    }
    if (ctx.tenantId !== id) {
      throw new ForbiddenError('Cross-tenant access denied', ERROR_CODES.FORBIDDEN);
    }

    // Look up the member by tenant + userId to get the memberId
    const member = await memberRepository.findByTenantAndUser(id, userId);
    if (!member) {
      throw new NotFoundError('Member not found', ERROR_CODES.NOT_FOUND);
    }

    return memberService.update(id, member.id, ctx.userId, body);
  }
}
