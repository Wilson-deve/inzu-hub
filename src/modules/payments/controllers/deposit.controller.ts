import type { Request as ExpressRequest } from 'express';
import {
  Body,
  Controller,
  Get,
  Header,
  Middlewares,
  Path,
  Post,
  Request,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from 'tsoa';
import { getContext } from '../../../shared/context/request-context.js';
import { idempotencyMiddleware } from '../../../shared/middlewares/idempotency.js';
import {
  getAuthenticatedUser,
  loadTenantMembership,
} from '../../../shared/middlewares/tenantScope.js';
import type {
  DepositSummaryResponse,
  InitiateDepositRequest,
  InitiateDepositResponse,
} from '../dtos/payment.dto.js';
import { depositService } from '../services/deposit.service.js';

@Route()
@Tags('Payments')
export class DepositController extends Controller {
  /**
   * PAY-01: Initiate an MTN MoMo Request-to-Pay deposit for a held booking (`POST /v1/bookings/{id}/deposit`).
   */
  @Post('bookings/{id}/deposit')
  @Security('jwt')
  @Middlewares(idempotencyMiddleware())
  @SuccessResponse('202', 'Accepted')
  public async initiateDeposit(
    @Request() req: ExpressRequest,
    @Path() id: string,
    @Header('Idempotency-Key') idempotencyKey: string,
    @Body() body?: InitiateDepositRequest,
  ): Promise<InitiateDepositResponse> {
    const user = getAuthenticatedUser(req);
    const deposit = await depositService.initiate(id, user.userId, body?.phone, idempotencyKey);
    this.setStatus(202);
    return {
      depositId: deposit.id,
      status: 'pending',
    };
  }

  /**
   * Get a single deposit status (`GET /v1/deposits/{id}`) — Payer, tenant members, or platform admin.
   */
  @Get('deposits/{id}')
  @Security('jwt')
  public async getDeposit(
    @Request() req: ExpressRequest,
    @Path() id: string,
  ): Promise<DepositSummaryResponse> {
    const user = getAuthenticatedUser(req);
    try {
      await loadTenantMembership(req);
    } catch {
      // Payer or platform admin without workspace membership
    }
    const ctx = getContext();
    const deposit = await depositService.get(id, {
      userId: user.userId,
      ...(ctx?.tenantId !== undefined ? { tenantId: ctx.tenantId } : {}),
      ...(ctx?.systemRole !== undefined ? { systemRole: ctx.systemRole } : {}),
    });

    return {
      id: deposit.id,
      status: deposit.status,
      amountRwf: deposit.amountRwf,
      bookingId: deposit.bookingId,
      updatedAt: deposit.updatedAt,
    };
  }
}
