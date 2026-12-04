import { randomUUID } from 'node:crypto';
import {
  AppError,
  ConflictError,
  JobStateMachine,
  PermanentError,
  calculateBackoffMs,
  type IBlobStorageService,
  type IIdempotencyRepository,
  type IJobEventRepository,
  type IJobRepository,
  type IQueuePublisher,
  type IRealtimePublisher,
  type ITelemetryService,
  type JobEntity,
  type JobEventType,
  type JobStatus,
  type OutboxDispatchPayload,
} from '@cloudpulse/domain';
import {
  JobCancelledError,
  LeaseFencedError,
  type ProcessorRegistry,
} from '@cloudpulse/processors';
import { withCorrelation, type AppLogger } from '@cloudpulse/telemetry';
import { LeaseFenceManager } from './leaseFenceManager.js';
import type { HeartbeatService } from './heartbeatService.js';

export interface MessageSettlementActions {
  complete: () => Promise<void>;
  abandon: () => Promise<void>;
  deadLetter: (reason: string, description: string) => Promise<void>;
  renewLock?: () => Promise<void>;
}

export interface IncomingWorkerMessage {
  payload: OutboxDispatchPayload;
  deliveryCount: number;
  actions: MessageSettlementActions;
}

export interface WorkerRunnerDeps {
  jobs: IJobRepository;
  jobEvents: IJobEventRepository;
  idempotency: IIdempotencyRepository;
  storage: IBlobStorageService;
  queuePublisher: IQueuePublisher;
  realtimePublisher?: IRealtimePublisher;
  processorRegistry: ProcessorRegistry;
  telemetry: ITelemetryService;
  logger: AppLogger;
  heartbeat?: HeartbeatService;
  workerId: string;
  leaseDurationMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  outputsContainer?: string;
}

export class WorkerRunner {
  private readonly leaseManager: LeaseFenceManager;
  private readonly leaseDurationMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly outputsContainer: string;

  constructor(private readonly deps: WorkerRunnerDeps) {
    this.leaseManager = new LeaseFenceManager(deps.idempotency);
    this.leaseDurationMs = deps.leaseDurationMs ?? 90_000;
    this.retryBaseDelayMs = deps.retryBaseDelayMs ?? 2_000;
    this.retryMaxDelayMs = deps.retryMaxDelayMs ?? 60_000;
    this.outputsContainer =
      deps.outputsContainer ?? process.env.AZURE_STORAGE_OUTPUTS_CONTAINER ?? 'outputs';
  }

