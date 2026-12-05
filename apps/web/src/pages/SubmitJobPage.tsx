import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { UploadCloud, X } from 'lucide-react';
import { extractApiErrorMessage, jobsApi } from '../api/client.ts';
import { ErrorBanner } from '../components/FeedbackStates.tsx';
import { useToast } from '../context/ToastContext.tsx';
import type { JobPriority, JobType } from '../types/api.ts';
import { submitJobFormSchema } from '../validation/schemas.ts';

export function SubmitJobPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [mode, setMode] = useState<'single' | 'batch'>('single');
  const [batchCount, setBatchCount] = useState(3);
  const [jobName, setJobName] = useState('');
  const [jobType, setJobType] = useState<JobType>('PDF_PROCESSING');
  const [priority, setPriority] = useState<JobPriority>('NORMAL');
  const [maxRetries, setMaxRetries] = useState(3);
  const [scheduledAt, setScheduledAt] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(() => `web_${crypto.randomUUID()}`);
  const [file, setFile] = useState<File | null>(null);
  const [batchFiles, setBatchFiles] = useState<File[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);

  const hasUploadedFile = mode === 'single' ? Boolean(file) : batchFiles.length > 0;
  const effectiveBatchCount =
    mode === 'batch' && batchFiles.length > 1 ? batchFiles.length : batchCount;

  // Per-type configuration state
  const [pdfOp, setPdfOp] = useState('extract_text');
  const [watermarkText, setWatermarkText] = useState('CONFIDENTIAL');
  const [imgFormat, setImgFormat] = useState<'webp' | 'jpeg' | 'png'>('webp');
  const [imgQuality, setImgQuality] = useState(75);
  const [imgMaxWidth, setImgMaxWidth] = useState('');
  const [csvOp, setCsvOp] = useState('normalize');
  const [csvInline, setCsvInline] = useState('department,amount\neng,120\nsales,80');
  const [emailRecipients, setEmailRecipients] = useState('alice@example.com, bob@example.com');
  const [emailSubject, setEmailSubject] = useState('CloudPulse Monthly Digest');
  const [emailBody, setEmailBody] = useState('Hello from CloudPulse distributed worker!');
  const [emailFailRate, setEmailFailRate] = useState(0);
  const [txFormat, setTxFormat] = useState<'json' | 'ndjson' | 'csv' | 'txt' | 'base64'>('json');
  const [txInline, setTxInline] = useState('CloudPulse line 1\nCloudPulse line 2');
  const [txUppercase, setTxUppercase] = useState(false);

  const mutation = useMutation({
    mutationFn: async () => {
      let payload: Record<string, unknown> = {};
      if (jobType === 'PDF_PROCESSING') {
        payload = {
          operation: pdfOp,
          ...(pdfOp === 'watermark' || pdfOp === 'extract_text_and_watermark'
            ? { watermarkText }
            : {}),
        };
      } else if (jobType === 'IMAGE_COMPRESSION') {
        payload = {
          format: imgFormat,
          quality: imgQuality,
          ...(imgMaxWidth ? { maxWidth: Number(imgMaxWidth) } : {}),
        };
      } else if (jobType === 'CSV_PROCESSING') {
        payload = {
          operation: csvOp,
          ...(!hasUploadedFile && csvInline ? { inlineCsv: csvInline } : {}),
        };
      } else if (jobType === 'BULK_EMAIL_SIMULATION') {
        const recipients = emailRecipients
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        payload = {
          recipients,
          subject: emailSubject,
          templateBody: emailBody,
          simulateFailureRate: emailFailRate,
        };
      } else if (jobType === 'FILE_TRANSFORMATION') {
        payload = {
          targetFormat: txFormat,
          uppercase: txUppercase,
          trimWhitespace: true,
          ...(!hasUploadedFile && txInline ? { inlineContent: txInline } : {}),
        };
      }

      const isoScheduled = scheduledAt ? new Date(scheduledAt).toISOString() : undefined;

      if (mode === 'batch') {
        const items = Array.from({ length: effectiveBatchCount }, (_, idx) => ({
          jobType,
          jobName: `${jobName.trim()}-${idx + 1}`,
          priority,
          maxRetries,
          ...(isoScheduled ? { scheduledAt: isoScheduled } : {}),
          payload,
        }));

        if (batchFiles.length > 0) {
          const form = new FormData();
          form.append('jobs', JSON.stringify(items));
          for (const batchFile of batchFiles) {
            form.append('files', batchFile);
          }
          const batchRes = await jobsApi.submitBatchMultipart(
            form,
            idempotencyKey || undefined,
          );
          return { batch: batchRes, single: null };
        }

        const batchRes = await jobsApi.submitBatch(items, idempotencyKey || undefined);
        return { batch: batchRes, single: null };
      }

      if (file) {
        const formData = new FormData();
        formData.append('jobType', jobType);
        formData.append('jobName', jobName);
        formData.append('priority', priority);
        formData.append('maxRetries', String(maxRetries));
        if (isoScheduled) formData.append('scheduledAt', isoScheduled);
        formData.append('payload', JSON.stringify(payload));
        formData.append('file', file);
        const singleRes = await jobsApi.submitMultipart(formData, idempotencyKey || undefined);
        return { single: singleRes, batch: null };
      }

      const singleRes = await jobsApi.submitJson(
        {
          jobType,
          jobName,
          priority,
          maxRetries,
          ...(isoScheduled ? { scheduledAt: isoScheduled } : {}),
          payload,
        },
        idempotencyKey || undefined,
      );
      return { single: singleRes, batch: null };
    },
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['jobs'] });
      if (res.batch) {
        pushToast({
          title: `Batch queued (${res.batch.count} jobs)`,
          description: `Dispatched ${res.batch.count} ${jobType} jobs`,
          variant: 'success',
        });
        navigate('/jobs');
        return;
      }
      if (res.single) {
        pushToast({
          title: res.single.idempotentReplay ? 'Idempotent replay returned existing job' : 'Job queued',
          description: `Job ${res.single.job.id} (${res.single.job.status})`,
          variant: 'success',
        });
        navigate(`/jobs/${res.single.job.id}`);
      }
    },
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    const parsed = submitJobFormSchema.safeParse({
      jobName,
      jobType,
      priority,
      maxRetries,
    });
    if (!parsed.success) {
      setValidationError(parsed.error.issues[0]?.message ?? 'Invalid job fields');
      return;
    }

    if ((jobType === 'PDF_PROCESSING' || jobType === 'IMAGE_COMPRESSION') && !hasUploadedFile) {
      setValidationError(`${jobType} requires at least one uploaded file.`);
      return;
    }

    if (mode === 'batch' && batchFiles.length > 20) {
      setValidationError('Batch upload supports at most 20 files per submission.');
      return;
    }

    mutation.mutate();
  };

  return (
    <div className="max-w-3xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Submit Distributed Job
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Jobs are persisted atomically with an outbox event and dispatched asynchronously to worker
            pools.
          </p>
        </div>

        <div className="inline-flex rounded-lg border border-slate-300 dark:border-slate-700 p-0.5 text-xs font-medium">
          <button
            type="button"
            onClick={() => {
              setMode('single');
              setBatchFiles([]);
              setValidationError(null);
            }}
            className={`rounded-md px-3 py-1.5 transition-colors ${
              mode === 'single'
                ? 'bg-cyan-500 text-slate-950 font-semibold'
                : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Single Job
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('batch');
              setFile(null);
              setValidationError(null);
            }}
            className={`rounded-md px-3 py-1.5 transition-colors ${
              mode === 'batch'
                ? 'bg-cyan-500 text-slate-950 font-semibold'
                : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Batch Submit
          </button>
        </div>
      </div>

      {(validationError || mutation.isError) && (
        <ErrorBanner
          message={validationError ?? extractApiErrorMessage(mutation.error)}
        />
      )}

      <form
        onSubmit={handleSubmit}
        className="space-y-6 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-6"
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label htmlFor="job-name" className="block text-xs font-medium text-slate-500 dark:text-slate-300 mb-1.5">
              Job Name
            </label>
            <input
              id="job-name"
              type="text"
              required
              value={jobName}
              onChange={(e) => setJobName(e.target.value)}
              placeholder="e.g., Q4-Financial-Watermark"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3.5 py-2 text-sm focus:border-sky-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="job-type" className="block text-xs font-medium text-slate-500 dark:text-slate-300 mb-1.5">
              Job Type
            </label>
            <select
              id="job-type"
              value={jobType}
              onChange={(e) => {
                setJobType(e.target.value as JobType);
                setFile(null);
                setBatchFiles([]);
                setValidationError(null);
              }}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm focus:border-sky-500 focus:outline-none"
            >
              <option value="PDF_PROCESSING">PDF Processing</option>
              <option value="IMAGE_COMPRESSION">Image Compression</option>
              <option value="CSV_PROCESSING">CSV Processing</option>
              <option value="BULK_EMAIL_SIMULATION">Bulk Email Simulation</option>
              <option value="FILE_TRANSFORMATION">File Transformation</option>
            </select>
          </div>

          {mode === 'batch' && (
            <div className="sm:col-span-2">
              <label htmlFor="batch-count" className="block text-xs font-medium text-slate-500 dark:text-slate-300 mb-1.5">
                {batchFiles.length > 1
                  ? `Batch Size (${batchFiles.length} uploaded files — 1 job per file)`
                  : batchFiles.length === 1
                    ? `Batch Size (2–20 jobs sharing ${batchFiles[0]!.name})`
                    : 'Batch Size (2–20 identical template jobs)'}
              </label>
              <input
                id="batch-count"
                type="number"
                min={2}
                max={20}
                disabled={batchFiles.length > 1}
                value={effectiveBatchCount}
                onChange={(e) => setBatchCount(Math.min(20, Math.max(2, Number(e.target.value) || 2)))}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3.5 py-2 text-sm focus:border-sky-500 focus:outline-none disabled:opacity-60"
              />
            </div>
          )}

          <div>
            <label htmlFor="job-priority" className="block text-xs font-medium text-slate-500 dark:text-slate-300 mb-1.5">
              Priority Queue
            </label>
            <select
              id="job-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value as JobPriority)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm focus:border-sky-500 focus:outline-none"
            >
              <option value="HIGH">HIGH (sub-high)</option>
              <option value="NORMAL">NORMAL (sub-normal)</option>
              <option value="LOW">LOW (sub-low)</option>
            </select>
          </div>

          <div>
            <label htmlFor="job-scheduled" className="block text-xs font-medium text-slate-500 dark:text-slate-300 mb-1.5">
              Schedule At (Optional future time)
            </label>
            <input
              id="job-scheduled"
              type="datetime-local"
              value={scheduledAt}
              onChange={(e) => setScheduledAt(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3.5 py-2 text-sm focus:border-sky-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="job-retries" className="block text-xs font-medium text-slate-500 dark:text-slate-300 mb-1.5">
              Max Retries (0-10)
            </label>
            <input
              id="job-retries"
              type="number"
              min={0}
              max={10}
              value={maxRetries}
              onChange={(e) => setMaxRetries(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3.5 py-2 text-sm focus:border-sky-500 focus:outline-none"
            />
          </div>
        </div>

        {/* Dynamic Processor Options */}
        <div className="border-t border-slate-200 dark:border-slate-800 pt-5 space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            {jobType} Configuration
          </h2>

          {jobType === 'PDF_PROCESSING' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium mb-1">Operation</label>
                <select
                  value={pdfOp}
                  onChange={(e) => setPdfOp(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                >
                  <option value="extract_text">Extract Metadata</option>
                  <option value="watermark">Apply Watermark</option>
                  <option value="extract_text_and_watermark">Extract + Watermark</option>
                </select>
              </div>
              {(pdfOp === 'watermark' || pdfOp === 'extract_text_and_watermark') && (
                <div>
                  <label className="block text-xs font-medium mb-1">Watermark Text</label>
                  <input
                    type="text"
                    value={watermarkText}
                    onChange={(e) => setWatermarkText(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
                  />
                </div>
              )}
            </div>
          )}

          {jobType === 'IMAGE_COMPRESSION' && (
            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label className="block text-xs font-medium mb-1">Output Format</label>
                <select
                  value={imgFormat}
                  onChange={(e) => setImgFormat(e.target.value as 'webp' | 'jpeg' | 'png')}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                >
                  <option value="webp">WebP</option>
                  <option value="jpeg">JPEG</option>
                  <option value="png">PNG</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Quality ({imgQuality})</label>
                <input
                  type="range"
                  min={10}
                  max={100}
                  value={imgQuality}
                  onChange={(e) => setImgQuality(Number(e.target.value))}
                  className="w-full mt-2"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Max Width (px)</label>
                <input
                  type="number"
                  placeholder="Optional"
                  value={imgMaxWidth}
                  onChange={(e) => setImgMaxWidth(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
                />
              </div>
            </div>
          )}

          {jobType === 'CSV_PROCESSING' && (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium mb-1">CSV Operation</label>
                <select
                  value={csvOp}
                  onChange={(e) => setCsvOp(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                >
                  <option value="normalize">Normalize</option>
                  <option value="aggregate">Aggregate</option>
                  <option value="deduplicate">Deduplicate</option>
                  <option value="validate">Validate</option>
                </select>
              </div>
              {!hasUploadedFile && (
                <div>
                  <label className="block text-xs font-medium mb-1">
                    Inline CSV (if no file uploaded)
                  </label>
                  <textarea
                    rows={4}
                    value={csvInline}
                    onChange={(e) => setCsvInline(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-xs font-mono"
                  />
                </div>
              )}
            </div>
          )}

          {jobType === 'BULK_EMAIL_SIMULATION' && (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium mb-1">
                  Recipients (comma or newline separated)
                </label>
                <input
                  type="text"
                  value={emailRecipients}
                  onChange={(e) => setEmailRecipients(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium mb-1">Subject</label>
                  <input
                    type="text"
                    value={emailSubject}
                    onChange={(e) => setEmailSubject(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">
                    Simulated Failure Rate (0.0 - 1.0)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    max={1}
                    value={emailFailRate}
                    onChange={(e) => setEmailFailRate(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Template Body</label>
                <textarea
                  rows={3}
                  value={emailBody}
                  onChange={(e) => setEmailBody(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
                />
              </div>
            </div>
          )}

          {jobType === 'FILE_TRANSFORMATION' && (
            <div className="space-y-3">
              <div className="flex items-center gap-6">
                <div className="flex-1">
                  <label className="block text-xs font-medium mb-1">Target Format</label>
                  <select
                    value={txFormat}
                    onChange={(e) =>
                      setTxFormat(e.target.value as 'json' | 'ndjson' | 'csv' | 'txt' | 'base64')
                    }
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                  >
                    <option value="json">JSON</option>
                    <option value="ndjson">NDJSON</option>
                    <option value="csv">CSV</option>
                    <option value="txt">Plain Text</option>
                    <option value="base64">Base64</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 text-xs pt-5">
                  <input
                    type="checkbox"
                    checked={txUppercase}
                    onChange={(e) => setTxUppercase(e.target.checked)}
                  />
                  Uppercase text
                </label>
              </div>
              {!hasUploadedFile && (
                <div>
                  <label className="block text-xs font-medium mb-1">
                    Inline Content (if no file uploaded)
                  </label>
                  <textarea
                    rows={3}
                    value={txInline}
                    onChange={(e) => setTxInline(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-xs font-mono"
                  />
                </div>
              )}
            </div>
          )}

          {jobType !== 'BULK_EMAIL_SIMULATION' && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium">
                  {mode === 'batch' ? 'Input File(s)' : 'Input File'}{' '}
                  {jobType === 'PDF_PROCESSING' || jobType === 'IMAGE_COMPRESSION'
                    ? '(Required)'
                    : mode === 'batch'
                      ? '(Optional — upload 1 shared file or 2–20 files)'
                      : '(Optional)'}
                </label>
                {hasUploadedFile && (
                  <button
                    type="button"
                    onClick={() => {
                      setFile(null);
                      setBatchFiles([]);
                    }}
                    className="text-xs text-slate-500 hover:text-rose-500"
                  >
                    Clear {mode === 'batch' && batchFiles.length > 1 ? 'all' : 'file'}
                  </button>
                )}
              </div>
              <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-5 hover:border-sky-500">
                <UploadCloud className="h-6 w-6 text-sky-400 mb-1.5" />
                <span className="text-xs font-medium text-center">
                  {mode === 'single'
                    ? file
                      ? `${file.name} (${Math.round(file.size / 1024)} KB)`
                      : 'Click to attach file'
                    : batchFiles.length > 0
                      ? `${batchFiles.length} file${batchFiles.length > 1 ? 's' : ''} attached — click to replace`
                      : 'Click to attach 1 shared file or multiple files (up to 20)'}
                </span>
                {mode === 'batch' ? (
                  <input
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const selected = Array.from(e.target.files ?? []);
                      setBatchFiles(selected);
                      setValidationError(null);
                    }}
                  />
                ) : (
                  <input
                    type="file"
                    className="hidden"
                    onChange={(e) => {
                      setFile(e.target.files?.[0] ?? null);
                      setValidationError(null);
                    }}
                  />
                )}
              </label>

              {mode === 'batch' && batchFiles.length > 0 && (
                <ul className="mt-2.5 flex flex-wrap gap-2">
                  {batchFiles.map((f, idx) => (
                    <li
                      key={`${f.name}-${idx}`}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-2.5 py-1 text-xs"
                    >
                      <span className="max-w-[200px] truncate">{f.name}</span>
                      <span className="text-slate-400">({Math.max(1, Math.round(f.size / 1024))} KB)</span>
                      <button
                        type="button"
                        aria-label={`Remove ${f.name}`}
                        onClick={() => setBatchFiles((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-slate-400 hover:text-rose-500"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Idempotency Key */}
        <div className="border-t border-slate-200 dark:border-slate-800 pt-4 flex flex-wrap items-end gap-3">
          <div className="flex-1 min-w-[220px]">
            <label htmlFor="idem-key" className="block text-xs font-medium text-slate-500 mb-1">
              Idempotency-Key Header
            </label>
            <input
              id="idem-key"
              type="text"
              value={idempotencyKey}
              onChange={(e) => setIdempotencyKey(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-1.5 text-xs font-mono"
            />
          </div>
          <button
            type="button"
            onClick={() => setIdempotencyKey(`web_${crypto.randomUUID()}`)}
            className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            New Key
          </button>
        </div>

        <div className="flex justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={() => navigate('/jobs')}
            className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 text-sm font-medium"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={mutation.isPending}
            className="rounded-lg bg-cyan-400 px-5 py-2 text-sm font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50"
          >
            {mutation.isPending
              ? 'Submitting...'
              : mode === 'batch'
                ? `Submit Batch (${effectiveBatchCount} Jobs)`
                : 'Submit Job'}
          </button>
        </div>
      </form>
    </div>
  );
}
