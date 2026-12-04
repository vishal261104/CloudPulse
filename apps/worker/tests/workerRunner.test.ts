import { describe, expect, it, vi } from 'vitest';
import {
  LocalBlobStorageService,
  LocalQueueBus,
  createRepositories,
} from '@cloudpulse/azure-adapters';
import {
  TransientError,
  type ExecutionLeaseEntity,
  type JobEntity,
  type OutboxEntity,
} from '@cloudpulse/domain';
import {
  ProcessorRegistry,
  createDefaultProcessorRegistry,
  type IJobProcessor,
} from '@cloudpulse/processors';
import { createLogger, StructuredTelemetryService } from '@cloudpulse/telemetry';
import { HeartbeatService } from '../src/runtime/heartbeatService.js';
import { WorkerRunner, type MessageSettlementActions } from '../src/runtime/workerRunner.js';

function makeActions() {
  return {
    complete: vi.fn(async () => {}),
    abandon: vi.fn(async () => {}),
    deadLetter: vi.fn(async () => {}),
    renewLock: vi.fn(async () => {}),
  } satisfies MessageSettlementActions;
}

function makeJobAndOutbox(overrides: Partial<JobEntity> = {}): {
  job: JobEntity;
  outbox: OutboxEntity;
} {
  const now = new Date().toISOString();
  const job: JobEntity = {
    id: 'job_w1',
    userId: 'ten_1',
    docType: 'JOB',
    jobType: 'FILE_TRANSFORMATION',
    jobName: 'Worker Test Job',
    status: 'QUEUED',
    priority: 'HIGH',
    payload: { targetFormat: 'json', inlineContent: 'line1\nline2' },
    inputFile: null,
    outputFile: null,
    scheduledAt: null,
    scheduledSequenceNumber: null,
    startedAt: null,
    completedAt: null,
    queueWaitMs: null,
    processingDurationMs: null,
    retryCount: 0,
    maxRetries: 2,
    dispatchSeq: 1,
    activeLeaseEpoch: 0,
    executionId: null,
    workerId: null,
    cancellationRequested: false,
    idempotencyKey: 'idem-w1',
    correlationId: 'corr-w1',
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
    status: 'DISPATCHED',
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
    attempts: 1,
    lastError: null,
    dispatchedAt: now,
    createdAt: now,
    ttl: 86_400,
  };

  return { job, outbox };
}

