import { z } from 'zod';
import { PermanentError } from '@cloudpulse/domain';
import { checkCancellationOrAbort } from './errors.js';
import type { IJobProcessor, ProcessorContext, ProcessorResult } from './index.js';

const csvPayloadSchema = z.object({
  operation: z.enum(['normalize', 'aggregate', 'deduplicate', 'validate']).default('normalize'),
  groupByColumn: z.string().optional(),
  numericColumn: z.string().optional(),
  delimiter: z.enum([',', ';', '\t']).default(','),
  inlineCsv: z.string().optional(),
});

function parseCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

export class CsvProcessor implements IJobProcessor {
  readonly jobType = 'CSV_PROCESSING' as const;

  validateInput(payload: Record<string, unknown>, hasInputFile: boolean): void {
    const parsed = csvPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new PermanentError('Invalid CSV_PROCESSING payload', 'INVALID_PAYLOAD', {
        issues: parsed.error.issues,
      });
    }
    if (!hasInputFile && !parsed.data.inlineCsv) {
      throw new PermanentError('CSV_PROCESSING requires an input file or inlineCsv', 'MISSING_INPUT');
    }
  }

  async process(ctx: ProcessorContext): Promise<ProcessorResult> {
    const config = csvPayloadSchema.parse(ctx.job.payload);
    const rawCsv = ctx.inputBuffer ? ctx.inputBuffer.toString('utf8') : config.inlineCsv ?? '';
    const lines = rawCsv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length < 2) {
      throw new PermanentError(
        'CSV input must contain a header row and at least one data row',
        'INVALID_CSV',
      );
    }

    const headers = parseCsvLine(lines[0]!, config.delimiter);
    if (headers.length === 0 || headers.some((h) => h.length === 0)) {
      throw new PermanentError('CSV header contains empty column names', 'INVALID_CSV_HEADER');
    }

    const rows: Record<string, string>[] = [];
    const totalRows = lines.length - 1;
    const chunkSize = 100;

    for (let i = 1; i < lines.length; i++) {
      if ((i - 1) % chunkSize === 0) {
        await checkCancellationOrAbort(ctx);
        const pct = Math.min(80, Math.round(((i - 1) / totalRows) * 80));
        await ctx.reportProgress(pct, `Parsing CSV row ${i}/${totalRows}`);
      }

      const cells = parseCsvLine(lines[i]!, config.delimiter);
      if (cells.length !== headers.length) {
        if (config.operation === 'validate') {
          throw new PermanentError(
            `CSV row ${i + 1} column count (${cells.length}) does not match header (${headers.length})`,
            'CSV_VALIDATION_FAILED',
          );
        }
        continue;
      }

      const row: Record<string, string> = {};
      for (let c = 0; c < headers.length; c++) {
        row[headers[c]!] = cells[c]!;
      }
      rows.push(row);
    }

    await checkCancellationOrAbort(ctx);

    let outputData: unknown;
    if (config.operation === 'deduplicate') {
      const seen = new Set<string>();
      const unique: Record<string, string>[] = [];
      for (const r of rows) {
        const key = JSON.stringify(r);
        if (!seen.has(key)) {
          seen.add(key);
          unique.push(r);
        }
      }
      outputData = { operation: 'deduplicate', originalRows: rows.length, uniqueRows: unique.length, rows: unique };
    } else if (config.operation === 'aggregate') {
      const groupCol = config.groupByColumn ?? headers[0]!;
      const numCol = config.numericColumn;
      const groups = new Map<string, { count: number; sum: number }>();

      for (const r of rows) {
        const key = r[groupCol] ?? 'UNKNOWN';
        const entry = groups.get(key) ?? { count: 0, sum: 0 };
        entry.count += 1;
        if (numCol && r[numCol] !== undefined) {
          const val = Number(r[numCol]);
          if (!Number.isNaN(val)) entry.sum += val;
        }
        groups.set(key, entry);
      }

      outputData = {
        operation: 'aggregate',
        groupByColumn: groupCol,
        numericColumn: numCol ?? null,
        groups: Array.from(groups.entries()).map(([group, stats]) => ({
          group,
          count: stats.count,
          sum: stats.sum,
          avg: stats.count > 0 ? Number((stats.sum / stats.count).toFixed(4)) : 0,
        })),
      };
    } else if (config.operation === 'validate') {
      outputData = { operation: 'validate', valid: true, headers, rowCount: rows.length };
    } else {
      const normalized = rows.map((r) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(r)) {
          out[k.toLowerCase().replace(/\s+/g, '_')] = v.trim();
        }
        return out;
      });
      outputData = { operation: 'normalize', rowCount: normalized.length, rows: normalized };
    }

    await ctx.reportProgress(100, 'CSV processing complete');
    const outputBuffer = Buffer.from(JSON.stringify(outputData, null, 2), 'utf8');

    return {
      outputBuffer,
      outputExtension: 'json',
      outputMimeType: 'application/json',
      summary: {
        operation: config.operation,
        inputRows: totalRows,
        processedRows: rows.length,
        outputBytes: outputBuffer.byteLength,
      },
    };
  }
}
