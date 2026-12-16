import type { Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { closeDb, db } from './db/index.js';
import { logger } from './shared/middlewares/requestLogger.js';
// import { sql } from 'drizzle-orm/sql/sql';
import { sql } from 'drizzle-orm';

const SHUTDOWN_TIMEOUT_MS = 10_000;

interface ShutdownDeps {
  closeDb?: () => Promise<void>;
  closeRedis?: () => Promise<void>;
}

function startServer(): void {
  // Infrastructure dependency will be wired here in Week 6 (Redis)
  const shutdownDeps: ShutdownDeps = { closeDb };

  const app = createApp({
    // checkRedis will be passed here in Week 6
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

startServer();
