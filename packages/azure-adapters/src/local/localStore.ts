import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ConflictError,
  type ExecutionLeaseEntity,
  type IIdempotencyRepository,
  type IJobEventRepository,
  type IJobRepository,
  type IUserRepository,
  type IWorkerRepository,
  type JobEntity,
  type JobExecutionEventEntity,
  type JobListFilter,
  type OutboxEntity,
  type PaginatedResult,
  type SubmissionIdempotencyEntity,
  type UserEntity,
  type WorkerEntity,
} from '@cloudpulse/domain';
import {
  assertValidCosmosId,
  executionLeaseDocId,
  hashEmailToUserDocId,
} from '../cosmos/cosmosSchema.js';

interface StoredRecord<T> {
  doc: T;
  expiresAtMs: number | null;
}

interface SerializedLocalStore {
  users: Array<[string, StoredRecord<UserEntity>]>;
  jobs: Array<[string, StoredRecord<JobEntity | OutboxEntity>]>;
  events: Array<[string, StoredRecord<JobExecutionEventEntity>]>;
  workers: Array<[string, StoredRecord<WorkerEntity>]>;
  idempotency: Array<[string, StoredRecord<SubmissionIdempotencyEntity | ExecutionLeaseEntity>]>;
}

/**
 * Local development adapter implementing Cosmos DB repository contracts
 * with real ETag optimistic concurrency, atomic single-partition batches,
 * and TTL expiration enforcement. Explicitly NOT Azure Cosmos DB.
 */
export class LocalStoreDatabase {
  private readonly users = new Map<string, StoredRecord<UserEntity>>();
  private readonly jobs = new Map<string, StoredRecord<JobEntity | OutboxEntity>>();
  private readonly events = new Map<string, StoredRecord<JobExecutionEventEntity>>();
  private readonly workers = new Map<string, StoredRecord<WorkerEntity>>();
  private readonly idempotency = new Map<
    string,
    StoredRecord<SubmissionIdempotencyEntity | ExecutionLeaseEntity>
  >();

  constructor(private readonly persistFilePath?: string) {
    this.syncFromDisk();
  }

