import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  Clock,
  Cpu,
  Layers,
  PlusCircle,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { extractApiErrorMessage, jobsApi, queuesApi, workersApi } from '../api/client.ts';
import {
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  StatCard,
} from '../components/FeedbackStates.tsx';
import {
  JobStatusBadge,
  PriorityBadge,
  WorkerHealthBadge,
} from '../components/StatusBadge.tsx';

const STATUS_COLORS: Record<string, string> = {
  COMPLETED: '#34d399',
  PROCESSING: '#fbbf24',
  QUEUED: '#38bdf8',
  SCHEDULED: '#818cf8',
  RETRYING: '#fb923c',
  FAILED: '#fb7185',
  DEAD_LETTERED: '#ef4444',
  CANCELLED: '#94a3b8',
};

export function DashboardPage() {
  const jobsQuery = useQuery({
    queryKey: ['jobs', 'dashboard'],
    queryFn: () => jobsApi.list({ limit: 50 }),
    refetchInterval: 10_000,
  });

  const queuesQuery = useQuery({
    queryKey: ['queues'],
    queryFn: queuesApi.list,
    refetchInterval: 10_000,
  });

  const workersQuery = useQuery({
    queryKey: ['workers'],
    queryFn: workersApi.list,
    refetchInterval: 10_000,
  });

  const jobs = jobsQuery.data?.items ?? [];
  const totalJobs = jobs.length;
  const completedJobs = jobs.filter((j) => j.status === 'COMPLETED').length;
  const failedJobs = jobs.filter(
    (j) => j.status === 'FAILED' || j.status === 'DEAD_LETTERED',
  ).length;
  const activeJobs = jobs.filter(
    (j) =>
      j.status === 'QUEUED' ||
      j.status === 'SCHEDULED' ||
      j.status === 'PROCESSING' ||
      j.status === 'RETRYING',
  ).length;

  const statusDistribution = Object.entries(
    jobs.reduce<Record<string, number>>((acc, j) => {
      acc[j.status] = (acc[j.status] ?? 0) + 1;
      return acc;
    }, {}),
  ).map(([name, value]) => ({ name, value }));

  const queueChartData = (queuesQuery.data ?? []).map((q) => ({
    name: q.queueId,
    active: q.activeMessageCount,
    scheduled: q.scheduledMessageCount,
    dlq: q.deadLetterMessageCount,
  }));

  const recentJobs = jobs.slice(0, 6);
  const recentFailures = jobs
    .filter((j) => j.status === 'FAILED' || j.status === 'DEAD_LETTERED')
    .slice(0, 5);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Operations Overview
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Real-time snapshot of distributed job execution, queue depth, and worker capacity.
          </p>
        </div>
        <Link
          to="/jobs/new"
          className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-sky-400"
        >
          <PlusCircle className="h-4 w-4" />
          Submit Job
        </Link>
      </div>

      {jobsQuery.isError && (
        <ErrorBanner
          message={extractApiErrorMessage(jobsQuery.error)}
          onRetry={() => jobsQuery.refetch()}
        />
      )}

      {/* Top KPI Row */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Total Jobs (Recent)"
          value={totalJobs}
          subtext="Latest 50 jobs loaded"
          icon={<Layers className="h-5 w-5" />}
        />
        <StatCard
          label="Completed"
          value={completedJobs}
          subtext={
            totalJobs > 0 ? `${Math.round((completedJobs / totalJobs) * 100)}% of loaded` : 'No jobs'
          }
          icon={<CheckCircle2 className="h-5 w-5" />}
          accentClass="text-emerald-400"
        />
        <StatCard
          label="Active / In-Flight"
          value={activeJobs}
          subtext="Queued, scheduled, processing, retrying"
          icon={<Clock className="h-5 w-5" />}
          accentClass="text-amber-400"
        />
        <StatCard
          label="Failed / DLQ"
          value={failedJobs}
          subtext="Eligible for inspection & retry"
          icon={<AlertOctagon className="h-5 w-5" />}
          accentClass="text-rose-400"
        />
      </div>

      {/* Middle Charts Row */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white mb-4">
            Job Status Distribution
          </h2>
          {jobsQuery.isLoading ? (
            <LoadingSkeleton rows={4} />
          ) : statusDistribution.length === 0 ? (
            <EmptyState
              title="No job data yet"
              description="Submit your first job to visualize status distribution."
            />
          ) : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={statusDistribution}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={55}
                    outerRadius={85}
                    paddingAngle={3}
                  >
                    {statusDistribution.map((entry) => (
                      <Cell
                        key={entry.name}
                        fill={STATUS_COLORS[entry.name] ?? '#64748b'}
                      />
                    ))}
                  </Pie>
                  <Tooltip />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white mb-4">
            Queue Depth by Priority Subscription
          </h2>
          {queuesQuery.isLoading ? (
            <LoadingSkeleton rows={4} />
          ) : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={queueChartData}>
                  <XAxis dataKey="name" stroke="#94a3b8" fontSize={12} />
                  <YAxis stroke="#94a3b8" fontSize={12} allowDecimals={false} />
                  <Tooltip />
                  <Bar dataKey="active" name="Active" fill="#38bdf8" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="scheduled" name="Scheduled" fill="#818cf8" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="dlq" name="DLQ" fill="#ef4444" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Row: Recent Jobs, Active Workers, Recent Failures */}
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Jobs</h2>
            <Link to="/jobs" className="text-xs font-medium text-sky-400 hover:underline">
              View all
            </Link>
          </div>
          {jobsQuery.isLoading ? (
            <LoadingSkeleton rows={4} />
          ) : recentJobs.length === 0 ? (
            <EmptyState
              title="No jobs submitted"
              description="Submit a PDF, image, CSV, email, or file transformation job to get started."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <th className="pb-2 font-medium">Job</th>
                    <th className="pb-2 font-medium">Type</th>
                    <th className="pb-2 font-medium">Priority</th>
                    <th className="pb-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                  {recentJobs.map((job) => (
                    <tr key={job.id}>
                      <td className="py-2.5 font-medium">
                        <Link to={`/jobs/${job.id}`} className="text-sky-400 hover:underline">
                          {job.jobName}
                        </Link>
                      </td>
                      <td className="py-2.5 text-slate-500 dark:text-slate-400">{job.jobType}</td>
                      <td className="py-2.5">
                        <PriorityBadge priority={job.priority} />
                      </td>
                      <td className="py-2.5">
                        <JobStatusBadge status={job.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Cpu className="h-4 w-4 text-sky-400" />
                Active Workers
              </h2>
              <Link to="/workers" className="text-xs font-medium text-sky-400 hover:underline">
                Details
              </Link>
            </div>
            {workersQuery.isLoading ? (
              <LoadingSkeleton rows={2} />
            ) : (workersQuery.data?.workers.length ?? 0) === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No worker heartbeats registered yet.
              </p>
            ) : (
              <div className="space-y-2.5">
                {workersQuery.data?.workers.slice(0, 4).map((w) => (
                  <div
                    key={w.id}
                    className="flex items-center justify-between text-xs border border-slate-200 dark:border-slate-800 rounded-lg px-3 py-2"
                  >
                    <div>
                      <p className="font-medium text-slate-900 dark:text-slate-100">{w.id}</p>
                      <p className="text-[11px] text-slate-500">
                        {w.activeJobsCount}/{w.concurrencyLimit} slots · {w.profile}
                      </p>
                    </div>
                    <WorkerHealthBadge health={w.healthStatus} />
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Activity className="h-4 w-4 text-rose-400" />
                Recent Failures
              </h2>
              <Link to="/dlq" className="text-xs font-medium text-sky-400 hover:underline">
                DLQ
              </Link>
            </div>
            {recentFailures.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No recent failed or dead-lettered jobs.
              </p>
            ) : (
              <div className="space-y-2">
                {recentFailures.map((f) => (
                  <Link
                    key={f.id}
                    to={`/jobs/${f.id}`}
                    className="block rounded-lg border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-xs hover:bg-rose-500/10"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-rose-300 truncate">{f.jobName}</span>
                      <JobStatusBadge status={f.status} />
                    </div>
                    {f.error && (
                      <p className="text-[11px] text-slate-400 truncate mt-1">{f.error.message}</p>
                    )}
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