  private async notifyRealtime(job: JobEntity): Promise<void> {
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

  private async appendEvent(
    job: JobEntity,
    eventType: JobEventType,
    fromStatus: JobStatus | null,
    toStatus: JobStatus | null,
    message: string,
    executionId: string | null,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const existing = await this.deps.jobEvents.listByJobId(job.id);
    await this.deps.jobEvents.append({
      id: `evt_${randomUUID()}`,
      jobId: job.id,
      userId: job.userId,
      sequence: existing.length + 1,
      eventType,
      fromStatus,
      toStatus,
      workerId: this.deps.workerId,
      executionId,
      attempt: job.retryCount,
      message,
      metadata,
      correlationId: job.correlationId,
      timestamp: new Date().toISOString(),
      ttl: 7_776_000,
    });
  }

  async processMessage(msg: IncomingWorkerMessage): Promise<'COMPLETED' | 'RETRY_SCHEDULED' | 'FAILED' | 'DEAD_LETTERED' | 'CANCELLED' | 'SKIPPED' | 'ABANDONED'> {
    const { payload, actions } = msg;
    const log = withCorrelation(this.deps.logger, payload.correlationId, {
      jobId: payload.jobId,
      workerId: this.deps.workerId,
      priority: payload.priority,
    });

    // 0. Reject new work immediately if worker is draining for shutdown
    if (this.deps.heartbeat?.isDraining()) {
      log.info('Worker is draining; abandoning delivery for peer pickup');
      await actions.abandon();
      return 'ABANDONED';
    }

    // 1. Pre-flight authoritative DB read
    const initialJob = await this.deps.jobs.getById(payload.jobId, payload.userId);
    if (
      !initialJob ||
      initialJob.status === 'COMPLETED' ||
      initialJob.status === 'CANCELLED' ||
      initialJob.status === 'FAILED' ||
      initialJob.status === 'DEAD_LETTERED' ||
      payload.dispatchSeq < initialJob.dispatchSeq
    ) {
      if (initialJob?.status === 'COMPLETED' && initialJob.executionId) {
        await this.leaseManager
          .completeLease(initialJob.id, initialJob.activeLeaseEpoch, initialJob.executionId)
          .catch(() => {});
      }
      log.info({ dbStatus: initialJob?.status }, 'Skipping duplicate or stale message');
      await actions.complete();
      return 'SKIPPED';
    }

    if (initialJob.cancellationRequested) {
      if (JobStateMachine.canTransition(initialJob.status, 'CANCELLED')) {
        const cancelled = await this.deps.jobs.replaceWithEtag(
          {
            ...initialJob,
            status: 'CANCELLED',
            completedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          initialJob._etag!,
        );
        await this.appendEvent(
          cancelled,
          'CANCELLATION_REQUESTED',
          initialJob.status,
          'CANCELLED',
          'Job cancelled prior to worker execution',
          null,
        );
        await this.notifyRealtime(cancelled);
      }
      await actions.complete();
      return 'CANCELLED';
    }

    // 2. Acquire or steal fenced execution lease
    const leaseRes = await this.leaseManager.acquireOrStealLease(
      initialJob.id,
      payload.dispatchSeq,
      this.deps.workerId,
      this.leaseDurationMs,
    );

    if (!leaseRes.acquired) {
      if (leaseRes.reason === 'ALREADY_COMPLETED') {
        await actions.complete();
        return 'SKIPPED';
      }
      log.info('Active lease held by another worker; abandoning delivery');
      await actions.abandon();
      return 'ABANDONED';
    }

    const { leaseEpoch, executionId } = leaseRes.lease;
    if (leaseEpoch <= initialJob.activeLeaseEpoch) {
      log.warn(
        { leaseEpoch, jobEpoch: initialJob.activeLeaseEpoch },
        'Stale leaseEpoch detected; abandoning',
      );
      await actions.abandon();
      return 'ABANDONED';
    }

    // 3. Fenced transition -> PROCESSING
    const startMs = Date.now();
    const startIso = new Date(startMs).toISOString();
    const isCrashTakeover = initialJob.status === 'PROCESSING';
    JobStateMachine.assertTransition(initialJob.status, 'PROCESSING', {
      currentLeaseEpoch: initialJob.activeLeaseEpoch,
      incomingLeaseEpoch: leaseEpoch,
    });

    let processingJob: JobEntity;
    try {
      const queueWaitMs =
        initialJob.queueWaitMs ??
        Math.max(0, startMs - new Date(initialJob.createdAt).getTime());

      processingJob = await this.deps.jobs.replaceWithEtag(
        {
          ...initialJob,
          status: 'PROCESSING',
          activeLeaseEpoch: leaseEpoch,
          executionId,
          workerId: this.deps.workerId,
          startedAt: initialJob.startedAt ?? startIso,
          queueWaitMs,
          updatedAt: startIso,
        },
        initialJob._etag!,
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        await actions.abandon();
        return 'ABANDONED';
      }
      throw err;
    }

    await this.appendEvent(
      processingJob,
      'LEASE_ACQUIRED',
      initialJob.status,
      'PROCESSING',
      isCrashTakeover
        ? `Crash takeover acquired leaseEpoch=${leaseEpoch}`
        : `Worker acquired leaseEpoch=${leaseEpoch} and started ${processingJob.jobType}`,
      executionId,
      { leaseEpoch, deliveryCount: msg.deliveryCount },
    );
    await this.notifyRealtime(processingJob);

    this.deps.heartbeat?.incrementActive();
    const abortController = new AbortController();
    const renewIntervalMs = Math.max(1_000, Math.floor(this.leaseDurationMs / 3));
    const renewalTimer = setInterval(async () => {
      try {
        await this.leaseManager.renewLease(
          processingJob.id,
          leaseEpoch,
          executionId,
          this.leaseDurationMs,
        );
        if (actions.renewLock) {
          await actions.renewLock();
        }
      } catch {
        abortController.abort();
      }
    }, renewIntervalMs);
    renewalTimer.unref();

    try {
      // 4. Download input buffer if present & run processor
      const inputBuffer = processingJob.inputFile
        ? await this.deps.storage.downloadBuffer(
            processingJob.inputFile.blobContainer,
            processingJob.inputFile.blobPath,
          )
        : null;

      const processor = this.deps.processorRegistry.get(processingJob.jobType);
      processor.validateInput(processingJob.payload, inputBuffer !== null);

      const result = await processor.process({
        job: processingJob,
        inputBuffer,
        signal: abortController.signal,
        reportProgress: async (percent, message) => {
          this.deps.telemetry.trackEvent('job_progress', {
            jobId: processingJob.id,
            percent,
            message,
          });
        },
        isCancellationRequested: async () => {
          const fresh = await this.deps.jobs.getById(processingJob.id, processingJob.userId);
          return fresh?.cancellationRequested === true;
        },
      });

      // 5. Deterministic output upload
      const outputBlobPath = `${processingJob.userId}/${processingJob.id}/result.${result.outputExtension}`;
      const uploaded = await this.deps.storage.upload({
        container: this.outputsContainer,
        blobPath: outputBlobPath,
        contentType: result.outputMimeType,
        data: result.outputBuffer,
        contentLength: result.outputBuffer.byteLength,
      });

      // 6. Fenced completion check & commit
      const latest = await this.deps.jobs.getById(processingJob.id, processingJob.userId);
      if (!latest || latest.activeLeaseEpoch !== leaseEpoch || latest.executionId !== executionId) {
        throw new LeaseFencedError();
      }

      const endMs = Date.now();
      const endIso = new Date(endMs).toISOString();
      const durationMs = Math.max(1, endMs - startMs);

      JobStateMachine.assertTransition(latest.status, 'COMPLETED');
      const completedJob = await this.deps.jobs.replaceWithEtag(
        {
          ...latest,
          status: 'COMPLETED',
          outputFile: {
            blobContainer: this.outputsContainer,
            blobPath: uploaded.blobPath,
            originalName: `result.${result.outputExtension}`,
            mimeType: result.outputMimeType,
            sizeBytes: uploaded.sizeBytes,
          },
          completedAt: endIso,
          processingDurationMs: durationMs,
          error: null,
          updatedAt: endIso,
        },
        latest._etag!,
      );

      await this.appendEvent(
        completedJob,
        'JOB_COMPLETED',
        'PROCESSING',
        'COMPLETED',
        `Job completed in ${durationMs}ms`,
        executionId,
        result.summary,
      );

      await this.leaseManager.completeLease(completedJob.id, leaseEpoch, executionId);
      await actions.complete();
      await this.notifyRealtime(completedJob);

      this.deps.heartbeat?.recordSuccess(durationMs);
      this.deps.telemetry.trackMetric('job_processing_duration_ms', durationMs, {
        jobType: completedJob.jobType,
        priority: completedJob.priority,
      });
      return 'COMPLETED';
    } catch (err) {
      if (err instanceof LeaseFencedError || abortController.signal.aborted) {
        log.warn({ leaseEpoch }, 'Worker fenced out; abandoning message');
        await actions.abandon();
        return 'ABANDONED';
      }

      const latest = await this.deps.jobs.getById(processingJob.id, processingJob.userId);
      if (!latest || latest.activeLeaseEpoch !== leaseEpoch || latest.executionId !== executionId) {
        await actions.abandon();
        return 'ABANDONED';
      }

      const nowIso = new Date().toISOString();

      if (err instanceof JobCancelledError) {
        JobStateMachine.assertTransition(latest.status, 'CANCELLED');
        const cancelled = await this.deps.jobs.replaceWithEtag(
          {
            ...latest,
            status: 'CANCELLED',
            completedAt: nowIso,
            updatedAt: nowIso,
          },
          latest._etag!,
        );
        await this.appendEvent(
          cancelled,
          'CANCELLATION_REQUESTED',
          'PROCESSING',
          'CANCELLED',
          'Job cancelled cooperatively during execution',
          executionId,
        );
        await this.leaseManager.completeLease(cancelled.id, leaseEpoch, executionId);
        await actions.complete();
        await this.notifyRealtime(cancelled);
        return 'CANCELLED';
      }

      const isPermanent =
        err instanceof PermanentError || (err instanceof AppError && !err.retryable);
      const errMsg = err instanceof Error ? err.message : String(err);
      const errCode = err instanceof AppError ? err.code : 'WORKER_EXECUTION_ERROR';

      if (isPermanent) {
        JobStateMachine.assertTransition(latest.status, 'FAILED');
        const failed = await this.deps.jobs.replaceWithEtag(
          {
            ...latest,
            status: 'FAILED',
            completedAt: nowIso,
            error: {
              code: errCode,
              message: errMsg,
              isTransient: false,
              failedAt: nowIso,
              attempt: latest.retryCount,
            },
            updatedAt: nowIso,
          },
          latest._etag!,
        );
        await this.appendEvent(
          failed,
          'JOB_FAILED',
          'PROCESSING',
          'FAILED',
          `Permanent failure: ${errMsg}`,
          executionId,
        );
        await this.leaseManager.completeLease(failed.id, leaseEpoch, executionId);
        await actions.complete();
        await this.notifyRealtime(failed);
        this.deps.heartbeat?.recordFailure();
        return 'FAILED';
      }

      // Transient error: schedule backoff retry FIRST, then commit RETRYING
      if (latest.retryCount < latest.maxRetries) {
        const delayMs = calculateBackoffMs({
          attempt: latest.retryCount,
          baseDelayMs: this.retryBaseDelayMs,
          maxDelayMs: this.retryMaxDelayMs,
        });
        const nextRetryCount = latest.retryCount + 1;
        const nextDispatchSeq = latest.dispatchSeq + 1;
        const scheduledRetryAt = new Date(Date.now() + delayMs);

        JobStateMachine.assertTransition(latest.status, 'RETRYING');

        let scheduledSeq: string | null = null;
        try {
          const pubRes = await this.deps.queuePublisher.publishDispatch(
            {
              jobId: latest.id,
              userId: latest.userId,
              jobType: latest.jobType,
              priority: latest.priority,
              scheduledAt: scheduledRetryAt.toISOString(),
              dispatchSeq: nextDispatchSeq,
              correlationId: latest.correlationId,
            },
            {
              messageId: `retry_${latest.id}_${nextDispatchSeq}`,
              correlationId: latest.correlationId,
              scheduledEnqueueTimeUtc: scheduledRetryAt,
            },
          );
          scheduledSeq = pubRes.sequenceNumber;
        } catch (pubErr) {
          log.warn({ err: pubErr }, 'Failed to schedule retry message; abandoning current delivery');
          await actions.abandon();
          this.deps.heartbeat?.recordFailure();
          return 'ABANDONED';
        }

        let retrying: JobEntity;
        try {
          retrying = await this.deps.jobs.replaceWithEtag(
            {
              ...latest,
              status: 'RETRYING',
              retryCount: nextRetryCount,
              dispatchSeq: nextDispatchSeq,
              scheduledSequenceNumber: scheduledSeq,
              error: {
                code: errCode,
                message: errMsg,
                isTransient: true,
                failedAt: nowIso,
                attempt: nextRetryCount,
              },
              updatedAt: nowIso,
            },
            latest._etag!,
          );
        } catch (etagErr) {
          if (scheduledSeq) {
            await this.deps.queuePublisher.cancelScheduled(scheduledSeq).catch(() => {});
          }
          if (etagErr instanceof ConflictError) {
            await actions.abandon();
            return 'ABANDONED';
          }
          throw etagErr;
        }

        await this.appendEvent(
          retrying,
          'RETRY_SCHEDULED',
          'PROCESSING',
          'RETRYING',
          `Transient error (${errMsg}); scheduled retry ${nextRetryCount}/${retrying.maxRetries} in ${delayMs}ms`,
          executionId,
          { delayMs, nextRetryCount, nextDispatchSeq },
        );

        await actions.complete();
        await this.notifyRealtime(retrying);
        this.deps.heartbeat?.recordFailure();
        return 'RETRY_SCHEDULED';
      }

      // Retries exhausted -> DEAD_LETTERED
      JobStateMachine.assertTransition(latest.status, 'DEAD_LETTERED');
      const deadLettered = await this.deps.jobs.replaceWithEtag(
        {
          ...latest,
          status: 'DEAD_LETTERED',
          completedAt: nowIso,
          error: {
            code: 'RETRIES_EXHAUSTED',
            message: errMsg,
            isTransient: true,
            failedAt: nowIso,
            attempt: latest.retryCount,
          },
          updatedAt: nowIso,
        },
        latest._etag!,
      );

      await this.appendEvent(
        deadLettered,
        'DEAD_LETTERED',
        'PROCESSING',
        'DEAD_LETTERED',
        `Retries exhausted (${latest.maxRetries}); moved to DLQ: ${errMsg}`,
        executionId,
      );
      await this.leaseManager.completeLease(deadLettered.id, leaseEpoch, executionId);
      await actions.deadLetter('RetriesExhausted', errMsg);
      await this.notifyRealtime(deadLettered);
      this.deps.heartbeat?.recordFailure();
      return 'DEAD_LETTERED';
    } finally {
      clearInterval(renewalTimer);
      this.deps.heartbeat?.decrementActive();
    }
  }
}
