import { randomUUID } from 'node:crypto';
import {
  AppError,
  ConflictError,
  JobStateMachine,
  PermanentError,
  calculateBackoffMs,
  type IJobEventRepository,
  type IJobRepository,
  type IQueuePublisher,
  type ITelemetryService,
  type OutboxEntity,
} from '@cloudpulse/domain';
import { withCorrelation, type AppLogger } from '@cloudpulse/telemetry';

export interface OutboxDispatcherOptions {
  maxPublishRetriesInInvocation?: number;
  maxOutboxAttempts?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface OutboxItemOutcome {
  outboxId: string;
  outcome: 'DISPATCHED' | 'SKIPPED_CANCELLED' | 'ALREADY_HANDLED' | 'POISON_FAILED';
}

export interface OutboxDispatchReport {
  processed: number;
  outcomes: OutboxItemOutcome[];
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isOutboxEntity(doc: unknown): doc is OutboxEntity {
  return (
    typeof doc === 'object' &&
    doc !== null &&
    (doc as Partial<OutboxEntity>).docType === 'OUTBOX' &&
    typeof (doc as Partial<OutboxEntity>).id === 'string' &&
    typeof (doc as Partial<OutboxEntity>).userId === 'string'
  );
}

export class OutboxDispatcher {
  private readonly maxInInvocation: number;
  private readonly maxOutboxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly deps: {
      jobs: IJobRepository;
      jobEvents: IJobEventRepository;
      queuePublisher: IQueuePublisher;
      telemetry: ITelemetryService;
      logger: AppLogger;
    },
    options: OutboxDispatcherOptions = {},
  ) {
    this.maxInInvocation = options.maxPublishRetriesInInvocation ?? 3;
    this.maxOutboxAttempts = options.maxOutboxAttempts ?? 5;
    this.baseDelayMs = options.retryBaseDelayMs ?? 150;
    this.maxDelayMs = options.retryMaxDelayMs ?? 2000;
    this.sleep = options.sleepFn ?? defaultSleep;
  }

  async processBatch(changedDocs: unknown[]): Promise<OutboxDispatchReport> {
    const pendingDocs = changedDocs.filter(
      (d): d is OutboxEntity => isOutboxEntity(d) && d.status === 'PENDING',
    );

    const outcomes: OutboxItemOutcome[] = [];
    for (const doc of pendingDocs) {
      const outcome = await this.dispatchOne(doc);
      outcomes.push({ outboxId: doc.id, outcome });
    }

    return { processed: outcomes.length, outcomes };
  }

