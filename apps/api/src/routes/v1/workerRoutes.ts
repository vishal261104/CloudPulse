import { Router, type NextFunction, type Request, type Response } from 'express';
import { NotFoundError, type IWorkerRepository, type WorkerEntity } from '@cloudpulse/domain';
import type { ApiEnv } from '../../config/env.js';
import { requireAuth } from '../../middleware/auth.js';

const STALE_HEARTBEAT_THRESHOLD_MS = 45_000;

export interface WorkerView extends WorkerEntity {
  healthStatus: 'ACTIVE' | 'STALE' | 'DRAINING' | 'OFFLINE';
}

function toWorkerView(worker: WorkerEntity, nowMs: number): WorkerView {
  let healthStatus: WorkerView['healthStatus'] = worker.status;
  if (worker.status === 'ACTIVE') {
    const ageMs = nowMs - new Date(worker.lastHeartbeatAt).getTime();
    if (ageMs > STALE_HEARTBEAT_THRESHOLD_MS) {
      healthStatus = 'STALE';
    }
  }
  return { ...worker, healthStatus };
}

export function createWorkerRouter(workers: IWorkerRepository, env: ApiEnv): Router {
  const router = Router();
  router.use(requireAuth(env));

  router.get('/', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const nowMs = Date.now();
      const raw = await workers.list();
      const views = raw.map((w) => toWorkerView(w, nowMs));

      const activeWorkers = views.filter((w) => w.healthStatus === 'ACTIVE');
      const totalActiveJobs = activeWorkers.reduce((s, w) => s + w.activeJobsCount, 0);
      const totalCapacity = activeWorkers.reduce((s, w) => s + w.concurrencyLimit, 0);

      res.status(200).json({
        workers: views,
        summary: {
          total: views.length,
          active: activeWorkers.length,
          stale: views.filter((w) => w.healthStatus === 'STALE').length,
          draining: views.filter((w) => w.healthStatus === 'DRAINING').length,
          offline: views.filter((w) => w.healthStatus === 'OFFLINE').length,
          totalActiveJobs,
          totalCapacity,
          utilizationPercent:
            totalCapacity > 0 ? Math.round((totalActiveJobs / totalCapacity) * 100) : 0,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const worker = await workers.getById(String(req.params.id));
      if (!worker) {
        throw new NotFoundError(`Worker ${String(req.params.id)} not found`);
      }
      res.status(200).json({ worker: toWorkerView(worker, Date.now()) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
