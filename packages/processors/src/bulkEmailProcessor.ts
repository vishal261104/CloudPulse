import { z } from 'zod';
import { PermanentError, TransientError } from '@cloudpulse/domain';
import { checkCancellationOrAbort } from './errors.js';
import type { IJobProcessor, ProcessorContext, ProcessorResult } from './index.js';

const bulkEmailSchema = z.object({
  recipients: z.array(z.string().email()).min(1).max(500),
  subject: z.string().min(1).max(200),
  templateBody: z.string().min(1).max(10_000),
  simulateFailureRate: z.coerce.number().min(0).max(1).default(0),
});

export class BulkEmailSimulationProcessor implements IJobProcessor {
  readonly jobType = 'BULK_EMAIL_SIMULATION' as const;

  validateInput(payload: Record<string, unknown>, _hasInputFile: boolean): void {
    const parsed = bulkEmailSchema.safeParse(payload);
    if (!parsed.success) {
      throw new PermanentError('Invalid BULK_EMAIL_SIMULATION payload', 'INVALID_PAYLOAD', {
        issues: parsed.error.issues,
      });
    }
  }

  async process(ctx: ProcessorContext): Promise<ProcessorResult> {
    const config = bulkEmailSchema.parse(ctx.job.payload);
    const batchSize = 25;
    const deliveries: Array<{
      recipient: string;
      status: 'DELIVERED_SIMULATED';
      messageId: string;
      sentAt: string;
    }> = [];

    for (let i = 0; i < config.recipients.length; i += batchSize) {
      await checkCancellationOrAbort(ctx);

      if (config.simulateFailureRate > 0 && Math.random() < config.simulateFailureRate) {
        throw new TransientError(
          'Simulated SMTP gateway 421 throttling during bulk email batch',
          'SMTP_THROTTLED',
          { batchStart: i },
        );
      }

      const batch = config.recipients.slice(i, i + batchSize);
      for (let j = 0; j < batch.length; j++) {
        const recipient = batch[j]!;
        deliveries.push({
          recipient,
          status: 'DELIVERED_SIMULATED',
          messageId: `sim_${ctx.job.id}_${i + j}`,
          sentAt: new Date().toISOString(),
        });
      }

      const pct = Math.min(95, Math.round((deliveries.length / config.recipients.length) * 95));
      await ctx.reportProgress(
        pct,
        `Simulated delivery for ${deliveries.length}/${config.recipients.length} recipients`,
      );
    }

    await ctx.reportProgress(100, 'Bulk email simulation complete');

    const ledger = {
      jobId: ctx.job.id,
      subject: config.subject,
      totalRecipients: config.recipients.length,
      deliveredCount: deliveries.length,
      simulated: true,
      deliveries,
    };
    const outputBuffer = Buffer.from(JSON.stringify(ledger, null, 2), 'utf8');

    return {
      outputBuffer,
      outputExtension: 'json',
      outputMimeType: 'application/json',
      summary: {
        totalRecipients: config.recipients.length,
        deliveredCount: deliveries.length,
        outputBytes: outputBuffer.byteLength,
      },
    };
  }
}
