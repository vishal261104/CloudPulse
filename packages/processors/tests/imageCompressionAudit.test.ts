import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { JobEntity } from '@cloudpulse/domain';
import { ImageCompressionProcessor, type ProcessorContext } from '../src/index.js';

function makePhotoRawBuffer(width: number, height: number, withAlpha = false): Buffer {
  const channels = withAlpha ? 4 : 3;
  const buf = Buffer.alloc(width * height * channels);
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed & 0xff;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      const noise = (nextRand() % 24) - 12;
      const r = Math.min(255, Math.max(0, Math.round((x / width) * 200) + noise));
      const g = Math.min(255, Math.max(0, Math.round((y / height) * 180) + noise));
      const b = Math.min(255, Math.max(0, Math.round(((x + y) / (width + height)) * 220) + noise));
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      if (withAlpha) {
        buf[idx + 3] = x < width / 2 ? Math.round((y / height) * 255) : 255;
      }
    }
  }
  return buf;
}

function makeCtx(buffer: Buffer, payload: Record<string, unknown>): ProcessorContext {
  const now = new Date().toISOString();
  const job: JobEntity = {
    id: 'job_img_audit',
    userId: 'ten_audit',
    docType: 'JOB',
    jobType: 'IMAGE_COMPRESSION',
    jobName: 'Compression Audit',
    status: 'PROCESSING',
    priority: 'NORMAL',
    payload,
    inputFile: null,
    outputFile: null,
    scheduledAt: null,
    scheduledSequenceNumber: null,
    startedAt: now,
    completedAt: null,
    queueWaitMs: 0,
    processingDurationMs: null,
    retryCount: 0,
    maxRetries: 3,
    dispatchSeq: 1,
    activeLeaseEpoch: 1,
    executionId: 'exe_audit',
    workerId: 'w_audit',
    cancellationRequested: false,
    idempotencyKey: 'idem_audit',
    correlationId: 'corr_audit',
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  return {
    job,
    inputBuffer: buffer,
    signal: new AbortController().signal,
    reportProgress: async () => {},
    isCancellationRequested: async () => false,
  };
}

describe('ImageCompressionProcessor Comprehensive Audit', () => {
  const processor = new ImageCompressionProcessor();
  const auditRows: Array<Record<string, unknown>> = [];

  async function runAuditCase(
    label: string,
    inputBuffer: Buffer,
    payload: Record<string, unknown>,
  ) {
    const res = await processor.process(makeCtx(inputBuffer, payload));
    const s = res.summary;
    auditRows.push({
      scenario: label,
      inputFormat: s.originalFormat,
      inputBytes: s.originalSizeBytes,
      outputFormat: s.selectedFormat,
      outputBytes: s.outputSizeBytes,
      reductionPct: s.percentReduction,
      retainedOriginal: s.retainedOriginal,
    });
    return { res, s };
  }

  it('compresses a high-quality JPEG photograph to JPEG and preserves dimensions', async () => {
    const raw = makePhotoRawBuffer(640, 480);
    const inputJpg = await sharp(raw, { raw: { width: 640, height: 480, channels: 3 } })
      .jpeg({ quality: 96 })
      .toBuffer();

    const { res, s } = await runAuditCase('Photo JPEG -> JPEG (q=75)', inputJpg, {
      format: 'jpeg',
      quality: 75,
    });

    expect(s.originalFormat).toBe('jpeg');
    expect(s.selectedFormat).toBe('jpeg');
    expect(s.outputSizeBytes).toBeLessThan(inputJpg.byteLength);
    expect(Number(s.percentReduction)).toBeGreaterThan(20);
    expect(s.originalDimensions).toEqual({ width: 640, height: 480 });
    expect(s.outputDimensions).toEqual({ width: 640, height: 480 });
    const outMeta = await sharp(res.outputBuffer).metadata();
    expect(outMeta.format).toBe('jpeg');
  });

  it('compresses a detailed PNG photograph using palette quantization while keeping PNG format', async () => {
    const raw = makePhotoRawBuffer(400, 300);
    const inputPng = await sharp(raw, { raw: { width: 400, height: 300, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toBuffer();

    const { s } = await runAuditCase('Photo PNG -> PNG (q=75)', inputPng, {
      format: 'png',
      quality: 75,
    });

    expect(s.originalFormat).toBe('png');
    expect(s.selectedFormat).toBe('png');
    expect(s.outputSizeBytes).toBeLessThan(inputPng.byteLength);
    expect(Number(s.percentReduction)).toBeGreaterThan(30);
    expect(s.outputDimensions).toEqual({ width: 400, height: 300 });
  });

  it('preserves transparency on RGBA PNGs and refuses lossy alpha-destroying JPEG conversion', async () => {
    const raw = makePhotoRawBuffer(256, 256, true);
    const alphaPng = await sharp(raw, { raw: { width: 256, height: 256, channels: 4 } })
      .png({ compressionLevel: 3 })
      .toBuffer();

    // PNG -> PNG with transparency preserved
    const pngCase = await runAuditCase('Transparent PNG -> PNG', alphaPng, {
      format: 'png',
      quality: 75,
    });
    expect(pngCase.s.hasAlpha).toBe(true);
    expect(pngCase.s.preservedTransparency).toBe(true);
    expect(pngCase.s.outputDimensions).toEqual({ width: 256, height: 256 });
    expect(pngCase.s.outputSizeBytes).toBeLessThan(alphaPng.byteLength);

    // PNG -> WebP with transparency preserved
    const webpCase = await runAuditCase('Transparent PNG -> WebP', alphaPng, {
      format: 'webp',
      quality: 75,
    });
    expect(webpCase.s.selectedFormat).toBe('webp');
    expect(webpCase.s.preservedTransparency).toBe(true);
    expect(webpCase.s.outputSizeBytes).toBeLessThan(alphaPng.byteLength);

    // Requesting JPEG on transparent PNG automatically switches to WebP to preserve transparency
    const jpegReqCase = await runAuditCase('Transparent PNG (req JPEG -> auto WebP)', alphaPng, {
      format: 'jpeg',
      quality: 75,
    });
    expect(jpegReqCase.s.selectedFormat).toBe('webp');
    expect(jpegReqCase.s.preservedTransparency).toBe(true);
  });

  it('compresses high-quality WebP input to smaller WebP with dimensions preserved', async () => {
    const raw = makePhotoRawBuffer(400, 300);
    const inputWebp = await sharp(raw, { raw: { width: 400, height: 300, channels: 3 } })
      .webp({ quality: 98 })
      .toBuffer();

    const { s } = await runAuditCase('WebP (q=98) -> WebP (q=70)', inputWebp, {
      format: 'webp',
      quality: 70,
    });

    expect(s.originalFormat).toBe('webp');
    expect(s.selectedFormat).toBe('webp');
    expect(s.outputSizeBytes).toBeLessThan(inputWebp.byteLength);
    expect(s.outputDimensions).toEqual({ width: 400, height: 300 });
  });

  it('resizes and compresses large-resolution images when maxWidth is specified', async () => {
    const raw = makePhotoRawBuffer(1600, 1200);
    const largeJpg = await sharp(raw, { raw: { width: 1600, height: 1200, channels: 3 } })
      .jpeg({ quality: 92 })
      .toBuffer();

    const { s } = await runAuditCase('Large JPEG (1600x1200 -> maxWidth=800)', largeJpg, {
      format: 'webp',
      quality: 75,
      maxWidth: 800,
    });

    expect(s.originalDimensions).toEqual({ width: 1600, height: 1200 });
    expect(s.outputDimensions).toEqual({ width: 800, height: 600 });
    expect(s.outputSizeBytes).toBeLessThan(largeJpg.byteLength);
  });

  it('never inflates small images or already-optimized images (retains original)', async () => {
    const smallRaw = makePhotoRawBuffer(32, 32);
    const smallOptWebp = await sharp(smallRaw, { raw: { width: 32, height: 32, channels: 3 } })
      .webp({ quality: 35, effort: 6 })
      .toBuffer();

    const smallCase = await runAuditCase('Small Optimized WebP (32x32, req q=95)', smallOptWebp, {
      format: 'webp',
      quality: 95,
    });
    expect(Number(smallCase.s.outputSizeBytes)).toBeLessThanOrEqual(smallOptWebp.byteLength);
    expect(smallCase.s.retainedOriginal).toBe(true);
    expect(smallCase.s.outputDimensions).toEqual({ width: 32, height: 32 });

    // Larger pre-optimized WebP at q=30 re-encoded at q=90 -> should retain original
    const optRaw = makePhotoRawBuffer(300, 200);
    const preOptWebp = await sharp(optRaw, { raw: { width: 300, height: 200, channels: 3 } })
      .webp({ quality: 30, effort: 6 })
      .toBuffer();

    const optCase = await runAuditCase('Already-Optimized WebP (q=30, req q=90)', preOptWebp, {
      format: 'webp',
      quality: 90,
    });
    expect(Number(optCase.s.outputSizeBytes)).toBeLessThanOrEqual(preOptWebp.byteLength);
    expect(optCase.s.retainedOriginal).toBe(true);
  });

  it('strips bulky EXIF metadata by default while reducing size', async () => {
    const raw = makePhotoRawBuffer(320, 240);
    const jpgWithExif = await sharp(raw, { raw: { width: 320, height: 240, channels: 3 } })
      .jpeg({ quality: 90 })
      .withExif({
        IFD0: {
          Make: 'CloudPulseCamera',
          Model: 'AF-X100',
          Software: 'CloudPulse Test Suite v1.0',
          Copyright: 'CloudPulse Distributed Systems Audit 2026',
        },
      })
      .toBuffer();

    const { res, s } = await runAuditCase('JPEG with EXIF -> WebP (stripMetadata=true)', jpgWithExif, {
      format: 'webp',
      quality: 75,
      stripMetadata: true,
    });

    expect(s.hadMetadata).toBe(true);
    expect(s.metadataStripped).toBe(true);
    expect(s.outputSizeBytes).toBeLessThan(jpgWithExif.byteLength);
    const outMeta = await sharp(res.outputBuffer).metadata();
    expect(outMeta.exif).toBeUndefined();

    // Emit audit summary to test stdout for exact measurement reporting
    console.warn('\n=== IMAGE COMPRESSION AUDIT RESULTS ===');
    console.warn(JSON.stringify(auditRows, null, 2));
  });

  it('always outputs PNG (never falls back to WebP) when PNG format is requested', async () => {
    const raw = makePhotoRawBuffer(240, 180);

    // Case 1: Input is a compressed JPEG, user requests PNG -> must return PNG, not WebP
    const inputJpg = await sharp(raw, { raw: { width: 240, height: 180, channels: 3 } })
      .jpeg({ quality: 75 })
      .toBuffer();
    const jpgToPng = await processor.process(
      makeCtx(inputJpg, { format: 'png', quality: 80 }),
    );
    expect(jpgToPng.outputExtension).toBe('png');
    expect(jpgToPng.outputMimeType).toBe('image/png');
    expect(jpgToPng.summary.selectedFormat).toBe('png');
    expect((await sharp(jpgToPng.outputBuffer).metadata()).format).toBe('png');

    // Case 2: Input is a tiny/already-optimal PNG, user requests PNG at q=100 -> must stay PNG, not switch to WebP
    const tinyPng = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    const pngToPng = await processor.process(
      makeCtx(tinyPng, { format: 'png', quality: 100 }),
    );
    expect(pngToPng.outputExtension).toBe('png');
    expect(pngToPng.outputMimeType).toBe('image/png');
    expect(pngToPng.summary.selectedFormat).toBe('png');
    expect((await sharp(pngToPng.outputBuffer).metadata()).format).toBe('png');
  });
});
