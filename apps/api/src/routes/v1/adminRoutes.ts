import { Router, type NextFunction, type Request, type Response } from 'express';
import type { IJobRepository, IUserRepository } from '@cloudpulse/domain';
import type { ApiEnv } from '../../config/env.js';
import { listJobsQuerySchema } from '../../jobs/schemas.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import { toPublicUserDto } from '../../services/authService.js';

export function createAdminRouter(
  users: IUserRepository,
  jobs: IJobRepository,
  env: ApiEnv,
): Router {
  const router = Router();
  router.use(requireAuth(env), requireRole('ADMIN'));

  router.get('/users', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
      const continuationToken =
        typeof req.query.continuationToken === 'string' ? req.query.continuationToken : undefined;
      const result = await users.list(limit, continuationToken);
      res.status(200).json({
        items: result.items.map(toPublicUserDto),
        continuationToken: result.continuationToken,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/jobs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = listJobsQuerySchema.safeParse(req.query);
      const filter = parsed.success ? parsed.data : { limit: 25 };
      const result = await jobs.list(filter);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/dead-letter-jobs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
      const continuationToken =
        typeof req.query.continuationToken === 'string' ? req.query.continuationToken : undefined;
      const result = await jobs.list({
        status: 'DEAD_LETTERED',
        limit,
        continuationToken,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