describe('Phase 7: WorkerRunner, Lease Fencing & Retries', () => {
  const logger = createLogger({ serviceName: 'worker-runner-test', level: 'silent' });
  const telemetry = new StructuredTelemetryService(logger);

  it('executes job end-to-end, saves output blob, updates heartbeat, and ignores duplicate delivery', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const registry = createDefaultProcessorRegistry();
    const heartbeat = new HeartbeatService(repos.workers, {
      workerId: 'worker_high_1',
      profile: 'high',
      concurrencyLimit: 8,
      supportedJobTypes: registry.listSupportedJobTypes(),
    });

    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    const runner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      heartbeat,
      workerId: 'worker_high_1',
    });

    const actions1 = makeActions();
    const outcome1 = await runner.processMessage({
      payload: outbox.payload,
      deliveryCount: 1,
      actions: actions1,
    });
    expect(outcome1).toBe('COMPLETED');
    expect(actions1.complete).toHaveBeenCalledTimes(1);

    const completedJob = await repos.jobs.getById(job.id, job.userId);
    expect(completedJob?.status).toBe('COMPLETED');
    expect(completedJob?.outputFile?.blobPath).toBe('ten_1/job_w1/result.json');
    expect(completedJob?.activeLeaseEpoch).toBe(1);

    const outBuf = await storage.downloadBuffer('outputs', 'ten_1/job_w1/result.json');
    expect(JSON.parse(outBuf.toString('utf8')).lineCount).toBe(2);

    await heartbeat.sendHeartbeat();
    const workerMeta = await repos.workers.getById('worker_high_1');
    expect(workerMeta?.processedCount).toBe(1);

    // Duplicate redelivery must complete immediately without re-running
    const actions2 = makeActions();
    const outcome2 = await runner.processMessage({
      payload: outbox.payload,
      deliveryCount: 2,
      actions: actions2,
    });
    expect(outcome2).toBe('SKIPPED');
    expect(actions2.complete).toHaveBeenCalledTimes(1);
  });

  it('prevents concurrent execution when another worker holds an active lease', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const slowProcessor: IJobProcessor = {
      jobType: 'FILE_TRANSFORMATION',
      validateInput: () => {},
      process: async () => {
        await gate;
        return {
          outputBuffer: Buffer.from('done'),
          outputExtension: 'txt',
          outputMimeType: 'text/plain',
          summary: {},
        };
      },
    };
    const registry = new ProcessorRegistry().register(slowProcessor);

    const runner1 = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      workerId: 'w_1',
    });
    const runner2 = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      workerId: 'w_2',
    });

    const a1 = makeActions();
    const a2 = makeActions();
    const p1 = runner1.processMessage({ payload: outbox.payload, deliveryCount: 1, actions: a1 });
    // Let runner1 acquire the lease
    await new Promise((r) => setTimeout(r, 20));
    const outcome2 = await runner2.processMessage({
      payload: outbox.payload,
      deliveryCount: 2,
      actions: a2,
    });

    expect(outcome2).toBe('ABANDONED');
    expect(a2.abandon).toHaveBeenCalledTimes(1);

    releaseFirst();
    const outcome1 = await p1;
    expect(outcome1).toBe('COMPLETED');
  });

  it('recovers from crashed worker via expired lease takeover (leaseEpoch 1 -> 2)', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox({
      status: 'PROCESSING',
      activeLeaseEpoch: 1,
      executionId: 'exe_crashed',
      workerId: 'w_crashed',
    });
    await repos.jobs.createJobWithOutbox(job, outbox);

    // Seed an expired lease at epoch 1
    const expiredLease: ExecutionLeaseEntity = {
      id: `exec_${job.id}`,
      partitionKey: job.id,
      docType: 'EXECUTION_LEASE',
      jobId: job.id,
      leaseEpoch: 1,
      dispatchSeq: 1,
      executionId: 'exe_crashed',
      workerId: 'w_crashed',
      leaseStatus: 'LOCKED',
      leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      updatedAt: new Date(Date.now() - 100_000).toISOString(),
      ttl: 604_800,
    };
    await repos.idempotency.createExecutionLease(expiredLease);

    const runner2 = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: createDefaultProcessorRegistry(),
      telemetry,
      logger,
      workerId: 'w_recovery',
    });

    const actions = makeActions();
    const outcome = await runner2.processMessage({
      payload: outbox.payload,
      deliveryCount: 2,
      actions,
    });
    expect(outcome).toBe('COMPLETED');

    const recovered = await repos.jobs.getById(job.id, job.userId);
    expect(recovered?.status).toBe('COMPLETED');
    expect(recovered?.activeLeaseEpoch).toBe(2);
    expect(recovered?.workerId).toBe('w_recovery');
  });

  it('handles cooperative cancellation mid-execution', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox({
      jobType: 'CSV_PROCESSING',
      payload: { operation: 'normalize', inlineCsv: 'a,b\n1,2\n3,4\n' },
    });
    await repos.jobs.createJobWithOutbox(job, outbox);

    // Set cancellationRequested right before processor checks it
    const saved = (await repos.jobs.getById(job.id, job.userId))!;
    await repos.jobs.replaceWithEtag({ ...saved, cancellationRequested: true }, saved._etag!);

    const runner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: createDefaultProcessorRegistry(),
      telemetry,
      logger,
      workerId: 'w_cancel',
    });

    const actions = makeActions();
    const outcome = await runner.processMessage({
      payload: outbox.payload,
      deliveryCount: 1,
      actions,
    });
    expect(outcome).toBe('CANCELLED');
    expect(actions.complete).toHaveBeenCalledTimes(1);
    const finalJob = await repos.jobs.getById(job.id, job.userId);
    expect(finalJob?.status).toBe('CANCELLED');
  });

  it('schedules exponential backoff retry on TransientError and dead-letters on retry exhaustion', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox({ maxRetries: 1 });
    await repos.jobs.createJobWithOutbox(job, outbox);

    const failingProcessor: IJobProcessor = {
      jobType: 'FILE_TRANSFORMATION',
      validateInput: () => {},
      process: async () => {
        throw new TransientError('Downstream 503');
      },
    };
    const registry = new ProcessorRegistry().register(failingProcessor);

    const runner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      workerId: 'w_retry',
      retryBaseDelayMs: 50,
      retryMaxDelayMs: 200,
    });

    // Attempt 1 (retryCount 0 < maxRetries 1) -> RETRY_SCHEDULED
    const a1 = makeActions();
    const out1 = await runner.processMessage({ payload: outbox.payload, deliveryCount: 1, actions: a1 });
    expect(out1).toBe('RETRY_SCHEDULED');
    expect(a1.complete).toHaveBeenCalledTimes(1);

    const retryingJob = (await repos.jobs.getById(job.id, job.userId))!;
    expect(retryingJob.status).toBe('RETRYING');
    expect(retryingJob.retryCount).toBe(1);
    expect(retryingJob.dispatchSeq).toBe(2);

    // Attempt 2 (retryCount 1 >= maxRetries 1) -> DEAD_LETTERED
    const a2 = makeActions();
    const out2 = await runner.processMessage({
      payload: { ...outbox.payload, dispatchSeq: 2 },
      deliveryCount: 1,
      actions: a2,
    });
    expect(out2).toBe('DEAD_LETTERED');
    expect(a2.deadLetter).toHaveBeenCalledWith('RetriesExhausted', 'Downstream 503');

    const dlqJob = await repos.jobs.getById(job.id, job.userId);
    expect(dlqJob?.status).toBe('DEAD_LETTERED');
  });

  it('marks PermanentError as FAILED without retries', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox({
      jobType: 'PDF_PROCESSING',
      payload: { operation: 'metadata' },
      inputFile: {
        blobContainer: 'uploads',
        blobPath: 'ten_1/job_w1/bad.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 3,
      },
    });
    await storage.upload({
      container: 'uploads',
      blobPath: 'ten_1/job_w1/bad.pdf',
      contentType: 'application/pdf',
      data: Buffer.from('bad'),
    });
    await repos.jobs.createJobWithOutbox(job, outbox);

    const runner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: createDefaultProcessorRegistry(),
      telemetry,
      logger,
      workerId: 'w_perm',
    });

    const actions = makeActions();
    const outcome = await runner.processMessage({ payload: outbox.payload, deliveryCount: 1, actions });
    expect(outcome).toBe('FAILED');
    expect(actions.complete).toHaveBeenCalledTimes(1);

    const failed = await repos.jobs.getById(job.id, job.userId);
    expect(failed?.status).toBe('FAILED');
    expect(failed?.retryCount).toBe(0);
  });
});
