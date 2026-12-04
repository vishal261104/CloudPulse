import { Router, type Request, type Response, type NextFunction } from 'express';
import type { ApiEnv } from '../../config/env.js';
import {
  changePasswordSchema,
  loginSchema,
  registerSchema,
  updateProfileSchema,
} from '../../auth/schemas.js';
import { getAuthContext, requireAuth } from '../../middleware/auth.js';
import { createAuthRateLimiter } from '../../middleware/rateLimit.js';
import { validateBody } from '../../middleware/validate.js';
import type { AuthService } from '../../services/authService.js';

export const REFRESH_COOKIE_NAME = 'cloudpulse_refresh_token';

function setRefreshCookie(res: Response, refreshToken: string, env: ApiEnv): void {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: '/api/v1/auth',
    maxAge: env.JWT_REFRESH_TTL_DAYS * 86_400 * 1000,
  });
}

function clearRefreshCookie(res: Response, env: ApiEnv): void {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: 'strict',
    path: '/api/v1/auth',
  });
}

export function createAuthRouter(authService: AuthService, env: ApiEnv): Router {
  const router = Router();
  const authGuard = requireAuth(env);
  const authLimiter = createAuthRateLimiter(env);

  router.post(
    '/register',
    authLimiter,
    validateBody(registerSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const result = await authService.register(req.body);
        setRefreshCookie(res, result.refreshToken, env);
        res.status(201).json({ user: result.user, accessToken: result.accessToken });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/login',
    authLimiter,
    validateBody(loginSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const result = await authService.login(req.body);
        setRefreshCookie(res, result.refreshToken, env);
        res.status(200).json({ user: result.user, accessToken: result.accessToken });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/refresh', authLimiter, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawToken = req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined;
      const result = await authService.refresh(rawToken ?? '');
      setRefreshCookie(res, result.refreshToken, env);
      res.status(200).json({ user: result.user, accessToken: result.accessToken });
    } catch (err) {
      clearRefreshCookie(res, env);
      next(err);
    }
  });

  router.post('/logout', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawToken = req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined;
      await authService.logout(rawToken);
      clearRefreshCookie(res, env);
      res.status(204).send();
    } catch (err) {
      clearRefreshCookie(res, env);
      next(err);
    }
  });

  router.get('/me', authGuard, async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = getAuthContext(res);
      const user = await authService.getProfile(auth.email);
      res.status(200).json({ user });
    } catch (err) {
      next(err);
    }
  });

  router.patch(
    '/me',
    authGuard,
    validateBody(updateProfileSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = getAuthContext(res);
        const user = await authService.updateProfile(auth.email, req.body);
        res.status(200).json({ user });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/change-password',
    authGuard,
    validateBody(changePasswordSchema),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = getAuthContext(res);
        await authService.changePassword(auth.email, req.body);
        clearRefreshCookie(res, env);
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
