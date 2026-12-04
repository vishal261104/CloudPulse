import type {
  JobEventType,
  JobPriority,
  JobStatus,
  JobType,
  LeaseStatus,
  OutboxStatus,
  UserRole,
  WorkerStatus,
} from './constants.js';

export interface RefreshTokenRecord {
  tokenId: string;
  tokenHash: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface UserEntity {
  id: string; // "usr_" + sha256(lowercaseEmail)
  userId: string; // Immutable tenant ID ("ten_...") used as /userId PK in jobs
  email: string;
  name: string;
  passwordHash: string;
  role: UserRole;
  isActive: boolean;
  refreshTokens: RefreshTokenRecord[];
  createdAt: string;
  updatedAt: string;
  _etag?: string;
}

export interface JobFileRef {
  blobContainer: string;
  blobPath: string;
  originalName?: string;
  mimeType: string;
  sizeBytes: number;
}

export interface JobErrorInfo {
  code: string;
  message: string;
  isTransient: boolean;
  failedAt: string;
  attempt: number;
}

export interface JobEntity {
  id: string; // "job_..."
  userId: string; // PK in jobs container
  docType: 'JOB';
  jobType: JobType;
  jobName: string;
  status: JobStatus;
  priority: JobPriority;
  payload: Record<string, unknown>;
  inputFile: JobFileRef | null;
  outputFile: JobFileRef | null;
  scheduledAt: string | null;
  scheduledSequenceNumber: string | null;
  startedAt: string | null;
  completedAt: string | null;
  queueWaitMs: number | null;
  processingDurationMs: number | null;
  retryCount: number;
  maxRetries: number;
  dispatchSeq: number;
  activeLeaseEpoch: number;
  executionId: string | null;
  workerId: string | null;
  cancellationRequested: boolean;
  idempotencyKey: string;
  correlationId: string;
  error: JobErrorInfo | null;
  createdAt: string;
  updatedAt: string;
  _etag?: string;
}

export interface OutboxDispatchPayload {
  jobId: string;
  userId: string;
  jobType: JobType;
  priority: JobPriority;
  scheduledAt: string | null;
  dispatchSeq: number;
  correlationId: string;
}

export interface OutboxEntity {
  id: string; // "outbox_<jobId>_<dispatchSeq>"
  userId: string; // Same PK as parent JobEntity
  docType: 'OUTBOX';
  jobId: string;
  eventType: 'JOB_DISPATCH';
  status: OutboxStatus;
  dispatchSeq: number;
  payload: OutboxDispatchPayload;
  attempts: number;
  lastError: string | null;
  dispatchedAt: string | null;
  createdAt: string;
  ttl: number; // -1 while pending, 86400 once dispatched
  _etag?: string;
}

export interface JobExecutionEventEntity {
  id: string; // "evt_..."
  jobId: string; // PK in job_execution_events
  userId: string;
  sequence: number;
  eventType: JobEventType;
  fromStatus: JobStatus | null;
  toStatus: JobStatus | null;
  workerId: string | null;
  executionId: string | null;
  attempt: number;
  message: string;
  metadata?: Record<string, unknown>;
  correlationId: string;
  timestamp: string;
  ttl: number;
}

export interface WorkerEntity {
  id: string; // PK in workers ("worker_...")
  hostname: string;
  profile: 'high' | 'normal' | 'low' | 'ops' | 'all';
  supportedJobTypes: JobType[];
  status: WorkerStatus;
  concurrencyLimit: number;
  activeJobsCount: number;
  processedCount: number;
  failedCount: number;
  avgProcessingMs: number;
  startedAt: string;
  lastHeartbeatAt: string;
  ttl: number;
}

export interface SubmissionIdempotencyEntity {
  id: string; // "sub_" + sha256(idempotencyKey)
  partitionKey: string; // userId
  docType: 'SUBMISSION';
  requestHash: string;
  jobId: string;
  status: 'IN_PROGRESS' | 'COMMITTED';
  createdAt: string;
  ttl: number;
  _etag?: string;
}

export interface ExecutionLeaseEntity {
  id: string; // "exec_" + jobId
  partitionKey: string; // jobId
  docType: 'EXECUTION_LEASE';
  jobId: string;
  leaseEpoch: number;
  dispatchSeq: number;
  executionId: string;
  workerId: string;
  leaseStatus: LeaseStatus;
  leaseExpiresAt: string;
  updatedAt: string;
  ttl: number;
  _etag?: string;
}

export interface RealtimeJobEvent {
  jobId: string;
  userId: string;
  status: JobStatus;
  jobType: JobType;
  priority: JobPriority;
  correlationId: string;
  timestamp: string;
  message?: string;
}
