import { createHash, randomUUID } from 'node:crypto';
import { hashSubmissionKeyToId } from '@cloudpulse/azure-adapters';
import {
  ConflictError,
  ForbiddenError,
  JobStateMachine,
  NotFoundError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
  type IBlobStorageService,
  type IIdempotencyRepository,
  type IJobEventRepository,
  type IJobRepository,
  type IQueuePublisher,
  type IRealtimePublisher,
  type ITelemetryService,
  type JobEntity,
  type JobExecutionEventEntity,
  type JobListFilter,
  type OutboxEntity,
  type PaginatedResult,
  type SubmissionIdempotencyEntity,
} from '@cloudpulse/domain';
import type { ApiEnv } from '../config/env.js';
import type { AuthContext } from '../middleware/auth.js';
import { assertJobOwnership } from '../middleware/auth.js';
import {
  sanitizeFilename,
  validateUploadedFileForJob,
  type UploadedFileInput,
} from '../jobs/fileValidator.js';
import {
  submitJobBaseSchema,
  validateJobPayload,
  type SubmitJobInput,
} from '../jobs/schemas.js';

export interface SubmitJobResult {
  job: JobEntity;
  idempotentReplay: boolean;
}

export interface JobRepositories {
  jobs: IJobRepository;
  jobEvents: IJobEventRepository;
  idempotency: IIdempotencyRepository;
  storage: IBlobStorageService;
  telemetry: ITelemetryService;
  queuePublisher?: IQueuePublisher;
  realtimePublisher?: IRealtimePublisher;
}

export class JobService {
  constructor(
    private readonly deps: JobRepositories,
    private readonly env: ApiEnv,
    private readonly uploadsContainer = process.env.AZURE_STORAGE_UPLOADS_CONTAINER ?? 'uploads',
  ) {}

  private async emitRealtime(job: JobEntity): Promise<void> {
    if (!this.deps.realtimePublisher) return;
    await this.deps.realtimePublisher
      .publishJobUpdate({
        jobId: job.id,
        userId: job.userId,
        status: job.status,
        jobType: job.jobType,
        priority: job.priority,
        retryCount: job.retryCount,
        workerId: job.workerId,
        correlationId: job.correlationId,
        timestamp: new Date().toISOString(),
      })
      .catch(() => {});
  }

  private computeRequestHash(input: SubmitJobInput, file: UploadedFileInput | null): string {
    const hash = createHash('sha256');
    hash.update(
      JSON.stringify({
        jobType: input.jobType,
        jobName: input.jobName,
        priority: input.priority,
        scheduledAt: input.scheduledAt ?? null,
        maxRetries: input.maxRetries,
        payload: input.payload,
      }),
    );
    if (file) {
      hash.update(file.originalName);
      hash.update(file.mimeType);
      hash.update(file.buffer);
    }
    return hash.digest('hex');
  }

