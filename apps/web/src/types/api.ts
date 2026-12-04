export type JobType =
  | 'PDF_PROCESSING'
  | 'IMAGE_COMPRESSION'
  | 'CSV_PROCESSING'
  | 'BULK_EMAIL_SIMULATION'
  | 'FILE_TRANSFORMATION';

export type JobStatus =
  | 'QUEUED'
  | 'SCHEDULED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'RETRYING'
  | 'CANCELLED'
  | 'DEAD_LETTERED';

export type JobPriority = 'HIGH' | 'NORMAL' | 'LOW';
export type UserRole = 'USER' | 'ADMIN';

export interface PublicUser {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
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

export interface Job {
  id: string;
  userId: string;
  jobType: JobType;
  jobName: string;
  status: JobStatus;
  priority: JobPriority;
  payload: Record<string, unknown>;
  inputFile: JobFileRef | null;
  outputFile: JobFileRef | null;
  scheduledAt: string | null;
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
}

export interface JobExecutionEvent {
  id: string;
  jobId: string;
  sequence: number;
  eventType: string;
  fromStatus: JobStatus | null;
  toStatus: JobStatus | null;
  workerId: string | null;
  executionId: string | null;
  attempt: number;
  message: string;
  metadata?: Record<string, unknown>;
  correlationId: string;
  timestamp: string;
}

export interface QueueRuntimeMetrics {
  queueId: string;
  priority: JobPriority;
  activeMessageCount: number;
  scheduledMessageCount: number;
  deadLetterMessageCount: number;
  totalMessageCount: number;
}

export interface WorkerView {
  id: string;
  hostname: string;
  profile: 'high' | 'normal' | 'low' | 'ops' | 'all';
  supportedJobTypes: JobType[];
  status: 'ACTIVE' | 'DRAINING' | 'OFFLINE';
  healthStatus: 'ACTIVE' | 'STALE' | 'DRAINING' | 'OFFLINE';
  concurrencyLimit: number;
  activeJobsCount: number;
  processedCount: number;
  failedCount: number;
  avgProcessingMs: number;
  startedAt: string;
  lastHeartbeatAt: string;
}

export interface WorkerSummary {
  total: number;
  active: number;
  stale: number;
  draining: number;
  offline: number;
  totalActiveJobs: number;
  totalCapacity: number;
  utilizationPercent: number;
}

export interface PaginatedResult<T> {
  items: T[];
  continuationToken: string | null;
}
