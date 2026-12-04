import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { PermanentError, type JobEntity } from '@cloudpulse/domain';
import {
  JobCancelledError,
  createDefaultProcessorRegistry,
  type ProcessorContext,
} from '../src/index.js';

function makeJob(jobType: JobEntity['jobType'], payload: Record<string, unknown>): JobEntity {
  const now = new Date().toISOString();
  return {
    id: 'job_proc_1',
    userId: 'ten_1',
    docType: 'JOB',
    jobType,
    jobName: 'Processor Unit Test',
    status: 'PROCESSING',
    priority: 'NORMAL',
    payload,
    inputFile: null,
    outputFile: null,
    scheduledAt: null,
    scheduledSequenceNumber: null,
    startedAt: now,
    completedAt: null,
    queueWaitMs: 10,
    processingDurationMs: null,
    retryCount: 0,
    maxRetries: 3,
    dispatchSeq: 1,
    activeLeaseEpoch: 1,
    executionId: 'exe_1',
    workerId: 'w_1',
    cancellationRequested: false,
    idempotencyKey: 'idem',
    correlationId: 'corr',
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeCtx(
  job: JobEntity,
  inputBuffer: Buffer | null,
  isCancelled = false,
): ProcessorContext {
  return {
    job,
    inputBuffer,
    signal: new AbortController().signal,
    reportProgress: async () => {},
    isCancellationRequested: async () => isCancelled,
  };
}

describe('All 5 Job Processors', () => {
  const registry = createDefaultProcessorRegistry();

  it('registers all 5 supported job types', () => {
    expect(registry.listSupportedJobTypes()).toEqual([
      'PDF_PROCESSING',
      'IMAGE_COMPRESSION',
      'CSV_PROCESSING',
      'BULK_EMAIL_SIMULATION',
      'FILE_TRANSFORMATION',
    ]);
  });

  it('processes PDF_PROCESSING watermark and metadata extraction, rejecting corrupt PDFs', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 400]);
    doc.setTitle('CloudPulse Test');
    const pdfBuf = Buffer.from(await doc.save());

    const proc = registry.get('PDF_PROCESSING');
    const wmRes = await proc.process(
      makeCtx(makeJob('PDF_PROCESSING', { operation: 'watermark', watermarkText: 'DRAFT' }), pdfBuf),
    );
    expect(wmRes.outputExtension).toBe('pdf');
    expect(wmRes.outputBuffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    const metaRes = await proc.process(
      makeCtx(makeJob('PDF_PROCESSING', { operation: 'metadata' }), pdfBuf),
    );
    const metaJson = JSON.parse(metaRes.outputBuffer.toString('utf8'));
    expect(metaJson.title).toBe('CloudPulse Test');
    expect(metaJson.pageCount).toBe(1);

    await expect(
      proc.process(makeCtx(makeJob('PDF_PROCESSING', { operation: 'metadata' }), Buffer.from('bad'))),
    ).rejects.toThrow(PermanentError);
  });

  it('compresses IMAGE_COMPRESSION to webp and rejects corrupt images', async () => {
    const pngBuf = await sharp({
      create: { width: 120, height: 120, channels: 3, background: { r: 30, g: 144, b: 255 } },
    })
      .png()
      .toBuffer();

    const proc = registry.get('IMAGE_COMPRESSION');
    const res = await proc.process(
      makeCtx(makeJob('IMAGE_COMPRESSION', { format: 'webp', quality: 75, maxWidth: 64 }), pngBuf),
    );
    expect(res.outputExtension).toBe('webp');
    expect(res.outputMimeType).toBe('image/webp');
    expect(res.outputBuffer.byteLength).toBeGreaterThan(0);

    await expect(
      proc.process(makeCtx(makeJob('IMAGE_COMPRESSION', { format: 'webp' }), Buffer.from('not-img'))),
    ).rejects.toThrow(PermanentError);
  });

  it('aggregates and deduplicates CSV_PROCESSING and honors cooperative cancellation', async () => {
    const proc = registry.get('CSV_PROCESSING');
    const csv = 'dept,amount\neng,100\neng,200\nsales,50\n';
    const aggRes = await proc.process(
      makeCtx(
        makeJob('CSV_PROCESSING', {
          operation: 'aggregate',
          groupByColumn: 'dept',
          numericColumn: 'amount',
          inlineCsv: csv,
        }),
        null,
      ),
    );
    const parsed = JSON.parse(aggRes.outputBuffer.toString('utf8'));
    expect(parsed.groups).toEqual([
      { group: 'eng', count: 2, sum: 300, avg: 150 },
      { group: 'sales', count: 1, sum: 50, avg: 50 },
    ]);

    await expect(
      proc.process(
        makeCtx(
          makeJob('CSV_PROCESSING', { operation: 'normalize', inlineCsv: csv }),
          null,
          true,
        ),
      ),
    ).rejects.toThrow(JobCancelledError);
  });

  it('simulates BULK_EMAIL_SIMULATION delivery ledger', async () => {
    const proc = registry.get('BULK_EMAIL_SIMULATION');
    const res = await proc.process(
      makeCtx(
        makeJob('BULK_EMAIL_SIMULATION', {
          recipients: ['a@example.com', 'b@example.com'],
          subject: 'Hello',
          templateBody: 'Welcome',
        }),
        null,
      ),
    );
    const ledger = JSON.parse(res.outputBuffer.toString('utf8'));
    expect(ledger.deliveredCount).toBe(2);
    expect(ledger.simulated).toBe(true);
  });

  it('transforms text in FILE_TRANSFORMATION to ndjson', async () => {
    const proc = registry.get('FILE_TRANSFORMATION');
    const res = await proc.process(
      makeCtx(
        makeJob('FILE_TRANSFORMATION', {
          targetFormat: 'ndjson',
          uppercase: true,
          trimWhitespace: true,
          inlineContent: ' hello \n world ',
        }),
        null,
      ),
    );
    const lines = res.outputBuffer.toString('utf8').split('\n').map((l) => JSON.parse(l));
    expect(lines).toEqual([
      { index: 0, line: 'HELLO' },
      { index: 1, line: 'WORLD' },
    ]);
  });
});