  private syncFromDisk(): void {
    if (!this.persistFilePath || !existsSync(this.persistFilePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.persistFilePath, 'utf8')) as SerializedLocalStore;
      this.users.clear();
      this.jobs.clear();
      this.events.clear();
      this.workers.clear();
      this.idempotency.clear();
      raw.users?.forEach(([k, v]) => this.users.set(k, v));
      raw.jobs?.forEach(([k, v]) => this.jobs.set(k, v));
      raw.events?.forEach(([k, v]) => this.events.set(k, v));
      raw.workers?.forEach(([k, v]) => this.workers.set(k, v));
      raw.idempotency?.forEach(([k, v]) => this.idempotency.set(k, v));
    } catch {
      // Ignore transient concurrent write/read race in local file dev mode
    }
  }

  private flush(): void {
    if (!this.persistFilePath) return;
    mkdirSync(dirname(this.persistFilePath), { recursive: true });
    const data: SerializedLocalStore = {
      users: Array.from(this.users.entries()),
      jobs: Array.from(this.jobs.entries()),
      events: Array.from(this.events.entries()),
      workers: Array.from(this.workers.entries()),
      idempotency: Array.from(this.idempotency.entries()),
    };
    writeFileSync(this.persistFilePath, JSON.stringify(data), 'utf8');
  }

  private isExpired(rec: StoredRecord<unknown>): boolean {
    return rec.expiresAtMs !== null && Date.now() >= rec.expiresAtMs;
  }

  private computeExpiry(ttlSeconds?: number): number | null {
    if (ttlSeconds === undefined || ttlSeconds <= 0) return null;
    return Date.now() + ttlSeconds * 1000;
  }

  private cloneWithNewEtag<T extends { _etag?: string }>(doc: T): T {
    return { ...structuredClone(doc), _etag: `etag_${randomUUID()}` };
  }

  // --- Users ---
  getUser(id: string): UserEntity | null {
    this.syncFromDisk();
    const rec = this.users.get(id);
    if (!rec || this.isExpired(rec)) {
      this.users.delete(id);
      return null;
    }
    return structuredClone(rec.doc);
  }

  getUserByUserId(userId: string): UserEntity | null {
    for (const [key, rec] of this.users.entries()) {
      if (this.isExpired(rec)) {
        this.users.delete(key);
        continue;
      }
      if (rec.doc.userId === userId) {
        return structuredClone(rec.doc);
      }
    }
    return null;
  }

  createUser(user: UserEntity): UserEntity {
    assertValidCosmosId(user.id);
    if (this.getUser(user.id)) {
      throw new ConflictError('Email is already registered', { reason: 'EMAIL_EXISTS' });
    }
    const stored = this.cloneWithNewEtag(user);
    this.users.set(user.id, { doc: stored, expiresAtMs: null });
    this.flush();
    return structuredClone(stored);
  }

  replaceUser(user: UserEntity, etag: string): UserEntity {
    assertValidCosmosId(user.id);
    const existing = this.getUser(user.id);
    if (!existing || existing._etag !== etag) {
      throw new ConflictError('User optimistic concurrency ETag mismatch', {
        reason: 'ETAG_CONFLICT',
      });
    }
    const stored = this.cloneWithNewEtag(user);
    this.users.set(user.id, { doc: stored, expiresAtMs: null });
    this.flush();
    return structuredClone(stored);
  }

  listUsers(limit = 50, continuationToken?: string): PaginatedResult<UserEntity> {
    const all = Array.from(this.users.values())
      .filter((r) => !this.isExpired(r))
      .map((r) => structuredClone(r.doc))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const offset = continuationToken ? Number.parseInt(continuationToken, 10) || 0 : 0;
    const items = all.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    return {
      items,
      continuationToken: nextOffset < all.length ? String(nextOffset) : null,
    };
  }

  // --- Jobs & Outbox ---
  private jobCompositeKey(userId: string, id: string): string {
    return `${userId}::${id}`;
  }

  createJobWithOutbox(job: JobEntity, outbox: OutboxEntity): JobEntity {
    assertValidCosmosId(job.id);
    assertValidCosmosId(outbox.id);
    if (job.userId !== outbox.userId) {
      throw new ConflictError('Transactional batch requires identical partitionKey (/userId)', {
        reason: 'BATCH_PK_MISMATCH',
      });
    }
    const jobKey = this.jobCompositeKey(job.userId, job.id);
    const outboxKey = this.jobCompositeKey(outbox.userId, outbox.id);
    if (this.jobs.has(jobKey) || this.jobs.has(outboxKey)) {
      throw new ConflictError('Job or outbox record already exists', {
        reason: 'COSMOS_BATCH_CONFLICT',
      });
    }
    const storedJob = this.cloneWithNewEtag(job);
    const storedOutbox = this.cloneWithNewEtag(outbox);
    this.jobs.set(jobKey, { doc: storedJob, expiresAtMs: null });
    this.jobs.set(outboxKey, { doc: storedOutbox, expiresAtMs: this.computeExpiry(outbox.ttl) });
    this.flush();
    return structuredClone(storedJob);
  }

  retryJobWithOutbox(job: JobEntity, outbox: OutboxEntity, expectedEtag?: string): JobEntity {
    assertValidCosmosId(job.id);
    assertValidCosmosId(outbox.id);
    const jobKey = this.jobCompositeKey(job.userId, job.id);
    const outboxKey = this.jobCompositeKey(outbox.userId, outbox.id);
    const existing = this.jobs.get(jobKey);
    if (!existing || (expectedEtag && existing.doc._etag !== expectedEtag)) {
      throw new ConflictError('Job modified concurrently during retry/outbox batch', {
        reason: 'ETAG_CONFLICT',
      });
    }
    if (this.jobs.has(outboxKey)) {
      throw new ConflictError('Outbox record already exists', {
        reason: 'COSMOS_BATCH_CONFLICT',
      });
    }
    const storedJob = this.cloneWithNewEtag(job);
    const storedOutbox = this.cloneWithNewEtag(outbox);
    this.jobs.set(jobKey, { doc: storedJob, expiresAtMs: null });
    this.jobs.set(outboxKey, { doc: storedOutbox, expiresAtMs: this.computeExpiry(outbox.ttl) });
    this.flush();
    return structuredClone(storedJob);
  }

  getJob(jobId: string, userId: string): JobEntity | null {
    this.syncFromDisk();
    const rec = this.jobs.get(this.jobCompositeKey(userId, jobId));
    if (!rec || this.isExpired(rec) || rec.doc.docType !== 'JOB') return null;
    return structuredClone(rec.doc);
  }

  getJobAdmin(jobId: string): JobEntity | null {
    this.syncFromDisk();
    for (const [key, rec] of this.jobs.entries()) {
      if (this.isExpired(rec)) {
        this.jobs.delete(key);
        continue;
      }
      if (rec.doc.docType === 'JOB' && rec.doc.id === jobId) {
        return structuredClone(rec.doc);
      }
    }
    return null;
  }

  replaceJob(job: JobEntity, etag: string): JobEntity {
    const key = this.jobCompositeKey(job.userId, job.id);
    const rec = this.jobs.get(key);
    if (!rec || rec.doc.docType !== 'JOB' || rec.doc._etag !== etag) {
      throw new ConflictError('Job optimistic concurrency ETag mismatch', {
        reason: 'ETAG_CONFLICT',
      });
    }
    const stored = this.cloneWithNewEtag(job);
    this.jobs.set(key, { doc: stored, expiresAtMs: null });
    this.flush();
    return structuredClone(stored);
  }

  listJobs(filter: JobListFilter): PaginatedResult<JobEntity> {
    this.syncFromDisk();
    const all = Array.from(this.jobs.values())
      .filter((r) => !this.isExpired(r) && r.doc.docType === 'JOB')
      .map((r) => r.doc as JobEntity)
      .filter((j) => {
        if (filter.userId && j.userId !== filter.userId) return false;
        if (filter.status && j.status !== filter.status) return false;
        if (filter.jobType && j.jobType !== filter.jobType) return false;
        if (filter.priority && j.priority !== filter.priority) return false;
        if (filter.search && !j.jobName.toLowerCase().includes(filter.search.toLowerCase())) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const dir = filter.sortOrder === 'asc' ? 1 : -1;
        if (filter.sortBy === 'updatedAt') return a.updatedAt.localeCompare(b.updatedAt) * dir;
        if (filter.sortBy === 'priority') return a.priority.localeCompare(b.priority) * dir;
        return a.createdAt.localeCompare(b.createdAt) * dir;
      })
      .map((j) => structuredClone(j));

    const limit = filter.limit ?? 25;
    const offset = filter.continuationToken ? Number.parseInt(filter.continuationToken, 10) || 0 : 0;
    const items = all.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    return {
      items,
      continuationToken: nextOffset < all.length ? String(nextOffset) : null,
    };
  }

  getOutbox(outboxId: string, userId: string): OutboxEntity | null {
    this.syncFromDisk();
    const rec = this.jobs.get(this.jobCompositeKey(userId, outboxId));
    if (!rec || this.isExpired(rec) || rec.doc.docType !== 'OUTBOX') return null;
    return structuredClone(rec.doc);
  }

  updateOutbox(outbox: OutboxEntity, expectedEtag?: string): OutboxEntity {
    const key = this.jobCompositeKey(outbox.userId, outbox.id);
    const rec = this.jobs.get(key);
    if (!rec || rec.doc.docType !== 'OUTBOX' || (expectedEtag && rec.doc._etag !== expectedEtag)) {
      throw new ConflictError('Outbox optimistic concurrency ETag mismatch', {
        reason: 'ETAG_CONFLICT',
      });
    }
    const stored = this.cloneWithNewEtag(outbox);
    this.jobs.set(key, { doc: stored, expiresAtMs: this.computeExpiry(outbox.ttl) });
    this.flush();
    return structuredClone(stored);
  }

  listPendingOutbox(limit = 50): OutboxEntity[] {
    this.syncFromDisk();
    return Array.from(this.jobs.values())
      .filter((r) => !this.isExpired(r) && r.doc.docType === 'OUTBOX' && r.doc.status === 'PENDING')
      .map((r) => structuredClone(r.doc as OutboxEntity))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
  }

  // --- Execution Events ---
  appendEvent(event: JobExecutionEventEntity): JobExecutionEventEntity {
    assertValidCosmosId(event.id);
    const stored = structuredClone(event);
    this.events.set(event.id, { doc: stored, expiresAtMs: this.computeExpiry(event.ttl) });
    this.flush();
    return structuredClone(stored);
  }

  listEventsByJobId(jobId: string): JobExecutionEventEntity[] {
    this.syncFromDisk();
    return Array.from(this.events.values())
      .filter((r) => !this.isExpired(r) && r.doc.jobId === jobId)
      .map((r) => structuredClone(r.doc))
      .sort((a, b) => a.sequence - b.sequence);
  }

  // --- Workers ---
  upsertWorker(worker: WorkerEntity): WorkerEntity {
    assertValidCosmosId(worker.id);
    const stored = structuredClone(worker);
    this.workers.set(worker.id, { doc: stored, expiresAtMs: this.computeExpiry(worker.ttl) });
    this.flush();
    return structuredClone(stored);
  }

  getWorker(workerId: string): WorkerEntity | null {
    const rec = this.workers.get(workerId);
    if (!rec || this.isExpired(rec)) {
      this.workers.delete(workerId);
      return null;
    }
    return structuredClone(rec.doc);
  }

  listWorkers(): WorkerEntity[] {
    this.syncFromDisk();
    return Array.from(this.workers.values())
      .filter((r) => !this.isExpired(r))
      .map((r) => structuredClone(r.doc))
      .sort((a, b) => b.lastHeartbeatAt.localeCompare(a.lastHeartbeatAt));
  }

  // --- Idempotency & Execution Leases ---
  private idempKey(partitionKey: string, id: string): string {
    return `${partitionKey}::${id}`;
  }

  getIdempotency<T extends SubmissionIdempotencyEntity | ExecutionLeaseEntity>(
    partitionKey: string,
    id: string,
  ): T | null {
    const key = this.idempKey(partitionKey, id);
    const rec = this.idempotency.get(key);
    if (!rec || this.isExpired(rec)) {
      this.idempotency.delete(key);
      return null;
    }
    return structuredClone(rec.doc) as T;
  }

  createIdempotency<T extends SubmissionIdempotencyEntity | ExecutionLeaseEntity>(record: T): T {
    assertValidCosmosId(record.id);
    const key = this.idempKey(record.partitionKey, record.id);
    if (this.getIdempotency(record.partitionKey, record.id)) {
      throw new ConflictError('Idempotency record already exists', { reason: 'COSMOS_CONFLICT' });
    }
    const stored = this.cloneWithNewEtag(record);
    this.idempotency.set(key, { doc: stored, expiresAtMs: this.computeExpiry(record.ttl) });
    this.flush();
    return structuredClone(stored);
  }

  replaceIdempotency<T extends SubmissionIdempotencyEntity | ExecutionLeaseEntity>(
    record: T,
    expectedEtag?: string,
  ): T {
    assertValidCosmosId(record.id);
    const key = this.idempKey(record.partitionKey, record.id);
    const existing = this.getIdempotency(record.partitionKey, record.id);
    if (!existing || (expectedEtag && existing._etag !== expectedEtag)) {
      throw new ConflictError('Idempotency optimistic concurrency ETag mismatch', {
        reason: 'ETAG_CONFLICT',
      });
    }
    const stored = this.cloneWithNewEtag(record);
    this.idempotency.set(key, { doc: stored, expiresAtMs: this.computeExpiry(record.ttl) });
    this.flush();
    return structuredClone(stored);
  }

  deleteIdempotency(partitionKey: string, id: string): void {
    this.idempotency.delete(this.idempKey(partitionKey, id));
    this.flush();
  }
}

