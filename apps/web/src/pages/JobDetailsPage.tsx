import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Download, RotateCcw, XCircle } from 'lucide-react';
import { extractApiErrorMessage, jobsApi } from '../api/client.ts';
import { ErrorBanner, LoadingSkeleton } from '../components/FeedbackStates.tsx';
import { JobStatusBadge, PriorityBadge } from '../components/StatusBadge.tsx';
import { useToast } from '../context/ToastContext.tsx';

export function JobDetailsPage() {
  const { id = '' } = useParams();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const jobQuery = useQuery({
    queryKey: ['job', id],
    queryFn: () => jobsApi.get(id),
    refetchInterval: (q) => {
      const s = q.state.data?.status;
      return s === 'QUEUED' || s === 'SCHEDULED' || s === 'PROCESSING' || s === 'RETRYING'
        ? 4000
        : false;
    },
  });

  const historyQuery = useQuery({
    queryKey: ['job-history', id],
    queryFn: () => jobsApi.history(id),
  });

  const cancelMutation = useMutation({
    mutationFn: () => jobsApi.cancel(id),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ['job', id] });
      queryClient.invalidateQueries({ queryKey: ['job-history', id] });
      queryClient.invalidateQueries({ queryKey: ['jobs'] });
      pushToast({
        title:
          updated.status === 'PROCESSING'
            ? 'Cooperative cancellation requested'
            : 'Job cancelled',
        variant: 'info',
      });
    },
    onError: (err) => pushToast({ title: 'Cancel failed', description: extractApiErrorMessage(err), variant: 'error' }),
  });

  const retryMutation = useMutation({
    mutationFn: () => jobsApi.retry(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['job', id] });
      queryClient.invalidateQueries({ queryKey: ['job-history', id] });
      queryClient.invalidateQueries({ queryKey: ['jobs'] });
      pushToast({ title: 'Manual retry queued', variant: 'success' });
    },
    onError: (err) => pushToast({ title: 'Retry failed', description: extractApiErrorMessage(err), variant: 'error' }),
  });

  const handleDownloadOutput = async () => {
    try {
      const { downloadUrl } = await jobsApi.getOutputUrl(id);
      const blob = await jobsApi.downloadBlobFromUrl(downloadUrl);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = jobQuery.data?.outputFile?.originalName ?? `job_${id}_output`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      pushToast({ title: 'Output download started', variant: 'success' });
    } catch (err) {
      pushToast({
        title: 'Download failed',
        description: extractApiErrorMessage(err),
        variant: 'error',
      });
    }
  };

  if (jobQuery.isLoading) return <LoadingSkeleton rows={6} />;
  if (jobQuery.isError) {
    return (
      <ErrorBanner
        message={extractApiErrorMessage(jobQuery.error)}
        onRetry={() => jobQuery.refetch()}
      />
    );
  }

  const job = jobQuery.data!;
  const canCancel =
    job.status === 'QUEUED' ||
    job.status === 'SCHEDULED' ||
    job.status === 'RETRYING' ||
    (job.status === 'PROCESSING' && !job.cancellationRequested);
  const canRetry = job.status === 'FAILED' || job.status === 'DEAD_LETTERED';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <Link
            to="/jobs"
            className="inline-flex items-center gap-1.5 text-xs text-slate-500 hover:text-sky-400"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to All Jobs
          </Link>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold text-slate-900 dark:text-white">{job.jobName}</h1>
            <JobStatusBadge status={job.status} />
            <PriorityBadge priority={job.priority} />
          </div>
          <p className="text-xs font-mono text-slate-500">
            {job.id} · correlationId: {job.correlationId}
          </p>
        </div>

        <div className="flex flex-wrap gap-2.5">
          {job.status === 'COMPLETED' && job.outputFile && (
            <button
              type="button"
              onClick={handleDownloadOutput}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
            >
              <Download className="h-4 w-4" />
              Download Output
            </button>
          )}
          {canCancel && (
            <button
              type="button"
              disabled={cancelMutation.isPending}
              onClick={() => cancelMutation.mutate()}
              className="inline-flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-400 hover:bg-rose-500/20"
            >
              <XCircle className="h-4 w-4" />
              {job.status === 'PROCESSING' ? 'Request Cancellation' : 'Cancel Job'}
            </button>
          )}
          {canRetry && (
            <button
              type="button"
              disabled={retryMutation.isPending}
              onClick={() => retryMutation.mutate()}
              className="inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400"
            >
              <RotateCcw className="h-4 w-4" />
              Retry Job
            </button>
          )}
        </div>
      </div>

      {/* Metadata Grid */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5 text-xs">
        <div>
          <span className="text-slate-500">Job Type</span>
          <p className="mt-1 font-medium">{job.jobType}</p>
        </div>
        <div>
          <span className="text-slate-500">Retries / Dispatch Seq</span>
          <p className="mt-1 font-medium">
            {job.retryCount}/{job.maxRetries} · seq {job.dispatchSeq}
          </p>
        </div>
        <div>
          <span className="text-slate-500">Worker &amp; Lease Epoch</span>
          <p className="mt-1 font-mono">
            {job.workerId ?? 'Unassigned'} (epoch {job.activeLeaseEpoch})
          </p>
        </div>
        <div>
          <span className="text-slate-500">Processing Duration</span>
          <p className="mt-1 font-medium">
            {job.processingDurationMs !== null ? `${job.processingDurationMs} ms` : '—'}
          </p>
        </div>
        <div>
          <span className="text-slate-500">Input File</span>
          <p className="mt-1 font-mono truncate">
            {job.inputFile ? `${job.inputFile.originalName} (${job.inputFile.sizeBytes} B)` : 'Inline / None'}
          </p>
        </div>
        <div>
          <span className="text-slate-500">Output File</span>
          <p className="mt-1 font-mono truncate">
            {job.outputFile ? `${job.outputFile.blobPath} (${job.outputFile.sizeBytes} B)` : '—'}
          </p>
        </div>
        <div>
          <span className="text-slate-500">Idempotency Key</span>
          <p className="mt-1 font-mono truncate">{job.idempotencyKey}</p>
        </div>
        <div>
          <span className="text-slate-500">Created At</span>
          <p className="mt-1">{new Date(job.createdAt).toLocaleString()}</p>
        </div>
      </div>

      {job.error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs space-y-1">
          <p className="font-semibold text-rose-400">
            Error: {job.error.code} ({job.error.isTransient ? 'Transient' : 'Permanent'})
          </p>
          <p className="text-rose-200">{job.error.message}</p>
          <p className="text-slate-400">
            Attempt {job.error.attempt} · {new Date(job.error.failedAt).toLocaleString()}
          </p>
        </div>
      )}

      {/* Execution Timeline */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white mb-4">
          Execution Timeline
        </h2>
        {historyQuery.isLoading ? (
          <LoadingSkeleton rows={3} />
        ) : (
          <ol className="space-y-3 border-l-2 border-slate-200 dark:border-slate-800 pl-4">
            {(historyQuery.data ?? []).map((evt) => (
              <li key={evt.id} className="relative text-xs">
                <span className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full bg-sky-400 ring-4 ring-white dark:ring-slate-900" />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    #{evt.sequence} · {evt.eventType}
                    {evt.toStatus ? ` → ${evt.toStatus}` : ''}
                  </span>
                  <span className="text-slate-500">{new Date(evt.timestamp).toLocaleString()}</span>
                </div>
                <p className="mt-0.5 text-slate-600 dark:text-slate-400">{evt.message}</p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
