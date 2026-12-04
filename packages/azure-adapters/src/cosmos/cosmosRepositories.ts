import type { Container, Database, OperationInput, SqlParameter } from '@azure/cosmos';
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
import { getCosmosStatusCode, mapCosmosError } from './cosmosErrorMapper.js';
import {
  assertValidCosmosId,
  COSMOS_CONTAINERS,
  executionLeaseDocId,
  hashEmailToUserDocId,
} from './cosmosSchema.js';

export class CosmosUserRepository implements IUserRepository {
  private readonly container: Container;

  constructor(database: Database) {
    this.container = database.container(COSMOS_CONTAINERS.USERS);
  }

  async getByEmail(email: string): Promise<UserEntity | null> {
    const id = hashEmailToUserDocId(email);
    assertValidCosmosId(id);
    try {
      const { resource } = await this.container.item(id, id).read<UserEntity>();
      return resource ?? null;
    } catch (err) {
      if (getCosmosStatusCode(err) === 404) return null;
      return mapCosmosError(err, 'User point read failed');
    }
  }

  async getByUserId(userId: string): Promise<UserEntity | null> {
    try {
      const { resources } = await this.container.items
        .query<UserEntity>({
          query: 'SELECT TOP 1 * FROM c WHERE c.userId = @userId',
          parameters: [{ name: '@userId', value: userId }],
        })
        .fetchAll();
      return resources[0] ?? null;
    } catch (err) {
      return mapCosmosError(err, 'User lookup by userId failed');
    }
  }

  async create(user: UserEntity): Promise<UserEntity> {
    assertValidCosmosId(user.id);
    try {
      const { resource } = await this.container.items.create<UserEntity>(user);
      if (!resource) throw new Error('Cosmos create returned empty user resource');
      return resource;
    } catch (err) {
      if (getCosmosStatusCode(err) === 409) {
        throw new ConflictError('Email is already registered', { reason: 'EMAIL_EXISTS' });
      }
      return mapCosmosError(err, 'User creation failed');
    }
  }

  async replaceWithEtag(user: UserEntity, expectedEtag: string): Promise<UserEntity> {
    assertValidCosmosId(user.id);
    try {
      const { resource } = await this.container
        .item(user.id, user.id)
        .replace<UserEntity>(user, { accessCondition: { type: 'IfMatch', condition: expectedEtag } });
      if (!resource) throw new Error('Cosmos replace returned empty user resource');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'User update failed');
    }
  }

  async list(limit = 50, continuationToken?: string): Promise<PaginatedResult<UserEntity>> {
    try {
      const iterator = this.container.items.query<UserEntity>(
        'SELECT * FROM c ORDER BY c.createdAt DESC',
        { maxItemCount: limit, continuationToken },
      );
      const response = await iterator.fetchNext();
      return {
        items: response.resources,
        continuationToken: response.continuationToken ?? null,
      };
    } catch (err) {
      return mapCosmosError(err, 'User list query failed');
    }
  }
}

export class CosmosJobRepository implements IJobRepository {
  private readonly container: Container;

  constructor(database: Database) {
    this.container = database.container(COSMOS_CONTAINERS.JOBS);
  }

  async createJobWithOutbox(job: JobEntity, outbox: OutboxEntity): Promise<JobEntity> {
    assertValidCosmosId(job.id);
    assertValidCosmosId(outbox.id);
    const operations: OperationInput[] = [
      { operationType: 'Create', resourceBody: job as unknown as Record<string, never> },
      { operationType: 'Create', resourceBody: outbox as unknown as Record<string, never> },
    ];
    try {
      const response = await this.container.items.batch(operations, job.userId);
      const results = response.result ?? [];
      const failed = results.find((r) => r.statusCode >= 400);
      if (failed) {
        if (failed.statusCode === 409) {
          throw new ConflictError('Job or outbox record already exists', {
            reason: 'COSMOS_BATCH_CONFLICT',
          });
        }
        throw new Error(`Cosmos transactional batch failed with status ${failed.statusCode}`);
      }
      return (results[0]?.resourceBody as unknown as JobEntity) ?? job;
    } catch (err) {
      if (err instanceof ConflictError) throw err;
      return mapCosmosError(err, 'Transactional batch createJobWithOutbox failed');
    }
  }

