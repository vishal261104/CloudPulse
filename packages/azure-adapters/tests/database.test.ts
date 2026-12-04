import { describe, expect, it } from 'vitest';
import {
  ConflictError,
  NotFoundError,
  TransientError,
  ValidationError,
  type ExecutionLeaseEntity,
  type JobEntity,
  type OutboxEntity,
  type UserEntity,
} from '@cloudpulse/domain';
import {
  assertValidCosmosId,
  COSMOS_CONTAINER_DEFINITIONS,
  COSMOS_CONTAINERS,
  createRepositories,
  hashEmailToUserDocId,
  hashSubmissionKeyToId,
  mapCosmosError,
} from '../src/index.js';

describe('Cosmos DB Schema & ID Validation', () => {
  it('defines all 5 domain containers and 1 leases infra container with exact partition keys', () => {
    const byId = new Map(COSMOS_CONTAINER_DEFINITIONS.map((c) => [c.id, c]));
    const getPaths = (id: string) => {
      const pk = byId.get(id)?.partitionKey;
      return typeof pk === 'object' && pk !== null ? pk.paths : undefined;
    };
    expect(byId.size).toBe(6);
    expect(getPaths(COSMOS_CONTAINERS.USERS)).toEqual(['/id']);
    expect(getPaths(COSMOS_CONTAINERS.JOBS)).toEqual(['/userId']);
    expect(getPaths(COSMOS_CONTAINERS.JOB_EXECUTION_EVENTS)).toEqual(['/jobId']);
    expect(getPaths(COSMOS_CONTAINERS.WORKERS)).toEqual(['/id']);
    expect(getPaths(COSMOS_CONTAINERS.IDEMPOTENCY_RECORDS)).toEqual(['/partitionKey']);
    expect(getPaths(COSMOS_CONTAINERS.LEASES)).toEqual(['/id']);
  });

  it('rejects illegal Cosmos DB id characters (#, /, \\, ?)', () => {
    expect(() => assertValidCosmosId('sub#123')).toThrow(ValidationError);
    expect(() => assertValidCosmosId('user/123')).toThrow(ValidationError);
    expect(() => assertValidCosmosId('job?123')).toThrow(ValidationError);
    expect(() => assertValidCosmosId('job\\123')).toThrow(ValidationError);
    expect(() => assertValidCosmosId('job_01JABC')).not.toThrow();
  });

  it('normalizes and hashes email deterministically', () => {
    expect(hashEmailToUserDocId('  Alice@Example.COM ')).toBe(
      hashEmailToUserDocId('alice@example.com'),
    );
    expect(hashEmailToUserDocId('alice@example.com')).toMatch(/^usr_[a-f0-9]{64}$/);
    expect(hashSubmissionKeyToId('req-1')).toMatch(/^sub_[a-f0-9]{64}$/);
  });

  it('maps Cosmos SDK status codes to domain errors', () => {
    expect(() => mapCosmosError({ statusCode: 404 }, 'read')).toThrow(NotFoundError);
    expect(() => mapCosmosError({ statusCode: 409 }, 'create')).toThrow(ConflictError);
    expect(() => mapCosmosError({ statusCode: 412 }, 'replace')).toThrow(ConflictError);
    expect(() => mapCosmosError({ statusCode: 429 }, 'query')).toThrow(TransientError);
    expect(() => mapCosmosError({ code: 'ECONNRESET' }, 'net')).toThrow(TransientError);
  });
});

