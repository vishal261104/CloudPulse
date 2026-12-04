import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  AzureSignalRPublisher,
  LocalRealtimePublisher,
} from '@cloudpulse/azure-adapters';
import {
  JOB_PRIORITIES,
  JOB_STATUSES,
  JOB_TYPES,
  UnauthorizedError,
  ValidationError,
  type IRealtimePublisher,
  type JobStatusNotification,
} from '@cloudpulse/domain';
import { verifyAccessToken } from '../../auth/tokens.js';
import type { ApiEnv } from '../../config/env.js';
import { getAuthContext, requireAuth } from '../../middleware/auth.js';

const notificationSchema = z.object({
  jobId: z.string().min(1),
  userId: z.string().min(1),
  status: z.enum(JOB_STATUSES),
  jobType: z.enum(JOB_TYPES),
  priority: z.enum(JOB_PRIORITIES),
  retryCount: z.number().int().min(0),
  workerId: z.string().nullable(),
  correlationId: z.string().min(1),
  timestamp: z.string().min(1),
});

/**
 * Mounts real-time negotiation (`POST /negotiate`), local SSE streaming (`GET /events`),
 * and internal worker bridge (`POST /local-emit` when `REALTIME_PROVIDER=local`).
 */
export function createRealtimeRouter(realtimePublisher: IRealtimePublisher, env: ApiEnv): Router {
  const router = Router();

  router.post('/negotiate', requireAuth(env), (_req: Request, res: Response) => {
    const auth = getAuthContext(res);
    if (realtimePublisher instanceof AzureSignalRPublisher) {
      const negotiated = realtimePublisher.negotiate(auth.userId);
      res.status(200).json({
        provider: 'signalr',
        url: negotiated.url,
        accessToken: negotiated.accessToken,
      });
      return;
    }

    res.status(200).json({
      provider: 'local',
      eventsUrl: '/api/v1/realtime/events',
    });
  });

  router.get('/events', (req: Request, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.header('authorization');
      const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
      const rawToken =
        authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : queryToken;

      if (!rawToken) {
        throw new UnauthorizedError('Missing access token for realtime stream');
      }

      const claims = verifyAccessToken(rawToken, env);

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      res.write(`event: connected\ndata: ${JSON.stringify({ userId: claims.sub })}\n\n`);

      const sendNotification = (notification: JobStatusNotification): void => {
        if (claims.role !== 'ADMIN' && notification.userId !== claims.sub) {
          return;
        }
        res.write(`event: jobUpdated\ndata: ${JSON.stringify(notification)}\n\n`);
      };

      const unsubscribe =
        realtimePublisher instanceof LocalRealtimePublisher
          ? realtimePublisher.onJobUpdated(sendNotification)
          : () => {};

      const heartbeat = setInterval(() => {
        res.write(': heartbeat\n\n');
      }, 25_000);
      heartbeat.unref();

      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
        res.end();
      });
    } catch (err) {
      next(err);
    }
  });

  if (env.REALTIME_PROVIDER === 'local') {
    router.post('/local-emit', (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = notificationSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid realtime notification payload', {
            issues: parsed.error.issues,
          });
        }
        if (realtimePublisher instanceof LocalRealtimePublisher) {
          realtimePublisher.emitLocal(parsed.data);
        }
        res.status(202).json({ accepted: true });
      } catch (err) {
        next(err);
      }
    });
  }

  return router;
}