  async retryJobWithOutbox(
    job: JobEntity,
    outbox: OutboxEntity,
    expectedEtag?: string,
  ): Promise<JobEntity> {
    assertValidCosmosId(job.id);
    assertValidCosmosId(outbox.id);
    const replaceOp: OperationInput = {
      operationType: 'Replace',
      id: job.id,
      ...(expectedEtag ? { ifMatch: expectedEtag } : {}),
      resourceBody: job as unknown as Record<string, never>,
    };
    const operations: OperationInput[] = [
      replaceOp,
      { operationType: 'Create', resourceBody: outbox as unknown as Record<string, never> },
    ];
    try {
      const response = await this.container.items.batch(operations, job.userId);
      const results = response.result ?? [];
      const failed = results.find((r) => r.statusCode >= 400);
      if (failed) {
        if (failed.statusCode === 412) {
          throw new ConflictError('Job modified concurrently during retry/outbox batch', {
            reason: 'ETAG_CONFLICT',
          });
        }
        if (failed.statusCode === 409) {
          throw new ConflictError('Outbox record already exists', {
            reason: 'COSMOS_BATCH_CONFLICT',
          });
        }
        throw new Error(`Cosmos transactional batch failed with status ${failed.statusCode}`);
      }
      return (results[0]?.resourceBody as unknown as JobEntity) ?? job;
    } catch (err) {
      if (err instanceof ConflictError) throw err;
      return mapCosmosError(err, 'Transactional batch retryJobWithOutbox failed');
    }
  }

  async getById(jobId: string, userId: string): Promise<JobEntity | null> {
    assertValidCosmosId(jobId);
    try {
      const { resource } = await this.container.item(jobId, userId).read<JobEntity>();
      if (!resource || resource.docType !== 'JOB') return null;
      return resource;
    } catch (err) {
      if (getCosmosStatusCode(err) === 404) return null;
      return mapCosmosError(err, 'Job point read failed');
    }
  }

  async getByIdAdmin(jobId: string): Promise<JobEntity | null> {
    assertValidCosmosId(jobId);
    try {
      const { resources } = await this.container.items
        .query<JobEntity>({
          query: "SELECT TOP 1 * FROM c WHERE c.docType = 'JOB' AND c.id = @jobId",
          parameters: [{ name: '@jobId', value: jobId }],
        })
        .fetchAll();
      return resources[0] ?? null;
    } catch (err) {
      return mapCosmosError(err, 'Admin job lookup failed');
    }
  }

  async replaceWithEtag(job: JobEntity, expectedEtag: string): Promise<JobEntity> {
    assertValidCosmosId(job.id);
    try {
      const { resource } = await this.container
        .item(job.id, job.userId)
        .replace<JobEntity>(job, { accessCondition: { type: 'IfMatch', condition: expectedEtag } });
      if (!resource) throw new Error('Cosmos replace returned empty job resource');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Job conditional replace failed');
    }
  }

  async list(filter: JobListFilter): Promise<PaginatedResult<JobEntity>> {
    const conditions: string[] = ["c.docType = 'JOB'"];
    const parameters: SqlParameter[] = [];

    if (filter.userId) {
      conditions.push('c.userId = @userId');
      parameters.push({ name: '@userId', value: filter.userId });
    }
    if (filter.status) {
      conditions.push('c.status = @status');
      parameters.push({ name: '@status', value: filter.status });
    }
    if (filter.jobType) {
      conditions.push('c.jobType = @jobType');
      parameters.push({ name: '@jobType', value: filter.jobType });
    }
    if (filter.priority) {
      conditions.push('c.priority = @priority');
      parameters.push({ name: '@priority', value: filter.priority });
    }
    if (filter.search) {
      conditions.push('CONTAINS(LOWER(c.jobName), LOWER(@search))');
      parameters.push({ name: '@search', value: filter.search });
    }

    const sortCol =
      filter.sortBy === 'updatedAt'
        ? 'c.updatedAt'
        : filter.sortBy === 'priority'
          ? 'c.priority'
          : 'c.createdAt';
    const sortDir = filter.sortOrder === 'asc' ? 'ASC' : 'DESC';

    const query = `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY ${sortCol} ${sortDir}`;
    try {
      const iterator = this.container.items.query<JobEntity>(
        { query, parameters },
        {
          partitionKey: filter.userId,
          maxItemCount: filter.limit ?? 25,
          continuationToken: filter.continuationToken,
        },
      );
      const response = await iterator.fetchNext();
      return {
        items: response.resources,
        continuationToken: response.continuationToken ?? null,
      };
    } catch (err) {
      return mapCosmosError(err, 'Job list query failed');
    }
  }

