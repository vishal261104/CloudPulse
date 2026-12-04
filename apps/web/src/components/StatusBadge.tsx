import type { JobPriority, JobStatus, WorkerView } from '../types/api.ts';

const JOB_STATUS_STYLES: Record<JobStatus, string> = {
  QUEUED: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
  SCHEDULED: 'bg-indigo-500/15 text-indigo-400 border-indigo-500/30',
  PROCESSING: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  COMPLETED: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  FAILED: 'bg-rose-500/15 text-rose-400 border-rose-500/30',
  RETRYING: 'bg-orange-500/15 text-orange-400 border-orange-500/30',
  CANCELLED: 'bg-slate-500/20 text-slate-400 border-slate-500/30',
  DEAD_LETTERED: 'bg-red-600/20 text-red-400 border-red-500/40',
};

const PRIORITY_STYLES: Record<JobPriority, string> = {
  HIGH: 'bg-rose-500/15 text-rose-400 border-rose-500/30',
  NORMAL: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
  LOW: 'bg-slate-500/20 text-slate-400 border-slate-500/30',
};

const WORKER_HEALTH_STYLES: Record<WorkerView['healthStatus'], string> = {
  ACTIVE: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
  STALE: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
  DRAINING: 'bg-orange-500/15 text-orange-400 border-orange-500/30',
  OFFLINE: 'bg-slate-500/20 text-slate-400 border-slate-500/30',
};

export function JobStatusBadge({ status }: { status: JobStatus }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${JOB_STATUS_STYLES[status]}`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full bg-current ${status === 'PROCESSING' ? 'animate-pulse' : ''}`}
      />
      {status}
    </span>
  );
}

export function PriorityBadge({ priority }: { priority: JobPriority }) {
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${PRIORITY_STYLES[priority]}`}
    >
      {priority}
    </span>
  );
}

export function WorkerHealthBadge({ health }: { health: WorkerView['healthStatus'] }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${WORKER_HEALTH_STYLES[health]}`}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current" />
      {health}
    </span>
  );
}
