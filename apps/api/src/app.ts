import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import {
  LocalBlobStorageService,
  LocalIdempotencyRepository,
  LocalJobEventRepository,
  LocalJobRepository,
  LocalQueueBus,
  LocalRealtimePublisher,
  LocalStoreDatabase,
  LocalUserRepository,
  LocalWorkerRepository,
  type RepositorySet,
} from '@cloudpulse/azure-adapters';
import {
  AppError,
  type IBlobStorageService,
  type IQueuePublisher,
  type IRealtimePublisher,
  type ITelemetryService,
} from '@cloudpulse/domain';
import {
  createLogger,
  StructuredTelemetryService,
  withCorrelation,
  type AppLogger,
} from '@cloudpulse/telemetry';
import type { ApiEnv } from './config/env.js';
import { createJobSubmissionRateLimiter } from './middleware/rateLimit.js';
import { createAdminRouter } from './routes/v1/adminRoutes.js';
import { createAuthRouter } from './routes/v1/authRoutes.js';
import { createJobRouter } from './routes/v1/jobRoutes.js';
import { createQueueRouter } from './routes/v1/queueRoutes.js';
import { createRealtimeRouter } from './routes/v1/realtimeRoutes.js';
import { createWorkerRouter } from './routes/v1/workerRoutes.js';
import { AuthService } from './services/authService.js';
import { JobService } from './services/jobService.js';

export interface AppDependencies {
  logger?: AppLogger;
  telemetry?: ITelemetryService;
  repositories?: RepositorySet;
  storage?: IBlobStorageService;
  queuePublisher?: IQueuePublisher;
  realtimePublisher?: IRealtimePublisher;
}

function createDefaultLocalRepositories(): RepositorySet {
  const db = new LocalStoreDatabase();
  return {
    provider: 'local',
    users: new LocalUserRepository(db),
    jobs: new LocalJobRepository(db),
    jobEvents: new LocalJobEventRepository(db),
    workers: new LocalWorkerRepository(db),
    idempotency: new LocalIdempotencyRepository(db),
    localDb: db,
  };
}

/** Build the configured Express application with security middleware, routes, and error handlers. */
export function createApp(env: ApiEnv, deps: AppDependencies | AppLogger = {}): express.Express {
  const resolvedDeps: AppDependencies =
    deps && 'info' in deps ? { logger: deps as AppLogger } : (deps as AppDependencies);

  const app = express();
  const logger =
    resolvedDeps.logger ?? createLogger({ serviceName: 'cloudpulse-api', level: env.LOG_LEVEL });
  const telemetry = resolvedDeps.telemetry ?? new StructuredTelemetryService(logger);
  const repositories = resolvedDeps.repositories ?? createDefaultLocalRepositories();
  const storage = resolvedDeps.storage ?? new LocalBlobStorageService();
  const queuePublisher = resolvedDeps.queuePublisher ?? new LocalQueueBus();
  const realtimePublisher = resolvedDeps.realtimePublisher ?? new LocalRealtimePublisher();

  const authService = new AuthService(repositories.users, telemetry, env);
  const jobService = new JobService(
    {
      jobs: repositories.jobs,
      jobEvents: repositories.jobEvents,
      idempotency: repositories.idempotency,
      storage,
      telemetry,
      queuePublisher,
      realtimePublisher,
    },
    env,
  );

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGIN.split(',').map((o) => o.trim()),
      credentials: true,
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    const incomingId = req.header('x-correlation-id');
    const correlationId =
      incomingId && incomingId.trim().length > 0 ? incomingId.trim() : `corr_${randomUUID()}`;
    res.setHeader('x-correlation-id', correlationId);
    res.locals.correlationId = correlationId;
    res.locals.logger = withCorrelation(logger, correlationId, { method: req.method, path: req.path });
    next();
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      service: 'cloudpulse-api',
      providers: {
        db: env.DB_PROVIDER,
        queue: env.QUEUE_PROVIDER,
        storage: env.STORAGE_PROVIDER,
        realtime: env.REALTIME_PROVIDER,
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ready',
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/v1/auth', createAuthRouter(authService, env));
  app.use('/api/v1/jobs', createJobSubmissionRateLimiter(env), createJobRouter(jobService, env));
  app.use('/api/v1/queues', createQueueRouter(queuePublisher, env));
  app.use('/api/v1/realtime', createRealtimeRouter(realtimePublisher, env));
  app.use('/api/v1/workers', createWorkerRouter(repositories.workers, env));
  app.use('/api/v1/admin', createAdminRouter(repositories.users, repositories.jobs, env));

  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
        correlationId: res.locals.correlationId,
      },
    });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const reqLogger: AppLogger = res.locals.logger ?? logger;
    const correlationId = res.locals.correlationId as string | undefined;

    if (err instanceof AppError) {
      reqLogger.warn({ code: err.code, statusCode: err.statusCode }, err.message);
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
          correlationId,
        },
      });
      return;
    }

    reqLogger.error({ err }, 'Unhandled API error');
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: env.NODE_ENV === 'production' ? 'An unexpected error occurred' : String(err),
        correlationId,
      },
    });
  });

  return app;
}
