import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { RegisterRoutes } from './generated/routes.js';
import { requestContextMiddleware } from './shared/context/request-context.js';
import { ERROR_CODES, NotFoundError } from './shared/errors/index.js';
import { createHealthRouter, type HealthCheckDeps } from './shared/health/health.routes.js';
import { errorHandler } from './shared/middlewares/errorHandler.js';
import { requestLogger } from './shared/middlewares/requestLogger.js';
import {
  getLoginRateLimiter,
  getRegisterRateLimiter,
  getSearchRateLimiter,
} from './shared/middlewares/rateLimiter.js';
import { momoWebhookRouter } from './modules/payments/webhooks/momo.webhook.js';

function loadSwaggerDocument(): Record<string, unknown> {
  const specPath = resolve(process.cwd(), 'src/generated/swagger.json');
  const raw = readFileSync(specPath, 'utf-8');
  return JSON.parse(raw) as Record<string, unknown>;
}

export function createApp(healthDeps: HealthCheckDeps = {}): Express {
  const app = express();

  // 1. Request context (AsyncLocalStorage + X-Request-Id)
  app.use(requestContextMiddleware);

  // 2. Structured HTTP request logger (pino-http)
  app.use(requestLogger);

  // 3. Security headers (Helmet)
  app.use(helmet());

  // 4. CORS allow-list from env
  app.use(
    cors({
      origin(origin, callback) {
        // Allow non-browser requests (curl, mobile apps, server-to-server) with no Origin header
        if (!origin || env.CORS_ORIGINS.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error(`Origin ${origin} not allowed by CORS`));
      },
      credentials: true,
    }),
  );

  // 5. Liveness & readiness health probes
  app.use('/health', createHealthRouter(healthDeps));

  // 6. Raw-body payment webhooks
  app.use(momoWebhookRouter);

  // 7. JSON body parser with strict 100kb payload cap
  app.use(express.json({ limit: '100kb' }));

  // 7b. Auth rate limiters
  app.use('/v1/auth/login', getLoginRateLimiter());
  app.use('/v1/auth/register', getRegisterRateLimiter());
  app.get('/v1/listings', getSearchRateLimiter());
  app.get('/v1/listings/nearby', getSearchRateLimiter());

  // 8. Auto-generated TSOA routes (/v1/*)
  RegisterRoutes(app);

  // 9. Swagger UI OpenAPI docs at /docs (disabled or kept internal in production if desired)
  if (env.NODE_ENV !== 'production') {
    const swaggerDoc = loadSwaggerDocument();
    app.use(
      '/docs',
      swaggerUi.serve,
      swaggerUi.setup(swaggerDoc, {
        swaggerOptions: {
          // Show the server selector and use the first server by default
          tryItOutEnabled: true,
        },
      }),
    );
  }

  // 10. 404 Not Found handler for unmatched routes
  app.use((req, _res, next) => {
    next(
      new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`, ERROR_CODES.NOT_FOUND),
    );
  });

  // 11. Global error handler (must be last)
  app.use(errorHandler);

  return app;
}
