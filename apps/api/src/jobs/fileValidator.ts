import { ValidationError, type JobType } from '@cloudpulse/domain';

export interface UploadedFileInput {
  originalName: string;
  mimeType: string;
  buffer: Buffer;
  sizeBytes: number;
}

const PDF_MAGIC = Buffer.from('%PDF-');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const RIFF_MAGIC = Buffer.from('RIFF');
const WEBP_MAGIC = Buffer.from('WEBP');

export function sanitizeFilename(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? 'upload.bin';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'upload.bin';
}

function hasMagicPrefix(buf: Buffer, magic: Buffer, offset = 0): boolean {
  if (buf.length < offset + magic.length) return false;
  return buf.subarray(offset, offset + magic.length).equals(magic);
}

export function validateUploadedFileForJob(
  jobType: JobType,
  file: UploadedFileInput | null,
  payload: Record<string, unknown>,
  maxUploadBytes: number,
): void {
  if (!file) {
    if (jobType === 'PDF_PROCESSING' || jobType === 'IMAGE_COMPRESSION') {
      throw new ValidationError(`${jobType} requires an uploaded input file`);
    }
    if (jobType === 'CSV_PROCESSING' && typeof payload.inlineCsv !== 'string') {
      throw new ValidationError('CSV_PROCESSING requires either an uploaded CSV file or inlineCsv');
    }
    if (jobType === 'FILE_TRANSFORMATION' && typeof payload.inlineContent !== 'string') {
      throw new ValidationError(
        'FILE_TRANSFORMATION requires either an uploaded file or inlineContent',
      );
    }
    return;
  }

  if (file.sizeBytes <= 0) {
    throw new ValidationError('Uploaded file cannot be empty');
  }
  if (file.sizeBytes > maxUploadBytes) {
    throw new ValidationError(`Uploaded file exceeds maximum allowed size (${maxUploadBytes} bytes)`);
  }

  if (jobType === 'PDF_PROCESSING') {
    if (!hasMagicPrefix(file.buffer, PDF_MAGIC)) {
      throw new ValidationError('Invalid PDF file signature (missing %PDF- header)');
    }
  } else if (jobType === 'IMAGE_COMPRESSION') {
    const isPng = hasMagicPrefix(file.buffer, PNG_MAGIC);
    const isJpeg = hasMagicPrefix(file.buffer, JPEG_MAGIC);
    const isWebp =
      hasMagicPrefix(file.buffer, RIFF_MAGIC, 0) && hasMagicPrefix(file.buffer, WEBP_MAGIC, 8);
    if (!isPng && !isJpeg && !isWebp) {
      throw new ValidationError('Unsupported image format; allowed formats: PNG, JPEG, WEBP');
    }
  } else if (jobType === 'CSV_PROCESSING' || jobType === 'FILE_TRANSFORMATION') {
    // Reject null bytes indicating raw binary executables
    if (file.buffer.includes(0x00)) {
      throw new ValidationError(`Binary null bytes are not permitted for ${jobType}`);
    }
  }
}
