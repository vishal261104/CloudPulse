import type { NextFunction, Request, Response } from 'express';
import {
  ForbiddenError,
  UnauthorizedError,
  type JobEntity,
  type UserRole,
} from '@cloudpulse/domain';
import type { ApiEnv } from '../config/env.js';
import { verifyAccessToken } from '../auth/tokens.js';

export interface AuthContext {
  userId: string;
  emailKey: string;
  email: string;
  role: UserRole;
}

export function getAuthContext(res: Response): AuthContext {
  const auth = res.locals.auth as AuthContext | undefined;
  if (!auth) {
    throw new UnauthorizedError('Missing authentication context');
  }
  return auth;
}

export function requireAuth(env: ApiEnv) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.header('authorization');
    if (!header || !header.startsWith('Bearer ')) {
      next(new UnauthorizedError('Missing or malformed Authorization header'));
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      next(new UnauthorizedError('Empty Bearer token'));
      return;
    }
    try {
      const claims = verifyAccessToken(token, env);
      res.locals.auth = {
        userId: claims.sub,
        emailKey: claims.emailKey,
        email: claims.email,
        role: claims.role,
      } satisfies AuthContext;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    try {
      const auth = getAuthContext(res);
      if (!allowedRoles.includes(auth.role)) {
        next(new ForbiddenError(`Role ${auth.role} is not authorized for this resource`));
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function assertJobOwnership(job: JobEntity, auth: AuthContext): void {
  if (auth.role === 'ADMIN') return;
  if (job.userId !== auth.userId) {
    throw new ForbiddenError('You do not have permission to access this job');
  }
}
