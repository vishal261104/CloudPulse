import sharp, { type Metadata } from 'sharp';
import { z } from 'zod';
import { PermanentError } from '@cloudpulse/domain';
import { checkCancellationOrAbort } from './errors.js';
import type { IJobProcessor, ProcessorContext, ProcessorResult } from './index.js';

const imagePayloadSchema = z.object({
  quality: z.coerce.number().int().min(10).max(100).default(75),
  format: z.enum(['webp', 'jpeg', 'png']).default('webp'),
  maxWidth: z.coerce.number().int().min(64).max(4096).optional(),
  stripMetadata: z.boolean().default(true),
  preserveTransparency: z.boolean().default(true),
});

type SupportedOutputFormat = 'webp' | 'jpeg' | 'png';

const FORMAT_MIME_TYPES: Record<SupportedOutputFormat, string> = {
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  png: 'image/png',
};

function normalizeInputFormat(fmt: string | undefined): SupportedOutputFormat | string {
  if (fmt === 'jpg') return 'jpeg';
  return fmt ?? 'unknown';
}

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

  private async encodeCandidate(
    inputBuffer: Buffer,
    format: SupportedOutputFormat,
    quality: number,
    maxWidth: number | undefined,
    metaWidth: number | undefined,
    stripMetadata: boolean,
  ): Promise<Buffer> {
    // Bake EXIF orientation into pixels before stripping metadata
    let pipeline = sharp(inputBuffer).rotate();

    if (!stripMetadata) {
      pipeline = pipeline.keepMetadata();
    }

    if (maxWidth && metaWidth && metaWidth > maxWidth) {
      pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
    }

    if (format === 'jpeg') {
      pipeline = pipeline.jpeg({
        quality,
        mozjpeg: true,
        progressive: true,
      });
    } else if (format === 'png') {
      pipeline = pipeline.png({
        compressionLevel: 9,
        palette: quality < 100,
        quality,
        effort: 10,
        adaptiveFiltering: true,
      });
    } else {
      pipeline = pipeline.webp({
        quality,
        effort: 6,
        alphaQuality: Math.min(100, quality + 10),
        smartSubsample: true,
      });
    }

    return pipeline.toBuffer();
  }

  async process(ctx: ProcessorContext): Promise<ProcessorResult> {
    if (!ctx.inputBuffer || ctx.inputBuffer.byteLength === 0) {
      throw new PermanentError('Image input buffer is empty', 'MISSING_INPUT');
    }

    const config = imagePayloadSchema.parse(ctx.job.payload);
    await checkCancellationOrAbort(ctx);

    let meta: Metadata;
    try {
      meta = await sharp(ctx.inputBuffer).metadata();
    } catch (err) {
      throw new PermanentError('Corrupt or unsupported image file', 'INVALID_IMAGE', undefined, err);
    }

    const originalFormat = normalizeInputFormat(meta.format);
    if (originalFormat !== 'jpeg' && originalFormat !== 'png' && originalFormat !== 'webp') {
      throw new PermanentError(
        `Unsupported input image format: ${originalFormat}`,
        'UNSUPPORTED_IMAGE_FORMAT',
      );
    }

    const originalBytes = ctx.inputBuffer.byteLength;
    const hasAlpha = meta.hasAlpha === true;
    const needsResize = Boolean(config.maxWidth && meta.width && meta.width > config.maxWidth);
    const hadMetadata = Boolean(meta.exif || meta.iptc || meta.xmp || meta.icc);

    await ctx.reportProgress(25, `Loaded ${originalFormat} (${meta.width}x${meta.height})`);
    await checkCancellationOrAbort(ctx);

    // Protect alpha transparency if JPEG was requested on a transparent image
    let primaryFormat: SupportedOutputFormat = config.format;
    if (hasAlpha && config.preserveTransparency && primaryFormat === 'jpeg') {
      primaryFormat = 'webp';
    }

    // Build fallback format order if primary encoding inflates size
    const fallbackPool: SupportedOutputFormat[] = hasAlpha
      ? ['webp', 'png']
      : ['webp', 'jpeg', 'png'];
    const candidateFormats: SupportedOutputFormat[] = [
      primaryFormat,
      ...fallbackPool.filter((f) => f !== primaryFormat),
    ];

    let bestBuffer: Buffer = await this.encodeCandidate(
      ctx.inputBuffer,
      primaryFormat,
      config.quality,
      config.maxWidth,
      meta.width,
      config.stripMetadata,
    );
    let selectedFormat: SupportedOutputFormat = primaryFormat;
    let retainedOriginal = false;

    await ctx.reportProgress(70, `Encoded primary candidate (${primaryFormat})`);
    await checkCancellationOrAbort(ctx);

    // If primary candidate did not shrink the image (when not resizing), try alternative formats
    if (!needsResize && bestBuffer.byteLength >= originalBytes) {
      for (const altFormat of candidateFormats.slice(1)) {
        const altBuffer = await this.encodeCandidate(
          ctx.inputBuffer,
          altFormat,
          config.quality,
          config.maxWidth,
          meta.width,
          config.stripMetadata,
        );
        if (altBuffer.byteLength < bestBuffer.byteLength) {
          bestBuffer = altBuffer;
          selectedFormat = altFormat;
        }
      }

      // Never replace the original with a larger output; retain original if already optimal
      if (bestBuffer.byteLength >= originalBytes) {
        bestBuffer = ctx.inputBuffer;
        selectedFormat = originalFormat;
        retainedOriginal = true;
      }
    }

    const outMeta = await sharp(bestBuffer).metadata();
    const outputBytes = bestBuffer.byteLength;
    const compressionRatio = Number((outputBytes / originalBytes).toFixed(4));
    const percentReduction = Number(
      (((originalBytes - outputBytes) / originalBytes) * 100).toFixed(2),
    );

    await ctx.reportProgress(100, 'Image compression complete');

    return {
      outputBuffer: bestBuffer,
      outputExtension: selectedFormat,
      outputMimeType: FORMAT_MIME_TYPES[selectedFormat],
      summary: {
        originalFormat,
        selectedFormat,
        format: selectedFormat,
        originalSizeBytes: originalBytes,
        outputSizeBytes: outputBytes,
        originalBytes,
        compressedBytes: outputBytes,
        compressionRatio,
        percentReduction,
        quality: config.quality,
        originalDimensions: { width: meta.width ?? null, height: meta.height ?? null },
        outputDimensions: { width: outMeta.width ?? null, height: outMeta.height ?? null },
        hasAlpha,
        preservedTransparency: hasAlpha ? outMeta.hasAlpha === true : true,
        hadMetadata,
        metadataStripped: config.stripMetadata && !retainedOriginal,
        retainedOriginal,
      },
    };
  }
}
