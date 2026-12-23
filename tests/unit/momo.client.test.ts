import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MomoClient } from '../../src/shared/integrations/momo.client.js';
import { ERROR_CODES, ServiceUnavailableError } from '../../src/shared/errors/index.js';

describe('MomoClient (PAY-01 unit with fake HTTP server)', () => {
  let server: Server;
  let baseUrl = '';

  let tokenHits = 0;
  let payHits = 0;
  let statusHits = 0;

  let payMode: 'ok' | 'timeout' | '500' = 'ok';
  let statusFailCount = 0;
  let lastPayHeaders: IncomingMessage['headers'] = {};
  let lastPayBody = '';

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '';

      if (req.method === 'POST' && url === '/collection/token/') {
        tokenHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ access_token: `fake-token-${String(tokenHits)}`, expires_in: 3600 }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/collection/v1_0/requesttopay') {
        payHits += 1;
        lastPayHeaders = req.headers;

        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          lastPayBody = Buffer.concat(chunks).toString('utf8');

          if (payMode === 'timeout') {
            // Intentionally delay longer than client timeoutMs (150ms)
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(202);
                res.end();
              }
            }, 600);
            return;
          }

          if (payMode === '500') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Internal provider error' }));
            return;
          }

          res.writeHead(202);
          res.end();
        });
        return;
      }

      if (req.method === 'GET' && url.startsWith('/collection/v1_0/requesttopay/')) {
        statusHits += 1;
        if (statusHits <= statusFailCount) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Transient 500' }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'SUCCESSFUL',
            financialTransactionId: '9988776655',
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });

    const address = server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('Failed to bind fake MoMo server');
    }
    baseUrl = `http://127.0.0.1:${String(address.port)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });

  beforeEach(() => {
    tokenHits = 0;
    payHits = 0;
    statusHits = 0;
    payMode = 'ok';
    statusFailCount = 0;
    lastPayHeaders = {};
    lastPayBody = '';
  });

  it('caches OAuth token across calls and sends valid Request-to-Pay headers and RWF payload', async () => {
    const client = new MomoClient({
      baseUrl,
      subscriptionKey: 'sub-key-123',
      apiUser: 'api-user-1',
      apiKey: 'api-key-1',
      targetEnvironment: 'sandbox',
      timeoutMs: 2_000,
    });

    const res1 = await client.requestToPay({
      amountRwf: 10_000,
      phone: '+250788123456',
      externalId: 'booking-1',
      referenceId: 'ref-uuid-1',
    });

    const res2 = await client.requestToPay({
      amountRwf: 15_000,
      phone: '+250788654321',
      externalId: 'booking-2',
      referenceId: 'ref-uuid-2',
    });

    expect(res1).toEqual({ referenceId: 'ref-uuid-1' });
    expect(res2).toEqual({ referenceId: 'ref-uuid-2' });
    // Token was cached after the first call
    expect(tokenHits).toBe(1);
    expect(payHits).toBe(2);

    expect(lastPayHeaders['x-reference-id']).toBe('ref-uuid-2');
    expect(lastPayHeaders['x-target-environment']).toBe('sandbox');
    expect(lastPayHeaders['ocp-apim-subscription-key']).toBe('sub-key-123');
    expect(JSON.parse(lastPayBody)).toMatchObject({
      amount: '15000',
      currency: 'RWF',
      externalId: 'booking-2',
      payer: { partyIdType: 'MSISDN', partyId: '250788654321' },
    });
  });

  it('aborts requestToPay on timeout without retrying (never creates a second payment)', async () => {
    payMode = 'timeout';
    const client = new MomoClient({
      baseUrl,
      timeoutMs: 150,
    });

    await expect(
      client.requestToPay({
        amountRwf: 10_000,
        phone: '+250788123456',
        externalId: 'booking-timeout',
        referenceId: 'ref-timeout-1',
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.PROVIDER_ERROR,
      httpStatus: 503,
    });

    // Strictly 1 POST attempt — never retried
    expect(payHits).toBe(1);
  });

  it('fails immediately on 500 for requestToPay, but retries idempotent getRequestToPayStatus with backoff', async () => {
    payMode = '500';
    const client = new MomoClient({
      baseUrl,
      timeoutMs: 1_000,
      retryBaseDelayMs: 20,
    });

    await expect(
      client.requestToPay({
        amountRwf: 10_000,
        phone: '+250788123456',
        externalId: 'booking-500',
        referenceId: 'ref-500-1',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(payHits).toBe(1);

    // Status check fails twice with 500, then succeeds on attempt 3
    statusFailCount = 2;
    const status = await client.getRequestToPayStatus('ref-500-1', 3);
    expect(statusHits).toBe(3);
    expect(status).toEqual({
      referenceId: 'ref-500-1',
      status: 'SUCCESSFUL',
      financialTransactionId: '9988776655',
    });
  });
});
