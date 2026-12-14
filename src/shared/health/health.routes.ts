import { Router, type Request, type Response } from 'express';

export type HealthCheckFn = () => Promise<void>;

export interface HealthCheckDeps {
  checkDb?: HealthCheckFn;
  checkRedis?: HealthCheckFn;
}

interface DependencyHealth {
  status: 'up' | 'down' | 'unconfigured';
  latencyMs?: number;
  error?: string;
}

async function probeDependency(check?: HealthCheckFn): Promise<DependencyHealth> {
  if (!check) {
    return { status: 'unconfigured' };
  }

  const start = performance.now();
  try {
    await check();
    return {
      status: 'up',
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (err: unknown) {
    return {
      status: 'down',
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : 'Unknown dependency error',
    };
  }
}

export function createHealthRouter(deps: HealthCheckDeps = {}): Router {
  const router = Router();

  /**
   * Liveness probe: returns 200 immediately if the Node event loop is responsive.
   * Orchestrators use this to decide whether to restart the container.
   */
  router.get('/live', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });

  /**
   * Readiness probe: verifies downstream dependencies (Postgres & Redis).
   * Returns 503 if any configured dependency fails so load balancers stop routing traffic.
   */
  router.get('/ready', async (_req: Request, res: Response) => {
    const [postgres, redis] = await Promise.all([
      probeDependency(deps.checkDb),
      probeDependency(deps.checkRedis),
    ]);

    const checks = { postgres, redis };
    const isReady = postgres.status !== 'down' && redis.status !== 'down';

    res.status(isReady ? 200 : 503).json({
      status: isReady ? 'ready' : 'degraded',
      timestamp: new Date().toISOString(),
      checks,
    });
  });

  return router;
}