describe('LocalStore Repositories (Phase 3 Parity)', () => {
  function makeJob(overrides: Partial<JobEntity> = {}): JobEntity {
    const now = new Date().toISOString();
    return {
      id: 'job_1',
      userId: 'ten_1',
      docType: 'JOB',
      jobType: 'PDF_PROCESSING',
      jobName: 'Test PDF',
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
  }

  function makeOutbox(job: JobEntity, dispatchSeq = 1): OutboxEntity {
    return {
      id: `outbox_${job.id}_${dispatchSeq}`,
      userId: job.userId,
      docType: 'OUTBOX',
      jobId: job.id,
      eventType: 'JOB_DISPATCH',
      status: 'PENDING',
      dispatchSeq,
      payload: {
        jobId: job.id,
        userId: job.userId,
        jobType: job.jobType,
        priority: job.priority,
        scheduledAt: job.scheduledAt,
        dispatchSeq,
        correlationId: job.correlationId,
      },
      attempts: 0,
      lastError: null,
      dispatchedAt: null,
      createdAt: job.createdAt,
      ttl: -1,
    };
  }

  it('enforces atomic email uniqueness and ETag concurrency on users', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const email = 'Alice@Example.com';
    const user: UserEntity = {
      id: hashEmailToUserDocId(email),
      userId: 'ten_alice',
      email: 'alice@example.com',
      name: 'Alice',
      passwordHash: 'hash',
      role: 'USER',
      isActive: true,
      refreshTokens: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const created = await repos.users.create(user);
    expect(created._etag).toBeDefined();
    await expect(repos.users.create(user)).rejects.toThrow(ConflictError);

    const found = await repos.users.getByEmail('alice@example.com');
    expect(found?.userId).toBe('ten_alice');

    const byUserId = await repos.users.getByUserId('ten_alice');
    expect(byUserId?.email).toBe('alice@example.com');

    const updated = await repos.users.replaceWithEtag(
      { ...created, name: 'Alice Updated' },
      created._etag!,
    );
    expect(updated.name).toBe('Alice Updated');
    await expect(
      repos.users.replaceWithEtag({ ...updated, name: 'Stale' }, created._etag!),
    ).rejects.toThrow(ConflictError);
  });

  it('creates JOB + OUTBOX atomically and enforces ETag on updates and retries', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const job = makeJob();
    const outbox = makeOutbox(job);

    const savedJob = await repos.jobs.createJobWithOutbox(job, outbox);
    expect(savedJob._etag).toBeDefined();

    const pending = await repos.jobs.listPendingOutbox();
    expect(pending).toHaveLength(1);

    const updatedJob = await repos.jobs.replaceWithEtag(
      { ...savedJob, status: 'FAILED', activeLeaseEpoch: 1 },
      savedJob._etag!,
    );
    expect(updatedJob.status).toBe('FAILED');

    // Stale ETag must fail
    await expect(
      repos.jobs.replaceWithEtag({ ...updatedJob, status: 'COMPLETED' }, savedJob._etag!),
    ).rejects.toThrow(ConflictError);

    // Atomic retryJobWithOutbox
    const retried = await repos.jobs.retryJobWithOutbox(
      { ...updatedJob, status: 'QUEUED', dispatchSeq: 2 },
      makeOutbox(updatedJob, 2),
      updatedJob._etag!,
    );
    expect(retried.dispatchSeq).toBe(2);
    expect(await repos.jobs.listPendingOutbox()).toHaveLength(2);
  });

  it('paginates and filters jobs without returning OUTBOX docs', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    for (let i = 1; i <= 3; i++) {
      const job = makeJob({
        id: `job_${i}`,
        createdAt: `2026-12-03T10:0${i}:00.000Z`,
        status: i === 3 ? 'FAILED' : 'QUEUED',
      });
      await repos.jobs.createJobWithOutbox(job, makeOutbox(job));
    }

    const page1 = await repos.jobs.list({ userId: 'ten_1', limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.items.every((j) => j.docType === 'JOB')).toBe(true);
    expect(page1.continuationToken).toBe('2');

    const page2 = await repos.jobs.list({
      userId: 'ten_1',
      limit: 2,
      continuationToken: page1.continuationToken ?? undefined,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.continuationToken).toBeNull();

    const failedOnly = await repos.jobs.list({ userId: 'ten_1', status: 'FAILED' });
    expect(failedOnly.items.map((j) => j.id)).toEqual(['job_3']);
  });

  it('fences execution leases with ETag and stores chronological events', async () => {
    const repos = await createRepositories({ dbProvider: 'local' });
    const lease: ExecutionLeaseEntity = {
      id: 'exec_job_1',
      partitionKey: 'job_1',
      docType: 'EXECUTION_LEASE',
      jobId: 'job_1',
      leaseEpoch: 1,
      dispatchSeq: 1,
      executionId: 'exe_1',
      workerId: 'w_1',
      leaseStatus: 'LOCKED',
      leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
      updatedAt: new Date().toISOString(),
      ttl: 604800,
    };

    const created = await repos.idempotency.createExecutionLease(lease);
    await expect(repos.idempotency.createExecutionLease(lease)).rejects.toThrow(ConflictError);

    const stolen = await repos.idempotency.replaceExecutionLease(
      { ...created, leaseEpoch: 2, executionId: 'exe_2', workerId: 'w_2' },
      created._etag!,
    );
    expect(stolen.leaseEpoch).toBe(2);

    await repos.jobEvents.append({
      id: 'evt_2',
      jobId: 'job_1',
      userId: 'ten_1',
      sequence: 2,
      eventType: 'STATE_TRANSITION',
      fromStatus: 'QUEUED',
      toStatus: 'PROCESSING',
      workerId: 'w_1',
      executionId: 'exe_1',
      attempt: 1,
      message: 'Started',
      correlationId: 'corr_1',
      timestamp: new Date().toISOString(),
      ttl: 7776000,
    });
    await repos.jobEvents.append({
      id: 'evt_1',
      jobId: 'job_1',
      userId: 'ten_1',
      sequence: 1,
      eventType: 'JOB_CREATED',
      fromStatus: null,
      toStatus: 'QUEUED',
      workerId: null,
      executionId: null,
      attempt: 0,
      message: 'Created',
      correlationId: 'corr_1',
      timestamp: new Date().toISOString(),
      ttl: 7776000,
    });

    const events = await repos.jobEvents.listByJobId('job_1');
    expect(events.map((e) => e.sequence)).toEqual([1, 2]);
  });
});