  async dispatchOne(candidate: OutboxEntity): Promise<OutboxItemOutcome['outcome']> {
    const log = withCorrelation(this.deps.logger, candidate.payload.correlationId, {
      outboxId: candidate.id,
      jobId: candidate.jobId,
    });

    // Re-read authoritative outbox document to avoid acting on stale Change Feed snapshots
    const latestOutbox = await this.deps.jobs.getOutboxById(candidate.id, candidate.userId);
    if (!latestOutbox || latestOutbox.status !== 'PENDING') {
      return 'ALREADY_HANDLED';
    }

    const job = await this.deps.jobs.getById(latestOutbox.jobId, latestOutbox.userId);
    if (!job || job.status === 'CANCELLED' || job.dispatchSeq > latestOutbox.dispatchSeq) {
      try {
        await this.deps.jobs.updateOutbox(
          {
            ...latestOutbox,
            status: 'SKIPPED_CANCELLED',
            ttl: 86_400,
          },
          latestOutbox._etag,
        );
      } catch (err) {
        if (err instanceof ConflictError) return 'ALREADY_HANDLED';
        throw err;
      }
      log.info('Outbox skipped because parent job was cancelled or superseded');
      return 'SKIPPED_CANCELLED';
    }

    const scheduledDate = latestOutbox.payload.scheduledAt
      ? new Date(latestOutbox.payload.scheduledAt)
      : undefined;
    const isFutureSchedule = scheduledDate && scheduledDate.getTime() > Date.now();

    let lastError: unknown;
    let attemptCount = 0;

    for (let i = 0; i < this.maxInInvocation; i++) {
      attemptCount++;
      try {
        const publishResult = await this.deps.queuePublisher.publishDispatch(latestOutbox.payload, {
          messageId: latestOutbox.id,
          correlationId: latestOutbox.payload.correlationId,
          ...(isFutureSchedule ? { scheduledEnqueueTimeUtc: scheduledDate } : {}),
        });

        // Mark DISPATCHED only AFTER publishDispatch succeeds
        const nowIso = new Date().toISOString();
        try {
          await this.deps.jobs.updateOutbox(
            {
              ...latestOutbox,
              status: 'DISPATCHED',
              attempts: latestOutbox.attempts + attemptCount,
              lastError: null,
              dispatchedAt: nowIso,
              ttl: 86_400,
            },
            latestOutbox._etag,
          );
        } catch (err) {
          if (err instanceof ConflictError) {
            log.warn('Outbox concurrently marked dispatched by another replica');
            return 'ALREADY_HANDLED';
          }
          throw err;
        }

        if (publishResult.sequenceNumber && job._etag) {
          await this.deps.jobs
            .replaceWithEtag(
              {
                ...job,
                scheduledSequenceNumber: publishResult.sequenceNumber,
                updatedAt: nowIso,
              },
              job._etag,
            )
            .catch((err) => {
              if (!(err instanceof ConflictError)) throw err;
            });
        }

        const existingEvents = await this.deps.jobEvents.listByJobId(job.id);
        await this.deps.jobEvents.append({
          id: `evt_${randomUUID()}`,
          jobId: job.id,
          userId: job.userId,
          sequence: existingEvents.length + 1,
          eventType: 'OUTBOX_DISPATCHED',
          fromStatus: job.status,
          toStatus: job.status,
          workerId: null,
          executionId: null,
          attempt: latestOutbox.attempts + attemptCount,
          message: `Dispatched to Service Bus (priority=${latestOutbox.payload.priority}, messageId=${latestOutbox.id})`,
          correlationId: latestOutbox.payload.correlationId,
          timestamp: nowIso,
          ttl: 7_776_000,
        });

        this.deps.telemetry.trackEvent('outbox_dispatched', {
          jobId: job.id,
          priority: latestOutbox.payload.priority,
        });
        return 'DISPATCHED';
      } catch (err) {
        lastError = err;
        const isPermanent = err instanceof PermanentError || (err instanceof AppError && !err.retryable);
        if (isPermanent) break;

        if (i < this.maxInInvocation - 1) {
          const delay = calculateBackoffMs({
            attempt: i,
            baseDelayMs: this.baseDelayMs,
            maxDelayMs: this.maxDelayMs,
          });
          await this.sleep(delay);
        }
      }
    }

    const totalAttempts = latestOutbox.attempts + attemptCount;
    const errMsg = lastError instanceof Error ? lastError.message : String(lastError);
    const isPermanentFailure =
      lastError instanceof PermanentError ||
      (lastError instanceof AppError && !lastError.retryable) ||
      totalAttempts >= this.maxOutboxAttempts;

    if (isPermanentFailure) {
      const nowIso = new Date().toISOString();
      await this.deps.jobs
        .updateOutbox(
          {
            ...latestOutbox,
            status: 'FAILED_DISPATCH',
            attempts: totalAttempts,
            lastError: errMsg,
            ttl: 604_800,
          },
          latestOutbox._etag,
        )
        .catch(() => {});

      if (JobStateMachine.canTransition(job.status, 'FAILED') && job._etag) {
        await this.deps.jobs
          .replaceWithEtag(
            {
              ...job,
              status: 'FAILED',
              completedAt: nowIso,
              error: {
                code: 'OUTBOX_DISPATCH_FAILED',
                message: errMsg,
                isTransient: false,
                failedAt: nowIso,
                attempt: totalAttempts,
              },
              updatedAt: nowIso,
            },
            job._etag,
          )
          .catch(() => {});

        const existingEvents = await this.deps.jobEvents.listByJobId(job.id);
        await this.deps.jobEvents.append({
          id: `evt_${randomUUID()}`,
          jobId: job.id,
          userId: job.userId,
          sequence: existingEvents.length + 1,
          eventType: 'JOB_FAILED',
          fromStatus: job.status,
          toStatus: 'FAILED',
          workerId: null,
          executionId: null,
          attempt: totalAttempts,
          message: `Outbox dispatch failed permanently: ${errMsg}`,
          correlationId: latestOutbox.payload.correlationId,
          timestamp: nowIso,
          ttl: 7_776_000,
        });
      }

      this.deps.telemetry.trackException(
        lastError instanceof Error ? lastError : new Error(errMsg),
        { outboxId: latestOutbox.id, jobId: job.id, poison: 'true' },
      );
      log.error({ err: errMsg, totalAttempts }, 'Poison outbox document marked FAILED_DISPATCH');
      return 'POISON_FAILED';
    }

    // Transient failure below maxOutboxAttempts: persist attempt count and throw to hold Change Feed lease
    await this.deps.jobs
      .updateOutbox(
        {
          ...latestOutbox,
          attempts: totalAttempts,
          lastError: errMsg,
        },
        latestOutbox._etag,
      )
      .catch(() => {});

    this.deps.telemetry.trackEvent('outbox_dispatch_retry_deferred', {
      outboxId: latestOutbox.id,
      attempts: totalAttempts,
    });

    throw lastError;
  }
}
