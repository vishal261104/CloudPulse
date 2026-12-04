import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { z } from 'zod';
import { PermanentError } from '@cloudpulse/domain';
import { checkCancellationOrAbort } from './errors.js';
import type { IJobProcessor, ProcessorContext, ProcessorResult } from './index.js';

const pdfPayloadSchema = z.object({
  operation: z
    .enum(['extract_text', 'watermark', 'extract_text_and_watermark', 'metadata'])
    .default('extract_text'),
  watermarkText: z.string().min(1).max(80).optional(),
});

export class PdfProcessor implements IJobProcessor {
  readonly jobType = 'PDF_PROCESSING' as const;

  validateInput(payload: Record<string, unknown>, hasInputFile: boolean): void {
    const parsed = pdfPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new PermanentError('Invalid PDF_PROCESSING payload', 'INVALID_PAYLOAD', {
        issues: parsed.error.issues,
      });
    }
    if (!hasInputFile) {
      throw new PermanentError('PDF_PROCESSING requires an input PDF file', 'MISSING_INPUT');
    }
  }

  async process(ctx: ProcessorContext): Promise<ProcessorResult> {
    if (!ctx.inputBuffer || ctx.inputBuffer.byteLength === 0) {
      throw new PermanentError('PDF input buffer is empty', 'MISSING_INPUT');
    }
    const config = pdfPayloadSchema.parse(ctx.job.payload);
    await checkCancellationOrAbort(ctx);

    let pdfDoc: PDFDocument;
    try {
      pdfDoc = await PDFDocument.load(ctx.inputBuffer, { ignoreEncryption: false });
    } catch (err) {
      throw new PermanentError(
        'Failed to parse PDF document (corrupt or encrypted)',
        'INVALID_PDF',
        undefined,
        err,
      );
    }

    const pages = pdfDoc.getPages();
    await ctx.reportProgress(35, `Loaded PDF (${pages.length} page(s))`);

    if (config.operation === 'watermark' || config.operation === 'extract_text_and_watermark') {
      const watermark = config.watermarkText ?? 'CLOUDPULSE PROCESSED';
      const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

      for (let i = 0; i < pages.length; i++) {
        await checkCancellationOrAbort(ctx);
        const page = pages[i]!;
        const { width, height } = page.getSize();
        page.drawText(watermark, {
          x: Math.max(24, width * 0.15),
          y: height * 0.5,
          size: Math.min(42, Math.max(18, width * 0.06)),
          font,
          color: rgb(0.75, 0.15, 0.15),
          opacity: 0.35,
          rotate: degrees(30),
        });
      }

      const savedBytes = await pdfDoc.save();
      const outputBuffer = Buffer.from(savedBytes);
      await ctx.reportProgress(100, 'PDF watermarking complete');

      return {
        outputBuffer,
        outputExtension: 'pdf',
        outputMimeType: 'application/pdf',
        summary: {
          operation: config.operation,
          pageCount: pages.length,
          watermarkText: watermark,
          outputBytes: outputBuffer.byteLength,
        },
      };
    }

    const metadata = {
      operation: config.operation,
      pageCount: pages.length,
      title: pdfDoc.getTitle() ?? null,
      author: pdfDoc.getAuthor() ?? null,
      subject: pdfDoc.getSubject() ?? null,
      creator: pdfDoc.getCreator() ?? null,
      producer: pdfDoc.getProducer() ?? null,
      pages: pages.map((p, idx) => {
        const size = p.getSize();
        return { pageNumber: idx + 1, width: Math.round(size.width), height: Math.round(size.height) };
      }),
    };

    const outputBuffer = Buffer.from(JSON.stringify(metadata, null, 2), 'utf8');
    await ctx.reportProgress(100, 'PDF metadata extraction complete');

    return {
      outputBuffer,
      outputExtension: 'json',
      outputMimeType: 'application/json',
      summary: {
        operation: config.operation,
        pageCount: pages.length,
        outputBytes: outputBuffer.byteLength,
      },
    };
  }
}
