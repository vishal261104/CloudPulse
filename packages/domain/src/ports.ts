import type { JobPriority, JobStatus, JobType } from './constants.js';
import type {
  ExecutionLeaseEntity,
  JobEntity,
  JobExecutionEventEntity,
  OutboxDispatchPayload,
  OutboxEntity,
  SubmissionIdempotencyEntity,
  UserEntity,
  WorkerEntity,
} from './entities.js';

export interface PaginatedResult<T> {
  items: T[];
  continuationToken: string | null;
  totalEstimate?: number;
}

export interface JobListFilter {
  userId?: string;
  status?: JobStatus;
  jobType?: JobType;
  priority?: JobPriority;
  search?: string;
  sortBy?: 'createdAt' | 'updatedAt' | 'priority';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  continuationToken?: string;
}

export interface IJobRepository {
  createJobWithOutbox(job: JobEntity, outbox: OutboxEntity): Promise<JobEntity>;
  retryJobWithOutbox(
    job: JobEntity,
    outbox: OutboxEntity,
    expectedEtag?: string,
  ): Promise<JobEntity>;
  getById(jobId: string, userId: string): Promise<JobEntity | null>;
  getByIdAdmin(jobId: string): Promise<JobEntity | null>;
  replaceWithEtag(job: JobEntity, expectedEtag: string): Promise<JobEntity>;
  list(filter: JobListFilter): Promise<PaginatedResult<JobEntity>>;
  getOutboxById(outboxId: string, userId: string): Promise<OutboxEntity | null>;
  updateOutbox(outbox: OutboxEntity, expectedEtag?: string): Promise<OutboxEntity>;
  listPendingOutbox(limit?: number): Promise<OutboxEntity[]>;
}

export interface IUserRepository {
  create(user: UserEntity): Promise<UserEntity>;
  getByEmail(email: string): Promise<UserEntity | null>;
  getByUserId(userId: string): Promise<UserEntity | null>;
  replaceWithEtag(user: UserEntity, expectedEtag: string): Promise<UserEntity>;
  list(limit?: number, continuationToken?: string): Promise<PaginatedResult<UserEntity>>;
}

export interface IJobEventRepository {
  append(event: JobExecutionEventEntity): Promise<JobExecutionEventEntity>;
  listByJobId(jobId: string): Promise<JobExecutionEventEntity[]>;
}

export interface IWorkerRepository {
  upsertHeartbeat(worker: WorkerEntity): Promise<WorkerEntity>;
  getById(workerId: string): Promise<WorkerEntity | null>;
  list(): Promise<WorkerEntity[]>;
}

export interface IIdempotencyRepository {
  reserveSubmission(record: SubmissionIdempotencyEntity): Promise<SubmissionIdempotencyEntity>;
  getSubmission(id: string, userId: string): Promise<SubmissionIdempotencyEntity | null>;
  updateSubmission(
    record: SubmissionIdempotencyEntity,
    expectedEtag?: string,
  ): Promise<SubmissionIdempotencyEntity>;
  deleteSubmission(id: string, userId: string): Promise<void>;

  getExecutionLease(jobId: string): Promise<ExecutionLeaseEntity | null>;
  createExecutionLease(record: ExecutionLeaseEntity): Promise<ExecutionLeaseEntity>;
  replaceExecutionLease(
    record: ExecutionLeaseEntity,
    expectedEtag: string,
  ): Promise<ExecutionLeaseEntity>;
}

export interface QueueMessageOptions {
  messageId: string;
  correlationId: string;
  scheduledEnqueueTimeUtc?: Date;
}

export interface QueueRuntimeMetrics {
  queueId: string;
  priority: JobPriority;
  activeMessageCount: number;
  deadLetterMessageCount: number;
  scheduledMessageCount: number;
  totalMessageCount: number;
}

export interface IQueuePublisher {
  publishDispatch(
    payload: OutboxDispatchPayload,
    options: QueueMessageOptions,
  ): Promise<{ sequenceNumber: string | null }>;
  cancelScheduled(sequenceNumber: string): Promise<void>;
  getMetrics(): Promise<QueueRuntimeMetrics[]>;
}

export interface UploadStreamOptions {
  container: string;
  blobPath: string;
  contentType: string;
  data: Buffer | NodeJS.ReadableStream;
  contentLength?: number;
}

export interface IBlobStorageService {
  upload(options: UploadStreamOptions): Promise<{ blobPath: string; sizeBytes: number }>;
  downloadBuffer(container: string, blobPath: string): Promise<Buffer>;
  deleteIfExists(container: string, blobPath: string): Promise<void>;
  generateReadSasUrl(
    container: string,
    blobPath: string,
    expiresInSeconds: number,
    downloadFilename?: string,
  ): Promise<string>;
}

export interface JobStatusNotification {
  jobId: string;
  userId: string;
  status: JobStatus;
  jobType: JobType;
  priority: JobPriority;
  retryCount: number;
  workerId: string | null;
  correlationId: string;
  timestamp: string;
}

export interface IRealtimePublisher {
  publishJobUpdate(notification: JobStatusNotification): Promise<void>;
}

export interface ISecretsProvider {
  getSecret(name: string): Promise<string | undefined>;
}

export interface ITelemetryService {
  trackEvent(name: string, properties?: Record<string, string | number | boolean>): void;
  trackMetric(name: string, value: number, properties?: Record<string, string>): void;
  trackException(error: Error, properties?: Record<string, string>): void;
  flush(): Promise<void>;
}
