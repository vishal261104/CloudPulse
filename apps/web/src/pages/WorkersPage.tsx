import { useQuery } from '@tanstack/react-query';
import { Activity, Cpu, Gauge, ServerCrash } from 'lucide-react';
import { extractApiErrorMessage, workersApi } from '../api/client.ts';
import { EmptyState, ErrorBanner, LoadingSkeleton, StatCard } from '../components/FeedbackStates.tsx';
import { WorkerHealthBadge } from '../components/StatusBadge.tsx';

export function WorkersPage() {
  const query = useQuery({
    queryKey: ['workers'],
    queryFn: workersApi.list,
    refetchInterval: 5000,
  });

  const workers = query.data?.workers ?? [];
  const summary = query.data?.summary;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
          Worker Fleet Monitoring
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Live worker heartbeats, concurrency slot utilization, and stale-instance detection.
        </p>
      </div>

      {query.isError && (
        <ErrorBanner message={extractApiErrorMessage(query.error)} onRetry={() => query.refetch()} />
      )}

      {summary && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard
            label="Active Workers"
            value={summary.active}
            subtext={`${summary.total} registered`}
            icon={<Cpu className="h-5 w-5" />}
            accentClass="text-emerald-400"
          />
          <StatCard
            label="Fleet Utilization"
            value={`${summary.utilizationPercent}%`}
            subtext={`${summary.totalActiveJobs}/${summary.totalCapacity} active slots`}
            icon={<Gauge className="h-5 w-5" />}
          />
          <StatCard
            label="Stale Heartbeats"
            value={summary.stale}
            subtext="> 45s since last heartbeat"
            icon={<ServerCrash className="h-5 w-5" />}
            accentClass="text-amber-400"
          />
          <StatCard
            label="Offline / Draining"
            value={summary.offline + summary.draining}
            icon={<Activity className="h-5 w-5" />}
            accentClass="text-slate-400"
          />
        </div>
      )}

      {query.isLoading ? (
        <LoadingSkeleton rows={4} />
      ) : workers.length === 0 ? (
        <EmptyState
          title="No active workers"
          description="Start the Azure Functions worker host to see live heartbeats and slot metrics."
        />
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">Worker ID</th>
                  <th className="px-4 py-3 font-medium">Profile</th>
                  <th className="px-4 py-3 font-medium">Health</th>
                  <th className="px-4 py-3 font-medium">Active / Capacity</th>
                  <th className="px-4 py-3 font-medium">Processed</th>
                  <th className="px-4 py-3 font-medium">Failed</th>
                  <th className="px-4 py-3 font-medium">Avg Duration</th>
                  <th className="px-4 py-3 font-medium">Last Heartbeat</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                {workers.map((w) => (
                  <tr key={w.id}>
                    <td className="px-4 py-3 font-mono font-semibold">
                      {w.id}
                      <div className="text-[11px] text-slate-500">{w.hostname}</div>
                    </td>
                    <td className="px-4 py-3 uppercase">{w.profile}</td>
                    <td className="px-4 py-3">
                      <WorkerHealthBadge health={w.healthStatus} />
                    </td>
                    <td className="px-4 py-3">
                      {w.activeJobsCount} / {w.concurrencyLimit}
                    </td>
                    <td className="px-4 py-3 text-emerald-400">{w.processedCount}</td>
                    <td className="px-4 py-3 text-rose-400">{w.failedCount}</td>
                    <td className="px-4 py-3">{w.avgProcessingMs} ms</td>
                    <td className="px-4 py-3 text-slate-500">
                      {new Date(w.lastHeartbeatAt).toLocaleTimeString()}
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
