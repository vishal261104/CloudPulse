import { randomUUID } from 'node:crypto';
import {
  ConflictError,
  JobStateMachine,
  type IJobEventRepository,
  type IJobRepository,
  type IRealtimePublisher,
  type ITelemetryService,
  type OutboxDispatchPayload,
} from '@cloudpulse/domain';
import { withCorrelation, type AppLogger } from '@cloudpulse/telemetry';

export interface DeadLetterMessageInput {
  payload: OutboxDispatchPayload;
  deadLetterReason?: string;
  deadLetterErrorDescription?: string;
  deliveryCount?: number;
}

export interface DlqHandleResult {
  jobId: string;
  action: 'MARKED_DEAD_LETTERED' | 'IGNORED_STALE' | 'ETAG_CONFLICT_RETRY';
}

export class DlqMonitorService {
  constructor(
    private readonly deps: {
      jobs: IJobRepository;
      jobEvents: IJobEventRepository;
      telemetry: ITelemetryService;
      logger: AppLogger;
      realtimePublisher?: IRealtimePublisher;
    },
  ) {}

  async handleDeadLetter(input: DeadLetterMessageInput): Promise<DlqHandleResult> {
    const { payload } = input;
    const log = withCorrelation(this.deps.logger, payload.correlationId, {
      jobId: payload.jobId,
      userId: payload.userId,
    });

    const job = await this.deps.jobs.getById(payload.jobId, payload.userId);
    if (
      !job ||
      job.status === 'COMPLETED' ||
      job.status === 'CANCELLED' ||
      job.status === 'DEAD_LETTERED' ||
      payload.dispatchSeq < job.dispatchSeq
    ) {
      log.info(
        { currentStatus: job?.status, dispatchSeq: payload.dispatchSeq },
        'Ignoring stale or already-terminal DLQ message',
      );
      return { jobId: payload.jobId, action: 'IGNORED_STALE' };
    }

    if (!JobStateMachine.canTransition(job.status, 'DEAD_LETTERED')) {
      log.warn({ currentStatus: job.status }, 'Cannot transition job to DEAD_LETTERED from current state');
      return { jobId: payload.jobId, action: 'IGNORED_STALE' };
    }

    const nowIso = new Date().toISOString();
    const reason = input.deadLetterReason ?? 'MaxDeliveryCountExceeded';
    const description =
      input.deadLetterErrorDescription ?? 'Message moved to Service Bus Dead-Letter Queue';

    try {
      await this.deps.jobs.replaceWithEtag(
        {
          ...job,
          status: 'DEAD_LETTERED',
          completedAt: nowIso,
          error: {
            code: reason,
            message: description,
            isTransient: false,
            failedAt: nowIso,
            attempt: input.deliveryCount ?? job.retryCount,
          },
          updatedAt: nowIso,
        },
        job._etag!,
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        return { jobId: payload.jobId, action: 'ETAG_CONFLICT_RETRY' };
      }
      throw err;
    }

    const existingEvents = await this.deps.jobEvents.listByJobId(job.id);
    await this.deps.jobEvents.append({
      id: `evt_${randomUUID()}`,
      jobId: job.id,
      userId: job.userId,
      sequence: existingEvents.length + 1,
      eventType: 'DEAD_LETTERED',
      fromStatus: job.status,
      toStatus: 'DEAD_LETTERED',
      workerId: job.workerId,
      executionId: job.executionId,
      attempt: input.deliveryCount ?? job.retryCount,
      message: `Job dead-lettered (${reason}): ${description}`,
      correlationId: payload.correlationId,
      timestamp: nowIso,
      ttl: 7_776_000,
    });

    this.deps.telemetry.trackEvent('dlq_job_marked', {
      jobId: job.id,
      reason,
      priority: payload.priority,
    });
    if (this.deps.realtimePublisher) {
      await this.deps.realtimePublisher
        .publishJobUpdate({
          jobId: job.id,
          userId: job.userId,
          status: 'DEAD_LETTERED',
          jobType: job.jobType,
          priority: job.priority,
          retryCount: job.retryCount,
          workerId: job.workerId,
          correlationId: payload.correlationId,
          timestamp: nowIso,
        })
        .catch(() => {});
    }
    log.warn({ reason }, 'Marked job as DEAD_LETTERED from Service Bus DLQ');
    return { jobId: job.id, action: 'MARKED_DEAD_LETTERED' };
  }
}
