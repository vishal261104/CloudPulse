import sharp, { type Metadata } from 'sharp';
import { z } from 'zod';
import { PermanentError } from '@azureflow/domain';
import { checkCancellationOrAbort } from './errors.js';
import type { IJobProcessor, ProcessorContext, ProcessorResult } from './index.js';

const imagePayloadSchema = z.object({
  quality: z.coerce.number().int().min(10).max(100).default(75),
  format: z.enum(['webp', 'jpeg', 'png']).default('webp'),
  maxWidth: z.coerce.number().int().min(64).max(4096).optional(),
});

export class ImageCompressionProcessor implements IJobProcessor {
  readonly jobType = 'IMAGE_COMPRESSION' as const;

  validateInput(payload: Record<string, unknown>, hasInputFile: boolean): void {
    const parsed = imagePayloadSchema.safeParse(payload);
    if (!parsed.success) {
      throw new PermanentError('Invalid IMAGE_COMPRESSION payload', 'INVALID_PAYLOAD', {
        issues: parsed.error.issues,
      });
    }
    if (!hasInputFile) {
      throw new PermanentError('IMAGE_COMPRESSION requires an input image file', 'MISSING_INPUT');
    }
  }

  async process(ctx: ProcessorContext): Promise<ProcessorResult> {
    if (!ctx.inputBuffer || ctx.inputBuffer.byteLength === 0) {
      throw new PermanentError('Image input buffer is empty', 'MISSING_INPUT');
    }
    const config = imagePayloadSchema.parse(ctx.job.payload);
    await checkCancellationOrAbort(ctx);

    let pipeline = sharp(ctx.inputBuffer);
    let meta: Metadata;
    try {
      meta = await pipeline.metadata();
    } catch (err) {
      throw new PermanentError('Corrupt or unsupported image file', 'INVALID_IMAGE', undefined, err);
    }

    await ctx.reportProgress(30, `Loaded ${meta.format ?? 'image'} (${meta.width}x${meta.height})`);
    await checkCancellationOrAbort(ctx);

    if (config.maxWidth && meta.width && meta.width > config.maxWidth) {
      pipeline = pipeline.resize({ width: config.maxWidth, withoutEnlargement: true });
    }

    let mimeType = 'image/webp';
    if (config.format === 'jpeg') {
      pipeline = pipeline.jpeg({ quality: config.quality, mozjpeg: true });
      mimeType = 'image/jpeg';
    } else if (config.format === 'png') {
      pipeline = pipeline.png({ quality: config.quality, compressionLevel: 9 });
      mimeType = 'image/png';
    } else {
      pipeline = pipeline.webp({ quality: config.quality });
      mimeType = 'image/webp';
    }

    const outputBuffer = await pipeline.toBuffer();
    await ctx.reportProgress(100, 'Image compression complete');

    return {
      outputBuffer,
      outputExtension: config.format,
      outputMimeType: mimeType,
      summary: {
        originalBytes: ctx.inputBuffer.byteLength,
        compressedBytes: outputBuffer.byteLength,
        format: config.format,
        quality: config.quality,
      },
    };
  }
}
