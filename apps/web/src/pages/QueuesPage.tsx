import { useQuery } from '@tanstack/react-query';
import { Layers, RefreshCw } from 'lucide-react';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { extractApiErrorMessage, queuesApi } from '../api/client.ts';
import { EmptyState, ErrorBanner, LoadingSkeleton, StatCard } from '../components/FeedbackStates.tsx';
import { PriorityBadge } from '../components/StatusBadge.tsx';

export function QueuesPage() {
  const query = useQuery({
    queryKey: ['queues'],
    queryFn: queuesApi.list,
    refetchInterval: 5000,
  });

  const queues = query.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Queue Monitoring
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Azure Service Bus Topic (jobs-dispatch) priority subscriptions and backlog depth.
          </p>
        </div>
        <button
          type="button"
          onClick={() => query.refetch()}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </div>

      {query.isError && (
        <ErrorBanner message={extractApiErrorMessage(query.error)} onRetry={() => query.refetch()} />
      )}

      {query.isLoading ? (
        <LoadingSkeleton rows={3} />
      ) : queues.length === 0 ? (
        <EmptyState title="No queues found" description="Queue metrics are unavailable." />
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            {queues.map((q) => (
              <StatCard
                key={q.queueId}
                label={q.queueId}
                value={q.activeMessageCount}
                subtext={`Scheduled: ${q.scheduledMessageCount} · DLQ: ${q.deadLetterMessageCount}`}
                icon={<Layers className="h-5 w-5" />}
              />
            ))}
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
            <h2 className="text-sm font-semibold mb-4">Subscription Backlog Comparison</h2>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={queues}>
                  <XAxis dataKey="queueId" stroke="#94a3b8" fontSize={12} />
                  <YAxis stroke="#94a3b8" fontSize={12} allowDecimals={false} />
                  <Tooltip />
                  <Bar dataKey="activeMessageCount" name="Active" fill="#38bdf8" />
                  <Bar dataKey="scheduledMessageCount" name="Scheduled" fill="#818cf8" />
                  <Bar dataKey="deadLetterMessageCount" name="Dead-Letter" fill="#ef4444" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">Subscription</th>
                  <th className="px-4 py-3 font-medium">Priority</th>
                  <th className="px-4 py-3 font-medium">Active</th>
                  <th className="px-4 py-3 font-medium">Scheduled</th>
                  <th className="px-4 py-3 font-medium">DLQ</th>
                  <th className="px-4 py-3 font-medium">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                {queues.map((q) => (
                  <tr key={q.queueId}>
                    <td className="px-4 py-3 font-mono font-semibold">{q.queueId}</td>
                    <td className="px-4 py-3">
                      <PriorityBadge priority={q.priority} />
                    </td>
                    <td className="px-4 py-3">{q.activeMessageCount}</td>
                    <td className="px-4 py-3">{q.scheduledMessageCount}</td>
                    <td className="px-4 py-3 text-rose-400">{q.deadLetterMessageCount}</td>
                    <td className="px-4 py-3 font-semibold">{q.totalMessageCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