  async getOutboxById(outboxId: string, userId: string): Promise<OutboxEntity | null> {
    assertValidCosmosId(outboxId);
    try {
      const { resource } = await this.container.item(outboxId, userId).read<OutboxEntity>();
      if (!resource || resource.docType !== 'OUTBOX') return null;
      return resource;
    } catch (err) {
      if (getCosmosStatusCode(err) === 404) return null;
      return mapCosmosError(err, 'Outbox point read failed');
    }
  }

  async updateOutbox(outbox: OutboxEntity, expectedEtag?: string): Promise<OutboxEntity> {
    assertValidCosmosId(outbox.id);
    try {
      const { resource } = await this.container
        .item(outbox.id, outbox.userId)
        .replace<OutboxEntity>(
          outbox,
          expectedEtag ? { accessCondition: { type: 'IfMatch', condition: expectedEtag } } : undefined,
        );
      if (!resource) throw new Error('Cosmos replace returned empty outbox resource');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Outbox update failed');
    }
  }

  async listPendingOutbox(limit = 50): Promise<OutboxEntity[]> {
    try {
      const { resources } = await this.container.items
        .query<OutboxEntity>({
          query:
            "SELECT TOP @limit * FROM c WHERE c.docType = 'OUTBOX' AND c.status = 'PENDING' ORDER BY c.createdAt ASC",
          parameters: [{ name: '@limit', value: limit }],
        })
        .fetchAll();
      return resources;
    } catch (err) {
      return mapCosmosError(err, 'Pending outbox query failed');
    }
  }
}

export class CosmosJobEventRepository implements IJobEventRepository {
  private readonly container: Container;

  constructor(database: Database) {
    this.container = database.container(COSMOS_CONTAINERS.JOB_EXECUTION_EVENTS);
  }

  async append(event: JobExecutionEventEntity): Promise<JobExecutionEventEntity> {
    assertValidCosmosId(event.id);
    try {
      const { resource } = await this.container.items.create<JobExecutionEventEntity>(event);
      if (!resource) throw new Error('Cosmos create returned empty event resource');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Job execution event append failed');
    }
  }

  async listByJobId(jobId: string): Promise<JobExecutionEventEntity[]> {
    try {
      const { resources } = await this.container.items
        .query<JobExecutionEventEntity>(
          {
            query: 'SELECT * FROM c WHERE c.jobId = @jobId ORDER BY c.sequence ASC',
            parameters: [{ name: '@jobId', value: jobId }],
          },
          { partitionKey: jobId },
        )
        .fetchAll();
      return resources;
    } catch (err) {
      return mapCosmosError(err, 'Job execution events query failed');
    }
  }
}

export class CosmosWorkerRepository implements IWorkerRepository {
  private readonly container: Container;

  constructor(database: Database) {
    this.container = database.container(COSMOS_CONTAINERS.WORKERS);
  }

  async upsertHeartbeat(worker: WorkerEntity): Promise<WorkerEntity> {
    assertValidCosmosId(worker.id);
    try {
      const { resource } = await this.container.items.upsert<WorkerEntity>(worker);
      if (!resource) throw new Error('Cosmos upsert returned empty worker resource');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Worker heartbeat upsert failed');
    }
  }

