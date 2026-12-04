import { Router, type NextFunction, type Request, type Response } from 'express';
import { NotFoundError, type IQueuePublisher } from '@cloudpulse/domain';
import type { ApiEnv } from '../../config/env.js';
import { requireAuth } from '../../middleware/auth.js';

export function createQueueRouter(queuePublisher: IQueuePublisher, env: ApiEnv): Router {
  const router = Router();
  router.use(requireAuth(env));

  router.get('/', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const queues = await queuePublisher.getMetrics();
      res.status(200).json({ queues });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const queues = await queuePublisher.getMetrics();
      const found = queues.find((q) => q.queueId === req.params.id);
      if (!found) {
        throw new NotFoundError(`Queue ${String(req.params.id)} not found`);
      }
      res.status(200).json({ queue: found });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/metrics', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const queues = await queuePublisher.getMetrics();
      const found = queues.find((q) => q.queueId === req.params.id);
      if (!found) {
        throw new NotFoundError(`Queue ${String(req.params.id)} not found`);
      }
      res.status(200).json({ metrics: found });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
