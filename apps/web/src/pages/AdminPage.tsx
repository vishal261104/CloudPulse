import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { adminApi, extractApiErrorMessage } from '../api/client.ts';
import { ErrorBanner, LoadingSkeleton } from '../components/FeedbackStates.tsx';
import { JobStatusBadge, PriorityBadge } from '../components/StatusBadge.tsx';

export function AdminPage() {
  const usersQuery = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => adminApi.listUsers(25),
  });

  const jobsQuery = useQuery({
    queryKey: ['admin-jobs'],
    queryFn: () => adminApi.listJobs({ limit: 25 }),
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <ShieldCheck className="h-6 w-6 text-sky-400" />
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Platform Administration
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Cross-tenant user directory and global job oversight.
          </p>
        </div>
      </div>

      {(usersQuery.isError || jobsQuery.isError) && (
        <ErrorBanner
          message={extractApiErrorMessage(usersQuery.error ?? jobsQuery.error)}
        />
      )}

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
        <h2 className="text-sm font-semibold mb-3">Registered Users</h2>
        {usersQuery.isLoading ? (
          <LoadingSkeleton rows={3} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <tr>
                  <th className="pb-2 font-medium">Name</th>
                  <th className="pb-2 font-medium">Email</th>
                  <th className="pb-2 font-medium">Role</th>
                  <th className="pb-2 font-medium">Tenant ID</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                {(usersQuery.data?.items ?? []).map((u) => (
                  <tr key={u.userId}>
                    <td className="py-2.5 font-medium">{u.name}</td>
                    <td className="py-2.5 text-slate-400">{u.email}</td>
                    <td className="py-2.5">
                      <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-400">
                        {u.role}
                      </span>
                    </td>
                    <td className="py-2.5 font-mono text-slate-500">{u.userId}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
        <h2 className="text-sm font-semibold mb-3">All Platform Jobs</h2>
        {jobsQuery.isLoading ? (
          <LoadingSkeleton rows={4} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <tr>
                  <th className="pb-2 font-medium">Job</th>
                  <th className="pb-2 font-medium">User ID</th>
                  <th className="pb-2 font-medium">Priority</th>
                  <th className="pb-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                {(jobsQuery.data?.items ?? []).map((j) => (
                  <tr key={j.id}>
                    <td className="py-2.5">
                      <Link to={`/jobs/${j.id}`} className="font-medium text-sky-400 hover:underline">
                        {j.jobName}
                      </Link>
                    </td>
                    <td className="py-2.5 font-mono text-slate-500">{j.userId}</td>
                    <td className="py-2.5">
                      <PriorityBadge priority={j.priority} />
                    </td>
                    <td className="py-2.5">
                      <JobStatusBadge status={j.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
