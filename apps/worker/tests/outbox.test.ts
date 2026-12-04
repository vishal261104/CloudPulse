import { describe, expect, it, vi } from 'vitest';
import {
  LocalQueueBus,
  createRepositories,
} from '@cloudpulse/azure-adapters';
import {
  TransientError,
  type IQueuePublisher,
  type JobEntity,
  type OutboxEntity,
} from '@cloudpulse/domain';
import { createLogger, StructuredTelemetryService } from '@cloudpulse/telemetry';
import { DlqMonitorService } from '../src/ops/dlqMonitor.js';
import { OutboxDispatcher } from '../src/ops/outboxDispatcher.js';

function makeJobAndOutbox(overrides: Partial<JobEntity> = {}): {
  job: JobEntity;
  outbox: OutboxEntity;
} {
  const now = new Date().toISOString();
  const job: JobEntity = {
    id: 'job_1',
    userId: 'ten_1',
    docType: 'JOB',
    jobType: 'PDF_PROCESSING',
    jobName: 'Outbox Test Job',
    status: 'QUEUED',
    priority: 'HIGH',
    payload: {},
    inputFile: null,
    outputFile: null,
    scheduledAt: null,
    scheduledSequenceNumber: null,
    startedAt: null,
    completedAt: null,
    queueWaitMs: null,
    processingDurationMs: null,
    retryCount: 0,
    maxRetries: 3,
    dispatchSeq: 1,
    activeLeaseEpoch: 0,
    executionId: null,
    workerId: null,
    cancellationRequested: false,
    idempotencyKey: 'idem-1',
    correlationId: 'corr-1',
    error: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };

  const outbox: OutboxEntity = {
    id: `outbox_${job.id}_${job.dispatchSeq}`,
    userId: job.userId,
    docType: 'OUTBOX',
    jobId: job.id,
    eventType: 'JOB_DISPATCH',
    status: 'PENDING',
    dispatchSeq: job.dispatchSeq,
    payload: {
      jobId: job.id,
      userId: job.userId,
      jobType: job.jobType,
      priority: job.priority,
      scheduledAt: job.scheduledAt,
      dispatchSeq: job.dispatchSeq,
      correlationId: job.correlationId,
    },
    attempts: 0,
    lastError: null,
    dispatchedAt: null,
    createdAt: now,
    ttl: -1,
  };

  return { job, outbox };
}

