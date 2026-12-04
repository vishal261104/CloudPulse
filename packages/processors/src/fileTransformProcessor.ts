import { z } from 'zod';
import { PermanentError } from '@cloudpulse/domain';
import { checkCancellationOrAbort } from './errors.js';
import type { IJobProcessor, ProcessorContext, ProcessorResult } from './index.js';

const fileTransformSchema = z.object({
  targetFormat: z.enum(['json', 'ndjson', 'csv', 'txt', 'base64']).default('json'),
  uppercase: z.boolean().optional(),
  trimWhitespace: z.boolean().optional(),
  inlineContent: z.string().optional(),
});

export class FileTransformProcessor implements IJobProcessor {
  readonly jobType = 'FILE_TRANSFORMATION' as const;

  validateInput(payload: Record<string, unknown>, hasInputFile: boolean): void {
    const parsed = fileTransformSchema.safeParse(payload);
    if (!parsed.success) {
      throw new PermanentError('Invalid FILE_TRANSFORMATION payload', 'INVALID_PAYLOAD', {
        issues: parsed.error.issues,
      });
    }
    if (!hasInputFile && typeof parsed.data.inlineContent !== 'string') {
      throw new PermanentError(
        'FILE_TRANSFORMATION requires an input file or inlineContent',
        'MISSING_INPUT',
      );
    }
  }

  async process(ctx: ProcessorContext): Promise<ProcessorResult> {
    const config = fileTransformSchema.parse(ctx.job.payload);
    await checkCancellationOrAbort(ctx);

    let text = ctx.inputBuffer ? ctx.inputBuffer.toString('utf8') : config.inlineContent ?? '';
    if (config.trimWhitespace) {
      text = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .join('\n')
        .trim();
    }
    if (config.uppercase) {
      text = text.toUpperCase();
    }

    await ctx.reportProgress(50, `Transforming content to ${config.targetFormat}`);
    await checkCancellationOrAbort(ctx);

    let outputBuffer: Buffer;
    let outputExtension: string = config.targetFormat;
    let outputMimeType = 'text/plain';

    const lines = text.split(/\r?\n/).filter((l) => l.length > 0);

    switch (config.targetFormat) {
      case 'json': {
        outputBuffer = Buffer.from(JSON.stringify({ lineCount: lines.length, lines }, null, 2), 'utf8');
        outputMimeType = 'application/json';
        break;
      }
      case 'ndjson': {
        const ndjson = lines.map((line, index) => JSON.stringify({ index, line })).join('\n');
        outputBuffer = Buffer.from(ndjson, 'utf8');
        outputMimeType = 'application/x-ndjson';
        break;
      }
      case 'csv': {
        const csv = ['index,line', ...lines.map((l, i) => `${i},"${l.replace(/"/g, '""')}"`)].join('\n');
        outputBuffer = Buffer.from(csv, 'utf8');
        outputMimeType = 'text/csv';
        break;
      }
      case 'base64': {
        outputBuffer = Buffer.from(Buffer.from(text, 'utf8').toString('base64'), 'utf8');
        outputExtension = 'b64.txt';
        outputMimeType = 'text/plain';
        break;
      }
      case 'txt':
      default: {
        outputBuffer = Buffer.from(text, 'utf8');
        outputExtension = 'txt';
        outputMimeType = 'text/plain';
        break;
      }
    }

    await ctx.reportProgress(100, 'File transformation complete');

    return {
      outputBuffer,
      outputExtension,
      outputMimeType,
      summary: {
        targetFormat: config.targetFormat,
        lineCount: lines.length,
        outputBytes: outputBuffer.byteLength,
      },
    };
  }
}
