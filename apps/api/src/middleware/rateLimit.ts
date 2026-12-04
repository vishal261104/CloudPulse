import rateLimit from 'express-rate-limit';
import type { Request, Response } from 'express';
import type { ApiEnv } from '../config/env.js';

export function createAuthRateLimiter(env: ApiEnv, overrideMax?: number) {
  return rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: overrideMax ?? (env.NODE_ENV === 'test' ? 1000 : env.AUTH_RATE_LIMIT_MAX),
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many authentication requests, please try again later',
          correlationId: res.locals.correlationId,
        },
      });
    },
  });
}

export function createJobSubmissionRateLimiter(env: ApiEnv, overrideMax?: number) {
  return rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: overrideMax ?? (env.NODE_ENV === 'test' ? 1000 : env.RATE_LIMIT_MAX_REQUESTS),
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Job submission rate limit exceeded',
          correlationId: res.locals.correlationId,
        },
      });
    },
  });
}
