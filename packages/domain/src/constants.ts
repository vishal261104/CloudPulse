export const JOB_TYPES = [
  'PDF_PROCESSING',
  'IMAGE_COMPRESSION',
  'CSV_PROCESSING',
  'BULK_EMAIL_SIMULATION',
  'FILE_TRANSFORMATION',
] as const;

export type JobType = (typeof JOB_TYPES)[number];

export const JOB_STATUSES = [
  'QUEUED',
  'SCHEDULED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'RETRYING',
  'CANCELLED',
  'DEAD_LETTERED',
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_PRIORITIES = ['HIGH', 'NORMAL', 'LOW'] as const;

export type JobPriority = (typeof JOB_PRIORITIES)[number];

export const USER_ROLES = ['USER', 'ADMIN'] as const;

export type UserRole = (typeof USER_ROLES)[number];

export const OUTBOX_STATUSES = [
  'PENDING',
  'DISPATCHED',
  'SKIPPED_CANCELLED',
  'FAILED_DISPATCH',
] as const;

export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export const LEASE_STATUSES = ['LOCKED', 'COMPLETED'] as const;

export type LeaseStatus = (typeof LEASE_STATUSES)[number];

export const WORKER_STATUSES = ['ACTIVE', 'DRAINING', 'OFFLINE'] as const;

export type WorkerStatus = (typeof WORKER_STATUSES)[number];

export const JOB_EVENT_TYPES = [
  'JOB_CREATED',
  'OUTBOX_DISPATCHED',
  'STATE_TRANSITION',
  'LEASE_ACQUIRED',
  'LEASE_RENEWED',
  'PROGRESS_UPDATED',
  'RETRY_SCHEDULED',
  'CANCELLATION_REQUESTED',
  'MANUAL_RETRY_REQUESTED',
  'DEAD_LETTERED',
  'JOB_COMPLETED',
  'JOB_FAILED',
] as const;

export type JobEventType = (typeof JOB_EVENT_TYPES)[number];

export const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set([
  'COMPLETED',
  'CANCELLED',
]);