describe('Phase 6: OutboxDispatcher & DlqMonitorService', () => {
  const logger = createLogger({ serviceName: 'worker-test', level: 'silent' });
  const telemetry = new StructuredTelemetryService(logger);

  it('dispatches pending outbox to Service Bus and marks DISPATCHED only after publish', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    const dispatcher = new OutboxDispatcher(
      { jobs: repos.jobs, jobEvents: repos.jobEvents, queuePublisher: bus, telemetry, logger },
      { sleepFn: async () => {} },
    );

    const pending = await repos.jobs.listPendingOutbox();
    const report = await dispatcher.processBatch(pending);
    expect(report.processed).toBe(1);
    expect(report.outcomes[0]?.outcome).toBe('DISPATCHED');

    const storedOutbox = await repos.jobs.getOutboxById(outbox.id, job.userId);
    expect(storedOutbox?.status).toBe('DISPATCHED');
    expect(storedOutbox?.ttl).toBe(86_400);

    const received = bus.receiveNext('HIGH');
    expect(received?.messageId).toBe(outbox.id);
    expect(received?.body.jobId).toBe(job.id);
  });

  it('retries transient publish failures with backoff and succeeds', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const realBus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    let calls = 0;
    const flakyPublisher: IQueuePublisher = {
      publishDispatch: async (payload, opts) => {
        calls++;
        if (calls < 3) throw new TransientError('Service Bus 503');
        return realBus.publishDispatch(payload, opts);
      },
      cancelScheduled: (seq) => realBus.cancelScheduled(seq),
      getMetrics: () => realBus.getMetrics(),
    };

    const sleepSpy = vi.fn(async () => {});
    const dispatcher = new OutboxDispatcher(
      {
        jobs: repos.jobs,
        jobEvents: repos.jobEvents,
        queuePublisher: flakyPublisher,
        telemetry,
        logger,
      },
      { maxPublishRetriesInInvocation: 3, sleepFn: sleepSpy },
    );

    const outcome = await dispatcher.dispatchOne(outbox);
    expect(outcome).toBe('DISPATCHED');
    expect(calls).toBe(3);
    expect(sleepSpy).toHaveBeenCalledTimes(2);
  });

  it('handles dispatcher crash after publish without duplicate queue delivery', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    // Simulate crash right after publishDispatch succeeds before updateOutbox persists
    const spy = vi
      .spyOn(repos.jobs, 'updateOutbox')
      .mockRejectedValueOnce(new Error('Simulated crash before marking DISPATCHED'));

    const dispatcher1 = new OutboxDispatcher(
      { jobs: repos.jobs, jobEvents: repos.jobEvents, queuePublisher: bus, telemetry, logger },
      { maxPublishRetriesInInvocation: 1, sleepFn: async () => {} },
    );

    await expect(dispatcher1.dispatchOne(outbox)).rejects.toThrow(/Simulated crash/);
    spy.mockRestore();
    // Outbox must STILL be PENDING
    const stillPending = await repos.jobs.getOutboxById(outbox.id, job.userId);
    expect(stillPending?.status).toBe('PENDING');

    // Change Feed redelivers -> second dispatcher republishes with same messageId; Bus deduplicates
    const dispatcher2 = new OutboxDispatcher(
      { jobs: repos.jobs, jobEvents: repos.jobEvents, queuePublisher: bus, telemetry, logger },
      { sleepFn: async () => {} },
    );
    const outcome = await dispatcher2.dispatchOne(stillPending!);
    expect(outcome).toBe('DISPATCHED');

    // Queue has exactly 1 copy of the message thanks to messageId deduplication
    const metrics = await bus.getMetrics();
    expect(metrics.find((m) => m.queueId === 'sub-high')!.activeMessageCount).toBe(1);
  });

  it('defers transient outage below maxAttempts and isolates poison outbox after maxAttempts', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    const downPublisher: IQueuePublisher = {
      publishDispatch: async () => {
        throw new TransientError('Service Bus unreachable');
      },
      cancelScheduled: async () => {},
      getMetrics: async () => [],
    };

    const dispatcher = new OutboxDispatcher(
      {
        jobs: repos.jobs,
        jobEvents: repos.jobEvents,
        queuePublisher: downPublisher,
        telemetry,
        logger,
      },
      { maxPublishRetriesInInvocation: 2, maxOutboxAttempts: 4, sleepFn: async () => {} },
    );

    // First invocation (2 attempts < 4) throws to hold Change Feed checkpoint
    await expect(dispatcher.dispatchOne(outbox)).rejects.toThrow(/Service Bus unreachable/);
    const afterFirst = await repos.jobs.getOutboxById(outbox.id, job.userId);
    expect(afterFirst?.status).toBe('PENDING');
    expect(afterFirst?.attempts).toBe(2);

    // Second invocation (total 4 attempts >= 4) marks poison FAILED_DISPATCH + job FAILED
    const outcome = await dispatcher.dispatchOne(afterFirst!);
    expect(outcome).toBe('POISON_FAILED');
    const failedOutbox = await repos.jobs.getOutboxById(outbox.id, job.userId);
    expect(failedOutbox?.status).toBe('FAILED_DISPATCH');
    const failedJob = await repos.jobs.getById(job.id, job.userId);
    expect(failedJob?.status).toBe('FAILED');
  });

  it('handles concurrent dispatchers safely via ETag conflict handling', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    const d1 = new OutboxDispatcher(
      { jobs: repos.jobs, jobEvents: repos.jobEvents, queuePublisher: bus, telemetry, logger },
      { sleepFn: async () => {} },
    );
    const d2 = new OutboxDispatcher(
      { jobs: repos.jobs, jobEvents: repos.jobEvents, queuePublisher: bus, telemetry, logger },
      { sleepFn: async () => {} },
    );

    const [r1, r2] = await Promise.all([d1.dispatchOne(outbox), d2.dispatchOne(outbox)]);
    expect([r1, r2].sort()).toEqual(['ALREADY_HANDLED', 'DISPATCHED']);
  });

  it('skips cancelled jobs and stores scheduledSequenceNumber for scheduled jobs', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const bus = new LocalQueueBus();
    const dispatcher = new OutboxDispatcher(
      { jobs: repos.jobs, jobEvents: repos.jobEvents, queuePublisher: bus, telemetry, logger },
      { sleepFn: async () => {} },
    );

    const { job: cancelledJob, outbox: cancelledOutbox } = makeJobAndOutbox({
      id: 'job_cancelled',
      status: 'CANCELLED',
    });
    await repos.jobs.createJobWithOutbox(cancelledJob, cancelledOutbox);
    expect(await dispatcher.dispatchOne(cancelledOutbox)).toBe('SKIPPED_CANCELLED');

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const { job: schedJob, outbox: schedOutbox } = makeJobAndOutbox({
      id: 'job_sched',
      status: 'SCHEDULED',
      scheduledAt: futureIso,
    });
    await repos.jobs.createJobWithOutbox(schedJob, schedOutbox);
    expect(await dispatcher.dispatchOne(schedOutbox)).toBe('DISPATCHED');
    const updatedSched = await repos.jobs.getById(schedJob.id, schedJob.userId);
    expect(updatedSched?.scheduledSequenceNumber).toBeTruthy();
  });

  it('marks PROCESSING jobs DEAD_LETTERED in DlqMonitorService and ignores stale DLQs', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const { job, outbox } = makeJobAndOutbox({ status: 'PROCESSING', dispatchSeq: 2 });
    await repos.jobs.createJobWithOutbox(job, outbox);

    const monitor = new DlqMonitorService({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      telemetry,
      logger,
    });

    // Stale dispatchSeq=1 is ignored
    const stale = await monitor.handleDeadLetter({
      payload: { ...outbox.payload, dispatchSeq: 1 },
      deadLetterReason: 'MaxDeliveryCountExceeded',
    });
    expect(stale.action).toBe('IGNORED_STALE');

    // Current dispatchSeq=2 marks DEAD_LETTERED
    const res = await monitor.handleDeadLetter({
      payload: outbox.payload,
      deadLetterReason: 'MaxDeliveryCountExceeded',
      deadLetterErrorDescription: 'Worker crashed 5 times',
      deliveryCount: 5,
    });
    expect(res.action).toBe('MARKED_DEAD_LETTERED');

    const updated = await repos.jobs.getById(job.id, job.userId);
    expect(updated?.status).toBe('DEAD_LETTERED');
    expect(updated?.error?.code).toBe('MaxDeliveryCountExceeded');
  });
});
