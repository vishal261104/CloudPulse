import { z } from 'zod';
import { JOB_PRIORITIES, JOB_STATUSES, JOB_TYPES, type JobType } from '@cloudpulse/domain';

export const pdfPayloadSchema = z.object({
  operation: z
    .enum(['extract_text', 'watermark', 'extract_text_and_watermark', 'metadata'])
    .default('extract_text'),
  watermarkText: z.string().trim().min(1).max(80).optional(),
});

export const imagePayloadSchema = z.object({
  quality: z.coerce.number().int().min(10).max(100).default(75),
  format: z.enum(['webp', 'jpeg', 'png']).default('webp'),
  maxWidth: z.coerce.number().int().min(64).max(4096).optional(),
});

export const csvPayloadSchema = z.object({
  operation: z.enum(['normalize', 'aggregate', 'deduplicate', 'validate']).default('normalize'),
  groupByColumn: z.string().trim().min(1).max(64).optional(),
  numericColumn: z.string().trim().min(1).max(64).optional(),
  delimiter: z.enum([',', ';', '\t']).default(','),
  inlineCsv: z.string().max(500_000).optional(),
});

export const bulkEmailPayloadSchema = z.object({
  recipients: z.array(z.string().email()).min(1).max(500),
  subject: z.string().trim().min(1).max(200),
  templateBody: z.string().min(1).max(10_000),
  simulateFailureRate: z.coerce.number().min(0).max(1).default(0),
});

export const fileTransformPayloadSchema = z.object({
  targetFormat: z.enum(['json', 'ndjson', 'csv', 'txt', 'base64']).default('json'),
  uppercase: z.boolean().optional(),
  trimWhitespace: z.boolean().optional(),
  inlineContent: z.string().max(500_000).optional(),
});

const PAYLOAD_SCHEMAS: Record<JobType, z.ZodType<Record<string, unknown>>> = {
  PDF_PROCESSING: pdfPayloadSchema as z.ZodType<Record<string, unknown>>,
  IMAGE_COMPRESSION: imagePayloadSchema as z.ZodType<Record<string, unknown>>,
  CSV_PROCESSING: csvPayloadSchema as z.ZodType<Record<string, unknown>>,
  BULK_EMAIL_SIMULATION: bulkEmailPayloadSchema as z.ZodType<Record<string, unknown>>,
  FILE_TRANSFORMATION: fileTransformPayloadSchema as z.ZodType<Record<string, unknown>>,
};

export const submitJobBaseSchema = z.object({
  jobType: z.enum(JOB_TYPES),
  jobName: z.string().trim().min(2, 'jobName must be at least 2 characters').max(120),
  priority: z.enum(JOB_PRIORITIES).default('NORMAL'),
  scheduledAt: z
    .string()
    .datetime({ message: 'scheduledAt must be a valid ISO-8601 datetime' })
    .nullable()
    .optional(),
  maxRetries: z.coerce.number().int().min(0).max(10).default(3),
  payload: z.record(z.unknown()).default({}),
});

export type SubmitJobInput = z.infer<typeof submitJobBaseSchema>;

export const batchSubmitSchema = z.object({
  jobs: z.array(submitJobBaseSchema).min(1).max(20),
});

export const listJobsQuerySchema = z.object({
  status: z.enum(JOB_STATUSES).optional(),
  jobType: z.enum(JOB_TYPES).optional(),
  priority: z.enum(JOB_PRIORITIES).optional(),
  search: z.string().trim().max(100).optional(),
  sortBy: z.enum(['createdAt', 'updatedAt', 'priority']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  continuationToken: z.string().optional(),
  userId: z.string().optional(),
});

export function validateJobPayload(
  jobType: JobType,
  rawPayload: Record<string, unknown>,
): Record<string, unknown> {
  const schema = PAYLOAD_SCHEMAS[jobType];
  return schema.parse(rawPayload);
}
