import { useQuery } from '@tanstack/react-query';
import { BarChart3, CheckCircle2, Clock, RefreshCw } from 'lucide-react';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { extractApiErrorMessage, jobsApi, workersApi } from '../api/client.ts';
import { EmptyState, ErrorBanner, LoadingSkeleton, StatCard } from '../components/FeedbackStates.tsx';

export function AnalyticsPage() {
  const jobsQuery = useQuery({
    queryKey: ['jobs', 'analytics'],
    queryFn: () => jobsApi.list({ limit: 100 }),
  });
  const workersQuery = useQuery({
    queryKey: ['workers', 'analytics'],
    queryFn: workersApi.list,
  });

  const jobs = jobsQuery.data?.items ?? [];
  const completed = jobs.filter((j) => j.status === 'COMPLETED');
  const terminalCount = completed.length + jobs.filter((j) => j.status === 'FAILED' || j.status === 'DEAD_LETTERED').length;
  const successRate = terminalCount > 0 ? Math.round((completed.length / terminalCount) * 100) : 0;

  const avgDurationMs =
    completed.length > 0
      ? Math.round(
          completed.reduce((s, j) => s + (j.processingDurationMs ?? 0), 0) / completed.length,
        )
      : 0;

  const withWait = jobs.filter((j) => j.queueWaitMs !== null);
  const avgQueueWaitMs =
    withWait.length > 0
      ? Math.round(withWait.reduce((s, j) => s + (j.queueWaitMs ?? 0), 0) / withWait.length)
      : 0;

  const totalRetries = jobs.reduce((s, j) => s + j.retryCount, 0);

  const byType = Object.entries(
    jobs.reduce<Record<string, { total: number; completed: number; failed: number }>>((acc, j) => {
      const entry = acc[j.jobType] ?? { total: 0, completed: 0, failed: 0 };
      entry.total += 1;
      if (j.status === 'COMPLETED') entry.completed += 1;
      if (j.status === 'FAILED' || j.status === 'DEAD_LETTERED') entry.failed += 1;
      acc[j.jobType] = entry;
      return acc;
    }, {}),
  ).map(([jobType, stats]) => ({ jobType, ...stats }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
          Execution Analytics
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Success rate, execution duration, queue latency, and retry metrics across your jobs.
        </p>
      </div>

      {jobsQuery.isError && (
        <ErrorBanner
          message={extractApiErrorMessage(jobsQuery.error)}
          onRetry={() => jobsQuery.refetch()}
        />
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Success Rate"
          value={`${successRate}%`}
          subtext={`${completed.length} / ${terminalCount} terminal jobs`}
          icon={<CheckCircle2 className="h-5 w-5" />}
          accentClass="text-emerald-400"
        />
        <StatCard
          label="Avg Execution Time"
          value={`${avgDurationMs} ms`}
          icon={<Clock className="h-5 w-5" />}
        />
        <StatCard
          label="Avg Queue Wait"
          value={`${avgQueueWaitMs} ms`}
          icon={<BarChart3 className="h-5 w-5" />}
          accentClass="text-indigo-400"
        />
        <StatCard
          label="Retries & Utilization"
          value={totalRetries}
          subtext={`Worker util: ${workersQuery.data?.summary.utilizationPercent ?? 0}%`}
          icon={<RefreshCw className="h-5 w-5" />}
          accentClass="text-amber-400"
        />
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
        <h2 className="text-sm font-semibold mb-4">Jobs by Type</h2>
        {jobsQuery.isLoading ? (
          <LoadingSkeleton rows={4} />
        ) : byType.length === 0 ? (
          <EmptyState title="No analytics data yet" description="Submit jobs to populate charts." />
        ) : (
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={byType}>
                <XAxis dataKey="jobType" stroke="#94a3b8" fontSize={11} />
                <YAxis stroke="#94a3b8" fontSize={12} allowDecimals={false} />
                <Tooltip />
                <Bar dataKey="completed" name="Completed" fill="#34d399" />
                <Bar dataKey="failed" name="Failed/DLQ" fill="#fb7185" />
                <Bar dataKey="total" name="Total" fill="#38bdf8" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </div>
  );
}