export class LocalUserRepository implements IUserRepository {
  constructor(private readonly db: LocalStoreDatabase) {}
  async create(user: UserEntity) {
    return this.db.createUser(user);
  }
  async getByEmail(email: string) {
    return this.db.getUser(hashEmailToUserDocId(email));
  }
  async getByUserId(userId: string) {
    return this.db.getUserByUserId(userId);
  }
  async replaceWithEtag(user: UserEntity, expectedEtag: string) {
    return this.db.replaceUser(user, expectedEtag);
  }
  async list(limit?: number, continuationToken?: string) {
    return this.db.listUsers(limit, continuationToken);
  }
}

export class LocalJobRepository implements IJobRepository {
  constructor(private readonly db: LocalStoreDatabase) {}
  async createJobWithOutbox(job: JobEntity, outbox: OutboxEntity) {
    return this.db.createJobWithOutbox(job, outbox);
  }
  async retryJobWithOutbox(job: JobEntity, outbox: OutboxEntity, expectedEtag?: string) {
    return this.db.retryJobWithOutbox(job, outbox, expectedEtag);
  }
  async getById(jobId: string, userId: string) {
    return this.db.getJob(jobId, userId);
  }
  async getByIdAdmin(jobId: string) {
    return this.db.getJobAdmin(jobId);
  }
  async replaceWithEtag(job: JobEntity, expectedEtag: string) {
    return this.db.replaceJob(job, expectedEtag);
  }
  async list(filter: JobListFilter) {
    return this.db.listJobs(filter);
  }
  async getOutboxById(outboxId: string, userId: string) {
    return this.db.getOutbox(outboxId, userId);
  }
  async updateOutbox(outbox: OutboxEntity, expectedEtag?: string) {
    return this.db.updateOutbox(outbox, expectedEtag);
  }
  async listPendingOutbox(limit?: number) {
    return this.db.listPendingOutbox(limit);
  }
}