  async submitJob(
    auth: AuthContext,
    rawInput: unknown,
    file: UploadedFileInput | null,
    idempotencyKey: string | undefined,
    correlationId: string,
  ): Promise<SubmitJobResult> {
    const baseResult = submitJobBaseSchema.safeParse(rawInput);
    if (!baseResult.success) {
      throw new ValidationError('Invalid job submission payload', {
        issues: baseResult.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const base = baseResult.data;
    let validatedPayload: Record<string, unknown>;
    try {
      validatedPayload = validateJobPayload(base.jobType, base.payload);
    } catch (err) {
      throw new ValidationError('Invalid job type configuration payload', {
        details: err instanceof Error ? err.message : String(err),
      });
    }

    const input: SubmitJobInput = { ...base, payload: validatedPayload };
    validateUploadedFileForJob(input.jobType, file, input.payload, this.env.MAX_UPLOAD_SIZE_BYTES);

    if (this.deps.queuePublisher) {
      const metrics = await this.deps.queuePublisher.getMetrics();
      const activeDepth = metrics.reduce((sum, m) => sum + m.activeMessageCount, 0);
      if (activeDepth >= this.env.MAX_QUEUE_DEPTH_BACKPRESSURE) {
        throw new RateLimitError(
          `Queue backpressure threshold reached (${activeDepth} active messages)`,
        );
      }
    }

    const now = new Date();
    const nowIso = now.toISOString();
    let initialStatus: 'QUEUED' | 'SCHEDULED' = 'QUEUED';
    if (input.scheduledAt) {
      const scheduledMs = new Date(input.scheduledAt).getTime();
      if (scheduledMs <= now.getTime()) {
        throw new ValidationError('scheduledAt must be in the future');
      }
      initialStatus = 'SCHEDULED';
    }

    const effectiveIdempotencyKey =
      idempotencyKey && idempotencyKey.trim().length > 0
        ? idempotencyKey.trim()
        : `auto_${randomUUID()}`;
    const submissionId = hashSubmissionKeyToId(effectiveIdempotencyKey);
    const requestHash = this.computeRequestHash(input, file);
    const preGeneratedJobId = `job_${randomUUID()}`;

    let reservedRecord: SubmissionIdempotencyEntity | null = null;

    if (idempotencyKey && idempotencyKey.trim().length > 0) {
      const candidate: SubmissionIdempotencyEntity = {
        id: submissionId,
        partitionKey: auth.userId,
        docType: 'SUBMISSION',
        requestHash,
        jobId: preGeneratedJobId,
        status: 'IN_PROGRESS',
        createdAt: nowIso,
        ttl: 60,
      };

      try {
        reservedRecord = await this.deps.idempotency.reserveSubmission(candidate);
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err;

        const existing = await this.deps.idempotency.getSubmission(submissionId, auth.userId);
        if (!existing) throw err;

        if (existing.requestHash !== requestHash) {
          throw new ConflictError('Idempotency-Key already used with a different request payload', {
            reason: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
          });
        }

        if (existing.status === 'COMMITTED') {
          const existingJob = await this.deps.jobs.getById(existing.jobId, auth.userId);
          if (existingJob) {
            return { job: existingJob, idempotentReplay: true };
          }
        }

        // Crash-recovery check if previous API process committed the job before updating status
        const maybeCommittedJob = await this.deps.jobs.getById(existing.jobId, auth.userId);
        if (maybeCommittedJob) {
          await this.deps.idempotency.updateSubmission(
            { ...existing, status: 'COMMITTED', ttl: 86_400 },
            existing._etag,
          );
          return { job: maybeCommittedJob, idempotentReplay: true };
        }

        throw new ConflictError('A request with this Idempotency-Key is currently in progress', {
          reason: 'IDEMPOTENCY_IN_PROGRESS',
        });
      }
    }

    let uploadedBlobPath: string | null = null;
    try {
      let inputFileRef: JobEntity['inputFile'] = null;
      if (file) {
        const sanitized = sanitizeFilename(file.originalName);
        uploadedBlobPath = `${auth.userId}/${preGeneratedJobId}/${sanitized}`;
        const uploadRes = await this.deps.storage.upload({
          container: this.uploadsContainer,
          blobPath: uploadedBlobPath,
          contentType: file.mimeType,
          data: file.buffer,
          contentLength: file.sizeBytes,
        });
        inputFileRef = {
          blobContainer: this.uploadsContainer,
          blobPath: uploadRes.blobPath,
          originalName: sanitized,
          mimeType: file.mimeType,
          sizeBytes: uploadRes.sizeBytes,
        };
      }

      const job: JobEntity = {
        id: preGeneratedJobId,
        userId: auth.userId,
        docType: 'JOB',
        jobType: input.jobType,
        jobName: input.jobName,
        status: initialStatus,
        priority: input.priority,
        payload: input.payload,
        inputFile: inputFileRef,
        outputFile: null,
        scheduledAt: input.scheduledAt ?? null,
        scheduledSequenceNumber: null,
        startedAt: null,
        completedAt: null,
        queueWaitMs: null,
        processingDurationMs: null,
        retryCount: 0,
        maxRetries: input.maxRetries,
        dispatchSeq: 1,
        activeLeaseEpoch: 0,
        executionId: null,
        workerId: null,
        cancellationRequested: false,
        idempotencyKey: effectiveIdempotencyKey,
        correlationId,
        error: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const outbox: OutboxEntity = {
        id: `outbox_${preGeneratedJobId}_1`,
        userId: auth.userId,
        docType: 'OUTBOX',
        jobId: preGeneratedJobId,
        eventType: 'JOB_DISPATCH',
        status: 'PENDING',
        dispatchSeq: 1,
        payload: {
          jobId: preGeneratedJobId,
          userId: auth.userId,
          jobType: input.jobType,
          priority: input.priority,
          scheduledAt: input.scheduledAt ?? null,
          dispatchSeq: 1,
          correlationId,
        },
        attempts: 0,
        lastError: null,
        dispatchedAt: null,
        createdAt: nowIso,
        ttl: -1,
      };

      const createdJob = await this.deps.jobs.createJobWithOutbox(job, outbox);

      await this.deps.jobEvents.append({
        id: `evt_${randomUUID()}`,
        jobId: createdJob.id,
        userId: auth.userId,
        sequence: 1,
        eventType: 'JOB_CREATED',
        fromStatus: null,
        toStatus: createdJob.status,
        workerId: null,
        executionId: null,
        attempt: 0,
        message: `Job submitted (${createdJob.jobType}, priority=${createdJob.priority})`,
        correlationId,
        timestamp: nowIso,
        ttl: 7_776_000,
      });

      if (reservedRecord) {
        await this.deps.idempotency.updateSubmission(
          { ...reservedRecord, status: 'COMMITTED', ttl: 86_400 },
          reservedRecord._etag,
        );
      }

      this.deps.telemetry.trackEvent('job_submitted', {
        jobId: createdJob.id,
        jobType: createdJob.jobType,
        priority: createdJob.priority,
      });
      await this.emitRealtime(createdJob);

      return { job: createdJob, idempotentReplay: false };
    } catch (err) {
      if (uploadedBlobPath) {
        await this.deps.storage
          .deleteIfExists(this.uploadsContainer, uploadedBlobPath)
          .catch(() => {});
      }
      if (reservedRecord) {
        await this.deps.idempotency.deleteSubmission(submissionId, auth.userId).catch(() => {});
      }
      throw err;
    }
  }

  async getJob(jobId: string, auth: AuthContext): Promise<JobEntity> {
    const job =
      auth.role === 'ADMIN'
        ? await this.deps.jobs.getByIdAdmin(jobId)
        : await this.deps.jobs.getById(jobId, auth.userId);

    if (!job) {
      // If a regular USER requests another user's job ID, check admin view?
      // No: keeping single-partition 1-RU read for USER returns 404 without cross-partition leak;
      // if job exists under auth.userId, assertJobOwnership still guards explicitly.
      throw new NotFoundError(`Job ${jobId} not found`);
    }

    assertJobOwnership(job, auth);
    return job;
  }

  async listJobs(
    auth: AuthContext,
    filter: Omit<JobListFilter, 'userId'> & { userId?: string },
  ): Promise<PaginatedResult<JobEntity>> {
    const scopedUserId = auth.role === 'ADMIN' ? filter.userId : auth.userId;
    return this.deps.jobs.list({
      ...filter,
      userId: scopedUserId,
    });
  }

  async getJobHistory(jobId: string, auth: AuthContext): Promise<JobExecutionEventEntity[]> {
    const job = await this.getJob(jobId, auth);
    return this.deps.jobEvents.listByJobId(job.id);
  }

  async getJobOutputUrl(
    jobId: string,
    auth: AuthContext,
  ): Promise<{ downloadUrl: string; expiresInSeconds: number; mimeType: string }> {
    const job = await this.getJob(jobId, auth);
    if (job.status !== 'COMPLETED' || !job.outputFile) {
      throw new ConflictError('Job output is only available for COMPLETED jobs', {
        status: job.status,
      });
    }
    const expiresInSeconds = 300;
    const downloadUrl = await this.deps.storage.generateReadSasUrl(
      job.outputFile.blobContainer,
      job.outputFile.blobPath,
      expiresInSeconds,
      `${job.jobName.replace(/[^a-zA-Z0-9._-]/g, '_')}_output`,
    );
    return {
      downloadUrl,
      expiresInSeconds,
      mimeType: job.outputFile.mimeType,
    };
  }

  async downloadLocalBlob(
    container: string,
    blobPath: string,
    expEpochSeconds: number,
    auth: AuthContext,
  ): Promise<Buffer> {
    if (!Number.isFinite(expEpochSeconds) || Math.floor(Date.now() / 1000) > expEpochSeconds) {
      throw new UnauthorizedError('Local download link expired');
    }
    if (auth.role !== 'ADMIN' && !blobPath.startsWith(`${auth.userId}/`)) {
      throw new ForbiddenError('You do not have permission to download this file');
    }
    return this.deps.storage.downloadBuffer(container, blobPath);
  }

  async cancelJob(jobId: string, auth: AuthContext, correlationId: string): Promise<JobEntity> {
    const job = await this.getJob(jobId, auth);
    const nowIso = new Date().toISOString();
    const existingEvents = await this.deps.jobEvents.listByJobId(job.id);
    const nextSequence = existingEvents.length + 1;

    if (job.status === 'PROCESSING') {
      if (job.cancellationRequested) {
        return job;
      }
      const updated = await this.deps.jobs.replaceWithEtag(
        {
          ...job,
          cancellationRequested: true,
          updatedAt: nowIso,
        },
        job._etag!,
      );
      await this.deps.jobEvents.append({
        id: `evt_${randomUUID()}`,
        jobId: updated.id,
        userId: updated.userId,
        sequence: nextSequence,
        eventType: 'CANCELLATION_REQUESTED',
        fromStatus: 'PROCESSING',
        toStatus: 'PROCESSING',
        workerId: updated.workerId,
        executionId: updated.executionId,
        attempt: updated.retryCount,
        message: 'Cooperative cancellation requested while job is PROCESSING',
        correlationId,
        timestamp: nowIso,
        ttl: 7_776_000,
      });
      return updated;
    }

    JobStateMachine.assertTransition(job.status, 'CANCELLED');

    if (job.status === 'SCHEDULED' && job.scheduledSequenceNumber && this.deps.queuePublisher) {
      await this.deps.queuePublisher
        .cancelScheduled(job.scheduledSequenceNumber)
        .catch(() => {});
    }

    const updated = await this.deps.jobs.replaceWithEtag(
      {
        ...job,
        status: 'CANCELLED',
        cancellationRequested: true,
        completedAt: nowIso,
        updatedAt: nowIso,
      },
      job._etag!,
    );

    await this.deps.jobEvents.append({
      id: `evt_${randomUUID()}`,
      jobId: updated.id,
      userId: updated.userId,
      sequence: nextSequence,
      eventType: 'CANCELLATION_REQUESTED',
      fromStatus: job.status,
      toStatus: 'CANCELLED',
      workerId: updated.workerId,
      executionId: updated.executionId,
      attempt: updated.retryCount,
      message: `Job cancelled from ${job.status}`,
      correlationId,
      timestamp: nowIso,
      ttl: 7_776_000,
    });

    this.deps.telemetry.trackEvent('job_cancelled', { jobId: updated.id, fromStatus: job.status });
    await this.emitRealtime(updated);
    return updated;
  }

  async retryJob(jobId: string, auth: AuthContext, correlationId: string): Promise<JobEntity> {
    const job = await this.getJob(jobId, auth);
    JobStateMachine.assertTransition(job.status, 'QUEUED');

    const nowIso = new Date().toISOString();
    const nextDispatchSeq = job.dispatchSeq + 1;
    const existingEvents = await this.deps.jobEvents.listByJobId(job.id);
    const nextSequence = existingEvents.length + 1;

    const updatedJob: JobEntity = {
      ...job,
      status: 'QUEUED',
      dispatchSeq: nextDispatchSeq,
      error: null,
      cancellationRequested: false,
      startedAt: null,
      completedAt: null,
      processingDurationMs: null,
      workerId: null,
      executionId: null,
      updatedAt: nowIso,
    };

    const outbox: OutboxEntity = {
      id: `outbox_${job.id}_${nextDispatchSeq}`,
      userId: job.userId,
      docType: 'OUTBOX',
      jobId: job.id,
      eventType: 'JOB_DISPATCH',
      status: 'PENDING',
      dispatchSeq: nextDispatchSeq,
      payload: {
        jobId: job.id,
        userId: job.userId,
        jobType: job.jobType,
        priority: job.priority,
        scheduledAt: null,
        dispatchSeq: nextDispatchSeq,
        correlationId,
      },
      attempts: 0,
      lastError: null,
      dispatchedAt: null,
      createdAt: nowIso,
      ttl: -1,
    };

    const saved = await this.deps.jobs.retryJobWithOutbox(updatedJob, outbox, job._etag!);

    await this.deps.jobEvents.append({
      id: `evt_${randomUUID()}`,
      jobId: saved.id,
      userId: saved.userId,
      sequence: nextSequence,
      eventType: 'MANUAL_RETRY_REQUESTED',
      fromStatus: job.status,
      toStatus: 'QUEUED',
      workerId: null,
      executionId: null,
      attempt: saved.retryCount,
      message: `Manual retry enqueued via outbox (dispatchSeq=${nextDispatchSeq})`,
      correlationId,
      timestamp: nowIso,
      ttl: 7_776_000,
    });

    this.deps.telemetry.trackEvent('job_manual_retry', {
      jobId: saved.id,
      fromStatus: job.status,
      dispatchSeq: nextDispatchSeq,
    });
    await this.emitRealtime(saved);

    return saved;
  }
}
