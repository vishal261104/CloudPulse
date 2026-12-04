import { describe, expect, it, vi } from 'vitest';
import {
  LocalBlobStorageService,
  LocalQueueBus,
  createRepositories,
} from '@cloudpulse/azure-adapters';
import {
  TransientError,
  type JobEntity,
  type OutboxEntity,
} from '@cloudpulse/domain';
import {
  ProcessorRegistry,
  type IJobProcessor,
} from '@cloudpulse/processors';
import { createLogger, StructuredTelemetryService } from '@cloudpulse/telemetry';
import { createGracefulShutdownHandler } from '../src/runtime/gracefulShutdown.js';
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
    id: 'job_res_1',
    userId: 'ten_1',
    docType: 'JOB',
    jobType: 'FILE_TRANSFORMATION',
    jobName: 'Resilience Test',
    status: 'QUEUED',
    priority: 'HIGH',
    payload: { targetFormat: 'txt', inlineContent: 'hello' },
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
    idempotencyKey: 'idem-res-1',
    correlationId: 'corr-res-1',
    error: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };

  const outbox: OutboxEntity = {
    id: `outbox_${job.id}_1`,
    userId: job.userId,
    docType: 'OUTBOX',
    jobId: job.id,
    eventType: 'JOB_DISPATCH',
    status: 'DISPATCHED',
    dispatchSeq: 1,
    payload: {
      jobId: job.id,
      userId: job.userId,
      jobType: job.jobType,
      priority: job.priority,
      scheduledAt: null,
      dispatchSeq: 1,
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

describe('Phase 8: Fault Injection, Zombie Fencing & Crash Recovery', () => {
  const logger = createLogger({ serviceName: 'resilience-test', level: 'silent' });
  const telemetry = new StructuredTelemetryService(logger);

  it('fences out a stalled zombie worker after lease expiry without corrupting COMPLETED state', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    let releaseZombie!: () => void;
    const zombieGate = new Promise<void>((r) => {
      releaseZombie = r;
    });

    const slowZombieProcessor: IJobProcessor = {
      jobType: 'FILE_TRANSFORMATION',
      validateInput: () => {},
      process: async (ctx) => {
        if (ctx.job.workerId === 'w_zombie') {
          await zombieGate;
          return {
            outputBuffer: Buffer.from('ZOMBIE_OUTPUT'),
            outputExtension: 'txt',
            outputMimeType: 'text/plain',
            summary: { from: 'zombie' },
          };
        }
        return {
          outputBuffer: Buffer.from('HEALTHY_OUTPUT'),
          outputExtension: 'txt',
          outputMimeType: 'text/plain',
          summary: { from: 'healthy' },
        };
      },
    };
    const registry = new ProcessorRegistry().register(slowZombieProcessor);

    const zombieRunner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      workerId: 'w_zombie',
      leaseDurationMs: 40,
    });
    const healthyRunner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      workerId: 'w_healthy',
      leaseDurationMs: 5_000,
    });

    const zombieActions = makeActions();
    const healthyActions = makeActions();

    const zombiePromise = zombieRunner.processMessage({
      payload: outbox.payload,
      deliveryCount: 1,
      actions: zombieActions,
    });

    // Wait past zombie's 40ms lease so healthy worker steals leaseEpoch=2
    await new Promise((r) => setTimeout(r, 80));
    const healthyOutcome = await healthyRunner.processMessage({
      payload: outbox.payload,
      deliveryCount: 2,
      actions: healthyActions,
    });
    expect(healthyOutcome).toBe('COMPLETED');

    // Wake up zombie -> must be fenced out and abandon without overwriting COMPLETED
    releaseZombie();
    const zombieOutcome = await zombiePromise;
    expect(zombieOutcome).toBe('ABANDONED');
    expect(zombieActions.abandon).toHaveBeenCalled();

    const finalJob = await repos.jobs.getById(job.id, job.userId);
    expect(finalJob?.status).toBe('COMPLETED');
    expect(finalJob?.workerId).toBe('w_healthy');
    expect(finalJob?.activeLeaseEpoch).toBe(2);
  });

  it('never executes processor twice across duplicate message deliveries', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    const execSpy = vi.fn(async () => ({
      outputBuffer: Buffer.from('ok'),
      outputExtension: 'txt',
      outputMimeType: 'text/plain',
      summary: {},
    }));
    const registry = new ProcessorRegistry().register({
      jobType: 'FILE_TRANSFORMATION',
      validateInput: () => {},
      process: execSpy,
    });

    const runner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      workerId: 'w_dedup',
    });

    expect(
      await runner.processMessage({ payload: outbox.payload, deliveryCount: 1, actions: makeActions() }),
    ).toBe('COMPLETED');
    expect(
      await runner.processMessage({ payload: outbox.payload, deliveryCount: 2, actions: makeActions() }),
    ).toBe('SKIPPED');
    expect(
      await runner.processMessage({ payload: outbox.payload, deliveryCount: 3, actions: makeActions() }),
    ).toBe('SKIPPED');
    expect(execSpy).toHaveBeenCalledTimes(1);
  });

  it('recovers cleanly from crashes before processing, after output upload, and after COMPLETED commit', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();

    // Stage A: Crash BEFORE jobs.replaceWithEtag('PROCESSING')
    const { job: jobA, outbox: outA } = makeJobAndOutbox({ id: 'job_crash_a' });
    await repos.jobs.createJobWithOutbox(jobA, outA);
    const spyReplace = vi
      .spyOn(repos.jobs, 'replaceWithEtag')
      .mockRejectedValueOnce(new Error('Crash before PROCESSING'));

    const r1 = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: new ProcessorRegistry().register({
        jobType: 'FILE_TRANSFORMATION',
        validateInput: () => {},
        process: async () => ({
          outputBuffer: Buffer.from('A'),
          outputExtension: 'txt',
          outputMimeType: 'text/plain',
          summary: {},
        }),
      }),
      telemetry,
      logger,
      workerId: 'w_a1',
      leaseDurationMs: 25,
    });

    await expect(
      r1.processMessage({ payload: outA.payload, deliveryCount: 1, actions: makeActions() }),
    ).rejects.toThrow(/Crash before PROCESSING/);
    spyReplace.mockRestore();
    expect((await repos.jobs.getById(jobA.id, jobA.userId))?.status).toBe('QUEUED');

    await new Promise((r) => setTimeout(r, 40));
    expect(
      await r1.processMessage({ payload: outA.payload, deliveryCount: 2, actions: makeActions() }),
    ).toBe('COMPLETED');

    // Stage B: Crash AFTER output upload, BEFORE jobs=COMPLETED (deterministic overwrite recovery)
    const { job: jobB, outbox: outB } = makeJobAndOutbox({
      id: 'job_crash_b',
      status: 'PROCESSING',
      activeLeaseEpoch: 1,
      executionId: 'exe_b_old',
      workerId: 'w_b_old',
    });
    await repos.jobs.createJobWithOutbox(jobB, outB);
    await storage.upload({
      container: 'outputs',
      blobPath: 'ten_1/job_crash_b/result.txt',
      contentType: 'text/plain',
      data: Buffer.from('PREVIOUS_CRASHED_UPLOAD'),
    });
    await repos.idempotency.createExecutionLease({
      id: `exec_${jobB.id}`,
      partitionKey: jobB.id,
      docType: 'EXECUTION_LEASE',
      jobId: jobB.id,
      leaseEpoch: 1,
      dispatchSeq: 1,
      executionId: 'exe_b_old',
      workerId: 'w_b_old',
      leaseStatus: 'LOCKED',
      leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      updatedAt: new Date().toISOString(),
      ttl: 604_800,
    });

    expect(
      await r1.processMessage({ payload: outB.payload, deliveryCount: 2, actions: makeActions() }),
    ).toBe('COMPLETED');
    const overwrittenBuf = await storage.downloadBuffer('outputs', 'ten_1/job_crash_b/result.txt');
    expect(overwrittenBuf.toString('utf8')).toBe('A');

    // Stage C: Crash AFTER jobs=COMPLETED, BEFORE lease COMPLETED / actions.complete()
    const { job: jobC, outbox: outC } = makeJobAndOutbox({ id: 'job_crash_c' });
    await repos.jobs.createJobWithOutbox(jobC, outC);
    const savedC = (await repos.jobs.getById(jobC.id, jobC.userId))!;
    await repos.jobs.replaceWithEtag(
      { ...savedC, status: 'COMPLETED', activeLeaseEpoch: 1, executionId: 'exe_c' },
      savedC._etag!,
    );
    await repos.idempotency.createExecutionLease({
      id: `exec_${jobC.id}`,
      partitionKey: jobC.id,
      docType: 'EXECUTION_LEASE',
      jobId: jobC.id,
      leaseEpoch: 1,
      dispatchSeq: 1,
      executionId: 'exe_c',
      workerId: 'w_crashed',
      leaseStatus: 'LOCKED',
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
      ttl: 604_800,
    });

    const aC = makeActions();
    expect(
      await r1.processMessage({ payload: outC.payload, deliveryCount: 2, actions: aC }),
    ).toBe('SKIPPED');
    expect(aC.complete).toHaveBeenCalledTimes(1);
    const reconciledLease = await repos.idempotency.getExecutionLease(jobC.id);
    expect(reconciledLease?.leaseStatus).toBe('COMPLETED');
  });

  it('abandons without stranding job in RETRYING if retry scheduling fails', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    vi.spyOn(bus, 'publishDispatch').mockRejectedValueOnce(new TransientError('Service Bus down'));
    const registry = new ProcessorRegistry().register({
      jobType: 'FILE_TRANSFORMATION',
      validateInput: () => {},
      process: async () => {
        throw new TransientError('Temporary failure');
      },
    });

    const runner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: registry,
      telemetry,
      logger,
      workerId: 'w_pub_fail',
    });

    const actions = makeActions();
    const outcome = await runner.processMessage({ payload: outbox.payload, deliveryCount: 1, actions });
    expect(outcome).toBe('ABANDONED');
    expect(actions.abandon).toHaveBeenCalledTimes(1);
    expect((await repos.jobs.getById(job.id, job.userId))?.status).toBe('PROCESSING');
  });

  it('drains active work during graceful shutdown and rejects new messages while draining', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const storage = new LocalBlobStorageService();
    const bus = new LocalQueueBus();
    const { job, outbox } = makeJobAndOutbox();
    await repos.jobs.createJobWithOutbox(job, outbox);

    const heartbeat = new HeartbeatService(repos.workers, {
      workerId: 'w_drain',
      profile: 'high',
      concurrencyLimit: 4,
      supportedJobTypes: ['FILE_TRANSFORMATION'],
    });
    const exitSpy = vi.fn();
    const shutdown = createGracefulShutdownHandler({
      heartbeat,
      telemetry,
      logger,
      drainTimeoutMs: 500,
      exitFn: exitSpy,
    });

    await shutdown('SIGTERM');
    expect(heartbeat.isDraining()).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect((await repos.workers.getById('w_drain'))?.status).toBe('OFFLINE');

    const runner = new WorkerRunner({
      jobs: repos.jobs,
      jobEvents: repos.jobEvents,
      idempotency: repos.idempotency,
      storage,
      queuePublisher: bus,
      processorRegistry: new ProcessorRegistry(),
      telemetry,
      logger,
      heartbeat,
      workerId: 'w_drain',
    });

    const actions = makeActions();
    const outcome = await runner.processMessage({ payload: outbox.payload, deliveryCount: 1, actions });
    expect(outcome).toBe('ABANDONED');
    expect(actions.abandon).toHaveBeenCalledTimes(1);
  });
});
