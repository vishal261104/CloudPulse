import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { RotateCcw, ShieldAlert } from 'lucide-react';
import { adminApi, extractApiErrorMessage, jobsApi } from '../api/client.ts';
import { EmptyState, ErrorBanner, LoadingSkeleton } from '../components/FeedbackStates.tsx';
import { JobStatusBadge, PriorityBadge } from '../components/StatusBadge.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';

export function DlqPage() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const query = useQuery({
    queryKey: ['dlq-jobs', user?.role],
    queryFn: () =>
      user?.role === 'ADMIN'
        ? adminApi.listDeadLetterJobs(50)
        : jobsApi.list({ status: 'DEAD_LETTERED', limit: 50 }),
  });

  const retryMutation = useMutation({
    mutationFn: (jobId: string) => jobsApi.retry(jobId),
    onSuccess: (job) => {
      queryClient.invalidateQueries({ queryKey: ['dlq-jobs'] });
      queryClient.invalidateQueries({ queryKey: ['jobs'] });
      pushToast({ title: 'Replayed from DLQ', description: `Job ${job.id} re-queued`, variant: 'success' });
    },
    onError: (err) => pushToast({ title: 'Replay failed', description: extractApiErrorMessage(err), variant: 'error' }),
  });

  const jobs = query.data?.items ?? [];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <ShieldAlert className="h-6 w-6 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Dead-Letter Queue
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Inspect poison or retry-exhausted jobs and safely replay them via the transactional outbox.
          </p>
        </div>
      </div>

      {query.isError && (
        <ErrorBanner message={extractApiErrorMessage(query.error)} onRetry={() => query.refetch()} />
      )}

      {query.isLoading ? (
        <LoadingSkeleton rows={4} />
      ) : jobs.length === 0 ? (
        <EmptyState
          title="Dead-letter queue is empty"
          description="No jobs are currently in DEAD_LETTERED state."
        />
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">Job</th>
                  <th className="px-4 py-3 font-medium">Priority</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Failure Reason</th>
                  <th className="px-4 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td className="px-4 py-3">
                      <Link to={`/jobs/${job.id}`} className="font-semibold text-sky-400 hover:underline">
                        {job.jobName}
                      </Link>
                      <div className="text-[11px] font-mono text-slate-500">{job.id}</div>
                    </td>
                    <td className="px-4 py-3">
                      <PriorityBadge priority={job.priority} />
                    </td>
                    <td className="px-4 py-3">
                      <JobStatusBadge status={job.status} />
                    </td>
                    <td className="px-4 py-3 text-rose-300 max-w-md truncate">
                      {job.error?.message ?? 'MaxDeliveryCountExceeded'}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        disabled={retryMutation.isPending}
                        onClick={() => retryMutation.mutate(job.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Replay
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
