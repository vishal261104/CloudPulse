import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { ValidationError } from '@cloudpulse/domain';
import type { ApiEnv } from '../../config/env.js';
import { batchSubmitSchema, listJobsQuerySchema } from '../../jobs/schemas.js';
import { getAuthContext, requireAuth } from '../../middleware/auth.js';
import type { JobService } from '../../services/jobService.js';

function parseMultipartBody(req: Request): unknown {
  if (!req.is('multipart/form-data')) {
    return req.body;
  }
  const rawPayload = req.body?.payload;
  let parsedPayload: Record<string, unknown> = {};
  if (typeof rawPayload === 'string' && rawPayload.trim().length > 0) {
    try {
      parsedPayload = JSON.parse(rawPayload) as Record<string, unknown>;
    } catch {
      throw new ValidationError('Multipart field "payload" must be valid JSON');
    }
  } else if (rawPayload && typeof rawPayload === 'object') {
    parsedPayload = rawPayload as Record<string, unknown>;
  }

  return {
    jobType: req.body?.jobType,
    jobName: req.body?.jobName,
    priority: req.body?.priority,
    scheduledAt: req.body?.scheduledAt || undefined,
    maxRetries: req.body?.maxRetries,
    payload: parsedPayload,
  };
}

export function createJobRouter(jobService: JobService, env: ApiEnv): Router {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: env.MAX_UPLOAD_SIZE_BYTES, files: 1 },
  });

  router.use(requireAuth(env));

  router.post(
    '/',
    (req: Request, res: Response, next: NextFunction) => {
      if (req.is('multipart/form-data')) {
        upload.single('file')(req, res, (err) => {
          if (err instanceof multer.MulterError) {
            next(new ValidationError(`File upload error: ${err.message}`));
            return;
          }
          next(err);
        });
        return;
      }
      next();
    },
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const auth = getAuthContext(res);
        const correlationId = (res.locals.correlationId as string) ?? 'corr_unknown';
        const idempotencyKey = req.header('idempotency-key');
        const bodyInput = parseMultipartBody(req);

        const file = req.file
          ? {
              originalName: req.file.originalname,
              mimeType: req.file.mimetype,
              buffer: req.file.buffer,
              sizeBytes: req.file.size,
            }
          : null;

        const result = await jobService.submitJob(
          auth,
          bodyInput,
          file,
          idempotencyKey,
          correlationId,
        );

        res.status(result.idempotentReplay ? 200 : 202).json({
          job: result.job,
          idempotentReplay: result.idempotentReplay,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/batch', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = batchSubmitSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid batch submission payload', {
          issues: parsed.error.issues,
        });
      }
      const auth = getAuthContext(res);
      const correlationId = (res.locals.correlationId as string) ?? 'corr_unknown';
      const baseKey = req.header('idempotency-key');

      const results = [];
      for (let i = 0; i < parsed.data.jobs.length; i++) {
        const itemKey = baseKey ? `${baseKey}_item_${i}` : undefined;
        const result = await jobService.submitJob(
          auth,
          parsed.data.jobs[i],
          null,
          itemKey,
          correlationId,
        );
        results.push(result.job);
      }
      res.status(202).json({ jobs: results, count: results.length });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = listJobsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new ValidationError('Invalid job query parameters', {
          issues: parsed.error.issues,
        });
      }
      const auth = getAuthContext(res);
      const result = await jobService.listJobs(auth, parsed.data);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/local-blob', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = getAuthContext(res);
      const container = String(req.query.container ?? '');
      const path = String(req.query.path ?? '');
      const exp = Number(req.query.exp ?? 0);
      const filename = typeof req.query.filename === 'string' ? req.query.filename : 'output';
      if (!container || !path) {
        throw new ValidationError('Missing container or path query parameters');
      }
      const buffer = await jobService.downloadLocalBlob(container, path, exp, auth);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
      );
      res.status(200).send(buffer);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = getAuthContext(res);
      const job = await jobService.getJob(String(req.params.id), auth);
      res.status(200).json({ job });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/history', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = getAuthContext(res);
      const events = await jobService.getJobHistory(String(req.params.id), auth);
      res.status(200).json({ events });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/output', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = getAuthContext(res);
      const output = await jobService.getJobOutputUrl(String(req.params.id), auth);
      res.status(200).json(output);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/cancel', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = getAuthContext(res);
      const correlationId = (res.locals.correlationId as string) ?? 'corr_unknown';
      const job = await jobService.cancelJob(String(req.params.id), auth, correlationId);
      res.status(200).json({ job });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/retry', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const auth = getAuthContext(res);
      const correlationId = (res.locals.correlationId as string) ?? 'corr_unknown';
      const job = await jobService.retryJob(String(req.params.id), auth, correlationId);
      res.status(202).json({ job });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