export class LocalJobEventRepository implements IJobEventRepository {
  constructor(private readonly db: LocalStoreDatabase) {}
  async append(event: JobExecutionEventEntity) {
    return this.db.appendEvent(event);
  }
  async listByJobId(jobId: string) {
    return this.db.listEventsByJobId(jobId);
  }
}

export class LocalWorkerRepository implements IWorkerRepository {
  constructor(private readonly db: LocalStoreDatabase) {}
  async upsertHeartbeat(worker: WorkerEntity) {
    return this.db.upsertWorker(worker);
  }
  async getById(workerId: string) {
    return this.db.getWorker(workerId);
  }
  async list() {
    return this.db.listWorkers();
  }
}

export class LocalIdempotencyRepository implements IIdempotencyRepository {
  constructor(private readonly db: LocalStoreDatabase) {}
  async reserveSubmission(record: SubmissionIdempotencyEntity) {
    return this.db.createIdempotency(record);
  }
  async getSubmission(id: string, userId: string) {
    return this.db.getIdempotency<SubmissionIdempotencyEntity>(userId, id);
  }
  async updateSubmission(record: SubmissionIdempotencyEntity, expectedEtag?: string) {
    return this.db.replaceIdempotency(record, expectedEtag);
  }
  async deleteSubmission(id: string, userId: string) {
    this.db.deleteIdempotency(userId, id);
  }
  async getExecutionLease(jobId: string) {
    return this.db.getIdempotency<ExecutionLeaseEntity>(jobId, executionLeaseDocId(jobId));
  }
  async createExecutionLease(record: ExecutionLeaseEntity) {
    return this.db.createIdempotency(record);
  }
  async replaceExecutionLease(record: ExecutionLeaseEntity, expectedEtag: string) {
    return this.db.replaceIdempotency(record, expectedEtag);
  }
}
