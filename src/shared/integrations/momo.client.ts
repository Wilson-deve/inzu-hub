import { env } from '../../config/env.js';
import { ERROR_CODES, ServiceUnavailableError, ValidationError } from '../errors/index.js';

export interface MomoClientConfig {
  baseUrl: string;
  subscriptionKey: string;
  apiUser: string;
  apiKey: string;
  targetEnvironment: string;
  callbackUrl?: string;
  timeoutMs?: number;
  retryBaseDelayMs?: number;
}

export interface RequestToPayInput {
  amountRwf: number;
  phone: string;
  externalId: string;
  referenceId: string;
}

export type MomoTransferStatus = 'PENDING' | 'SUCCESSFUL' | 'FAILED';

export interface RequestToPayStatusResult {
  referenceId: string;
  status: MomoTransferStatus;
  financialTransactionId?: string;
  reason?: string;
}

interface TokenCacheEntry {
  accessToken: string;
  expiresAtMs: number;
}

function normalizeMsisdn(phone: string): string {
  return phone.trim().replace(/^\+/, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableNetworkOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return (
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    err.name === 'TypeError' ||
    /timeout|network|fetch failed|econnreset|econnrefused/i.test(err.message)
  );
}

export class MomoClient {
  private readonly config: Required<
    Pick<
      MomoClientConfig,
      | 'baseUrl'
      | 'subscriptionKey'
      | 'apiUser'
      | 'apiKey'
      | 'targetEnvironment'
      | 'timeoutMs'
      | 'retryBaseDelayMs'
    >
  > & { callbackUrl?: string };

  private cachedToken: TokenCacheEntry | null = null;
  private inflightTokenPromise: Promise<string> | null = null;

  constructor(
    config?: Partial<MomoClientConfig>,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.config = {
      baseUrl: (config?.baseUrl ?? env.MOMO_BASE_URL).replace(/\/+$/, ''),
      subscriptionKey: config?.subscriptionKey ?? env.MOMO_SUBSCRIPTION_KEY,
      apiUser: config?.apiUser ?? env.MOMO_API_USER,
      apiKey: config?.apiKey ?? env.MOMO_API_KEY,
      targetEnvironment: config?.targetEnvironment ?? env.MOMO_TARGET_ENVIRONMENT,
      ...(config?.callbackUrl !== undefined
        ? { callbackUrl: config.callbackUrl }
        : env.MOMO_CALLBACK_URL !== undefined
          ? { callbackUrl: env.MOMO_CALLBACK_URL }
          : {}),
      timeoutMs: config?.timeoutMs ?? 8_000,
      retryBaseDelayMs: config?.retryBaseDelayMs ?? 200,
    };
  }

  /**
   * Fetches an OAuth2 bearer token from MTN MoMo Collections (`/collection/token/`)
   * and caches it until 60 seconds before expiration.
   */
  public async getToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAtMs - 60_000 > now) {
      return this.cachedToken.accessToken;
    }

    if (this.inflightTokenPromise) {
      return this.inflightTokenPromise;
    }

    this.inflightTokenPromise = (async () => {
      try {
        const basicCredentials = Buffer.from(
          `${this.config.apiUser}:${this.config.apiKey}`,
          'utf8',
        ).toString('base64');

        const response = await this.fetchFn(`${this.config.baseUrl}/collection/token/`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicCredentials}`,
            'Ocp-Apim-Subscription-Key': this.config.subscriptionKey,
          },
          signal: AbortSignal.timeout(this.config.timeoutMs),
        });

        if (!response.ok) {
          throw new ServiceUnavailableError(
            `MoMo token request failed with HTTP ${String(response.status)}`,
            ERROR_CODES.PROVIDER_ERROR,
          );
        }

        const data = (await response.json()) as {
          access_token?: string;
          expires_in?: number | string;
        };

        if (!data.access_token || typeof data.access_token !== 'string') {
          throw new ServiceUnavailableError(
            'MoMo token response missing access_token',
            ERROR_CODES.PROVIDER_ERROR,
          );
        }

        const expiresInSec =
          typeof data.expires_in === 'number' ? data.expires_in : Number(data.expires_in ?? 3600);

        this.cachedToken = {
          accessToken: data.access_token,
          expiresAtMs: Date.now() + (Number.isFinite(expiresInSec) ? expiresInSec : 3600) * 1000,
        };

        return data.access_token;
      } catch (err: unknown) {
        if (err instanceof ServiceUnavailableError) {
          throw err;
        }
        throw new ServiceUnavailableError(
          'MoMo authentication request timed out or failed',
          ERROR_CODES.PROVIDER_ERROR,
        );
      } finally {
        this.inflightTokenPromise = null;
      }
    })();

    return this.inflightTokenPromise;
  }

  /**
   * Initiates a Request-to-Pay prompt (`POST /collection/v1_0/requesttopay`).
   * Uses our pre-stored `referenceId` (UUID) as `X-Reference-Id`.
   * NEVER auto-retries on timeout/5xx so a slow network response cannot trigger a duplicate charge.
   */
  public async requestToPay(input: RequestToPayInput): Promise<{ referenceId: string }> {
    const token = await this.getToken();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'X-Reference-Id': input.referenceId,
      'X-Target-Environment': this.config.targetEnvironment,
      'Ocp-Apim-Subscription-Key': this.config.subscriptionKey,
      'Content-Type': 'application/json',
    };

    if (this.config.callbackUrl) {
      headers['X-Callback-Url'] = this.config.callbackUrl;
    }

    const body = JSON.stringify({
      amount: String(Math.round(input.amountRwf)),
      currency: 'RWF',
      externalId: input.externalId,
      payer: {
        partyIdType: 'MSISDN',
        partyId: normalizeMsisdn(input.phone),
      },
      payerMessage: 'InzuHub viewing deposit',
      payeeNote: `Booking ${input.externalId}`,
    });

    let response: Response;
    try {
      response = await this.fetchFn(`${this.config.baseUrl}/collection/v1_0/requesttopay`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch {
      throw new ServiceUnavailableError(
        'MoMo requestToPay timed out or encountered a network error',
        ERROR_CODES.PROVIDER_ERROR,
      );
    }

    if (response.status === 202 || response.status === 200) {
      return { referenceId: input.referenceId };
    }

    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      throw new ValidationError(
        `MoMo rejected payment request with HTTP ${String(response.status)}`,
        undefined,
        ERROR_CODES.PROVIDER_REJECTED,
      );
    }

    throw new ServiceUnavailableError(
      `MoMo requestToPay returned HTTP ${String(response.status)}`,
      ERROR_CODES.PROVIDER_ERROR,
    );
  }

  /**
   * Checks the status of an existing Request-to-Pay (`GET /collection/v1_0/requesttopay/{referenceId}`).
   * Because status checks are idempotent, transient timeouts and 5xx errors are retried with exponential backoff.
   */
  public async getRequestToPayStatus(
    referenceId: string,
    maxAttempts = 3,
  ): Promise<RequestToPayStatusResult> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const token = await this.getToken();

        const response = await this.fetchFn(
          `${this.config.baseUrl}/collection/v1_0/requesttopay/${encodeURIComponent(referenceId)}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              'X-Target-Environment': this.config.targetEnvironment,
              'Ocp-Apim-Subscription-Key': this.config.subscriptionKey,
            },
            signal: AbortSignal.timeout(this.config.timeoutMs),
          },
        );

        if (response.ok) {
          const data = (await response.json()) as {
            status?: string;
            financialTransactionId?: string;
            reason?: string;
          };

          const status = (data.status ?? 'PENDING').toUpperCase() as MomoTransferStatus;
          return {
            referenceId,
            status,
            ...(data.financialTransactionId !== undefined
              ? { financialTransactionId: data.financialTransactionId }
              : {}),
            ...(data.reason !== undefined ? { reason: data.reason } : {}),
          };
        }

        // Only retry 429 or 5xx responses
        if (response.status >= 500 || response.status === 429) {
          lastError = new ServiceUnavailableError(
            `MoMo status check returned HTTP ${String(response.status)}`,
            ERROR_CODES.PROVIDER_ERROR,
          );
        } else {
          throw new ServiceUnavailableError(
            `MoMo status check failed with HTTP ${String(response.status)}`,
            ERROR_CODES.PROVIDER_ERROR,
          );
        }
      } catch (err: unknown) {
        if (!isRetryableNetworkOrTimeoutError(err) && !(err instanceof ServiceUnavailableError)) {
          throw err;
        }
        lastError = err;
      }

      if (attempt < maxAttempts) {
        const backoffMs = this.config.retryBaseDelayMs * 2 ** (attempt - 1);
        await sleep(backoffMs);
      }
    }

    if (lastError instanceof ServiceUnavailableError) {
      throw lastError;
    }

    throw new ServiceUnavailableError(
      'MoMo status check failed after retries',
      ERROR_CODES.PROVIDER_ERROR,
    );
  }
}

export const momoClient = new MomoClient();