  async getById(workerId: string): Promise<WorkerEntity | null> {
    assertValidCosmosId(workerId);
    try {
      const { resource } = await this.container.item(workerId, workerId).read<WorkerEntity>();
      return resource ?? null;
    } catch (err) {
      if (getCosmosStatusCode(err) === 404) return null;
      return mapCosmosError(err, 'Worker point read failed');
    }
  }

  async list(): Promise<WorkerEntity[]> {
    try {
      const { resources } = await this.container.items
        .query<WorkerEntity>('SELECT * FROM c ORDER BY c.lastHeartbeatAt DESC')
        .fetchAll();
      return resources;
    } catch (err) {
      return mapCosmosError(err, 'Worker list query failed');
    }
  }
}

export class CosmosIdempotencyRepository implements IIdempotencyRepository {
  private readonly container: Container;

  constructor(database: Database) {
    this.container = database.container(COSMOS_CONTAINERS.IDEMPOTENCY_RECORDS);
  }

  async reserveSubmission(
    record: SubmissionIdempotencyEntity,
  ): Promise<SubmissionIdempotencyEntity> {
    assertValidCosmosId(record.id);
    try {
      const { resource } = await this.container.items.create<SubmissionIdempotencyEntity>(record);
      if (!resource) throw new Error('Cosmos create returned empty submission idempotency record');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Submission idempotency creation failed');
    }
  }

  async getSubmission(id: string, userId: string): Promise<SubmissionIdempotencyEntity | null> {
    assertValidCosmosId(id);
    try {
      const { resource } = await this.container
        .item(id, userId)
        .read<SubmissionIdempotencyEntity>();
      return resource ?? null;
    } catch (err) {
      if (getCosmosStatusCode(err) === 404) return null;
      return mapCosmosError(err, 'Submission idempotency read failed');
    }
  }

  async updateSubmission(
    record: SubmissionIdempotencyEntity,
    expectedEtag?: string,
  ): Promise<SubmissionIdempotencyEntity> {
    assertValidCosmosId(record.id);
    try {
      const { resource } = await this.container
        .item(record.id, record.partitionKey)
        .replace<SubmissionIdempotencyEntity>(
          record,
          expectedEtag ? { accessCondition: { type: 'IfMatch', condition: expectedEtag } } : undefined,
        );
      if (!resource) throw new Error('Cosmos replace returned empty submission record');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Submission idempotency replace failed');
    }
  }

  async deleteSubmission(id: string, userId: string): Promise<void> {
    assertValidCosmosId(id);
    try {
      await this.container.item(id, userId).delete();
    } catch (err) {
      if (getCosmosStatusCode(err) === 404) return;
      mapCosmosError(err, 'Submission idempotency delete failed');
    }
  }

  async getExecutionLease(jobId: string): Promise<ExecutionLeaseEntity | null> {
    const id = executionLeaseDocId(jobId);
    try {
      const { resource } = await this.container.item(id, jobId).read<ExecutionLeaseEntity>();
      return resource ?? null;
    } catch (err) {
      if (getCosmosStatusCode(err) === 404) return null;
      return mapCosmosError(err, 'Execution lease read failed');
    }
  }

  async createExecutionLease(record: ExecutionLeaseEntity): Promise<ExecutionLeaseEntity> {
    assertValidCosmosId(record.id);
    try {
      const { resource } = await this.container.items.create<ExecutionLeaseEntity>(record);
      if (!resource) throw new Error('Cosmos create returned empty execution lease');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Execution lease creation failed');
    }
  }

  async replaceExecutionLease(
    record: ExecutionLeaseEntity,
    expectedEtag: string,
  ): Promise<ExecutionLeaseEntity> {
    assertValidCosmosId(record.id);
    try {
      const { resource } = await this.container
        .item(record.id, record.partitionKey)
        .replace<ExecutionLeaseEntity>(record, {
          accessCondition: { type: 'IfMatch', condition: expectedEtag },
        });
      if (!resource) throw new Error('Cosmos replace returned empty execution lease');
      return resource;
    } catch (err) {
      return mapCosmosError(err, 'Execution lease conditional replace failed');
    }
  }
}
