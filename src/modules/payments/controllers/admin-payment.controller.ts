import { Controller, Get, QueryParams, Route, Security, Tags } from 'tsoa';
import type { Page } from '../../../shared/utils/pagination.js';
import type {
  AdminDepositItemDto,
  AdminLedgerTransactionItemDto,
  AdminListDepositsQuery,
  AdminListLedgerTransactionsQuery,
} from '../dtos/payment.dto.js';
import { paymentReadService } from '../services/payment-read.service.js';

@Route('admin')
@Tags('Admin')
export class AdminPaymentController extends Controller {
  /**
   * ADM-04: Read-only paginated list of deposits for platform admins (`GET /v1/admin/deposits`).
   */
  @Get('deposits')
  @Security('jwt', ['platform_admin'])
  public async listDeposits(
    @QueryParams() query: AdminListDepositsQuery,
  ): Promise<Page<AdminDepositItemDto>> {
    return paymentReadService.listAdminDeposits(query);
  }

  /**
   * ADM-04: Read-only paginated list of double-entry ledger transactions with their entries and `balanced: true` flag (`GET /v1/admin/ledger/transactions`).
   */
  @Get('ledger/transactions')
  @Security('jwt', ['platform_admin'])
  public async listLedgerTransactions(
    @QueryParams() query: AdminListLedgerTransactionsQuery,
  ): Promise<Page<AdminLedgerTransactionItemDto>> {
    return paymentReadService.listAdminLedgerTransactions(query);
  }
}
