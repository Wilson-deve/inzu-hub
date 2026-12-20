import type { Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { closeDb, db } from './db/index.js';
import { logger } from './shared/middlewares/requestLogger.js';
import { checkRedis, closeRedis } from './shared/cache/redis.js';
// import { sql } from 'drizzle-orm/sql/sql';
import { sql } from 'drizzle-orm';

const SHUTDOWN_TIMEOUT_MS = 10_000;

interface ShutdownDeps {
  closeDb?: () => Promise<void>;
  closeRedis?: () => Promise<void>;
}

async function startServer(): Promise<void> {
  const shutdownDeps: ShutdownDeps = { closeDb, closeRedis };

  // Connect to Redis before creating the app (rate limiters need Redis at initialization)
  const { redis } = await import('./shared/cache/redis.js');
  if (redis.status === 'wait') {
    logger.info('Connecting to Redis...');
    await redis.connect();
    logger.info('Redis connected');
  }

  // Initialize rate limiters now that Redis is connected
  const { initializeRateLimiters } = await import('./shared/middlewares/rateLimiter.js');
  initializeRateLimiters();
  logger.info('Rate limiters initialized');

  const app = createApp({
    checkRedis: async () => {
      const isHealthy = await checkRedis();
      if (!isHealthy) {
        throw new Error('Redis health check failed');
      }
    },
    checkDb: async () => {
      await db.execute(sql`SELECT 1`);
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    const baseUrl = `http://localhost:${String(env.PORT)}`;
    logger.info(
      {
        port: env.PORT,
        env: env.NODE_ENV,
        ...(env.NODE_ENV !== 'production' ? { docsUrl: `${baseUrl}/docs` } : {}),
      },
      env.NODE_ENV !== 'production'
        ? `InzuHub API listening on ${baseUrl} (Swagger docs: ${baseUrl}/docs)`
        : `InzuHub API listening on port ${String(env.PORT)}`,
    );
  });

  let isShuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;

    logger.info({ signal }, 'Shutdown signal received; stopping new connections');

    // Force-exit if in-flight requests or cleanup exceed 10 seconds
    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out after 10s; forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    // 1. Stop accepting new HTTP connections and wait for active requests to finish
    server.close((serverErr?: Error) => {
      if (serverErr) {
        logger.error({ err: serverErr }, 'Error while closing HTTP server');
      } else {
        logger.info('HTTP server closed; all in-flight requests completed');
      }

      // 2. Close Postgres pool and Redis connections, then exit cleanly
      void (async () => {
        try {
          if (shutdownDeps.closeDb) {
            await shutdownDeps.closeDb();
            logger.info('PostgreSQL pool closed');
          }
          if (shutdownDeps.closeRedis) {
            await shutdownDeps.closeRedis();
            logger.info('Redis connection closed');
          }
          logger.info('Graceful shutdown complete');
          process.exit(serverErr ? 1 : 0);
        } catch (cleanupErr: unknown) {
          logger.error({ err: cleanupErr }, 'Error during resource cleanup');
          process.exit(1);
        }
      })();
    });
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

void startServer();
