import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { PlusCircle, Search } from 'lucide-react';
import { extractApiErrorMessage, jobsApi } from '../api/client.ts';
import { EmptyState, ErrorBanner, LoadingSkeleton } from '../components/FeedbackStates.tsx';
import { JobStatusBadge, PriorityBadge } from '../components/StatusBadge.tsx';
import type { JobPriority, JobStatus, JobType } from '../types/api.ts';

export function JobsListPage() {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<JobStatus | ''>('');
  const [jobType, setJobType] = useState<JobType | ''>('');
  const [priority, setPriority] = useState<JobPriority | ''>('');
  const [sortBy, setSortBy] = useState<'createdAt' | 'updatedAt' | 'priority'>('createdAt');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [continuationToken, setContinuationToken] = useState<string | undefined>(undefined);

  const query = useQuery({
    queryKey: ['jobs', { search, status, jobType, priority, sortBy, sortOrder, continuationToken }],
    queryFn: () =>
      jobsApi.list({
        search: search || undefined,
        status: status || undefined,
        jobType: jobType || undefined,
        priority: priority || undefined,
        sortBy,
        sortOrder,
        limit: 15,
        continuationToken,
      }),
  });

  const jobs = query.data?.items ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            All Jobs
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Search, filter, sort, and inspect your distributed job executions.
          </p>
        </div>
        <Link
          to="/jobs/new"
          className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-sky-400"
        >
          <PlusCircle className="h-4 w-4" />
          New Job
        </Link>
      </div>

      {/* Filters */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4">
        <div className="relative">
          <Search className="h-4 w-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            type="text"
            placeholder="Search job name..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setContinuationToken(undefined);
            }}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent pl-9 pr-3 py-1.5 text-sm"
          />
        </div>

        <select
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as JobStatus | '');
            setContinuationToken(undefined);
          }}
          aria-label="Filter by status"
          className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-sm"
        >
          <option value="">All Statuses</option>
          <option value="QUEUED">QUEUED</option>
          <option value="SCHEDULED">SCHEDULED</option>
          <option value="PROCESSING">PROCESSING</option>
          <option value="COMPLETED">COMPLETED</option>
          <option value="RETRYING">RETRYING</option>
          <option value="FAILED">FAILED</option>
          <option value="CANCELLED">CANCELLED</option>
          <option value="DEAD_LETTERED">DEAD_LETTERED</option>
        </select>

        <select
          value={jobType}
          onChange={(e) => {
            setJobType(e.target.value as JobType | '');
            setContinuationToken(undefined);
          }}
          aria-label="Filter by job type"
          className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-sm"
        >
          <option value="">All Job Types</option>
          <option value="PDF_PROCESSING">PDF_PROCESSING</option>
          <option value="IMAGE_COMPRESSION">IMAGE_COMPRESSION</option>
          <option value="CSV_PROCESSING">CSV_PROCESSING</option>
          <option value="BULK_EMAIL_SIMULATION">BULK_EMAIL_SIMULATION</option>
          <option value="FILE_TRANSFORMATION">FILE_TRANSFORMATION</option>
        </select>

        <select
          value={priority}
          onChange={(e) => {
            setPriority(e.target.value as JobPriority | '');
            setContinuationToken(undefined);
          }}
          aria-label="Filter by priority"
          className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-sm"
        >
          <option value="">All Priorities</option>
          <option value="HIGH">HIGH</option>
          <option value="NORMAL">NORMAL</option>
          <option value="LOW">LOW</option>
        </select>

        <div className="flex gap-2">
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as 'createdAt' | 'updatedAt' | 'priority')}
            aria-label="Sort field"
            className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-sm"
          >
            <option value="createdAt">Created</option>
            <option value="updatedAt">Updated</option>
            <option value="priority">Priority</option>
          </select>
          <button
            type="button"
            onClick={() => setSortOrder((o) => (o === 'desc' ? 'asc' : 'desc'))}
            className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium"
          >
            {sortOrder.toUpperCase()}
          </button>
        </div>
      </div>

      {query.isError && (
        <ErrorBanner message={extractApiErrorMessage(query.error)} onRetry={() => query.refetch()} />
      )}

      {query.isLoading ? (
        <LoadingSkeleton rows={6} />
      ) : jobs.length === 0 ? (
        <EmptyState
          title="No matching jobs"
          description="Adjust your filters or submit a new job."
          action={
            <Link
              to="/jobs/new"
              className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950"
            >
              Submit Job
            </Link>
          }
        />
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-medium">Job Name</th>
                  <th className="px-4 py-3 font-medium">Type</th>
                  <th className="px-4 py-3 font-medium">Priority</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Retries</th>
                  <th className="px-4 py-3 font-medium">Duration</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                {jobs.map((job) => (
                  <tr key={job.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3">
                      <Link to={`/jobs/${job.id}`} className="font-semibold text-sky-400 hover:underline">
                        {job.jobName}
                      </Link>
                      <div className="text-[11px] font-mono text-slate-500">{job.id}</div>
                    </td>
                    <td className="px-4 py-3 text-slate-600 dark:text-slate-300">{job.jobType}</td>
                    <td className="px-4 py-3">
                      <PriorityBadge priority={job.priority} />
                    </td>
                    <td className="px-4 py-3">
                      <JobStatusBadge status={job.status} />
                    </td>
                    <td className="px-4 py-3 text-slate-500">
                      {job.retryCount}/{job.maxRetries}
                    </td>
                    <td className="px-4 py-3 text-slate-500">
                      {job.processingDurationMs !== null ? `${job.processingDurationMs} ms` : '—'}
                    </td>
                    <td className="px-4 py-3 text-slate-500">
                      {new Date(job.createdAt).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 px-4 py-3 text-xs">
            <button
              type="button"
              disabled={!continuationToken}
              onClick={() => setContinuationToken(undefined)}
              className="rounded border border-slate-300 dark:border-slate-700 px-3 py-1 disabled:opacity-40"
            >
              First Page
            </button>
            <button
              type="button"
              disabled={!query.data?.continuationToken}
              onClick={() => setContinuationToken(query.data?.continuationToken ?? undefined)}
              className="rounded border border-slate-300 dark:border-slate-700 px-3 py-1 disabled:opacity-40"
            >
              Next Page
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
