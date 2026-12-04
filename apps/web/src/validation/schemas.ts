import { z } from 'zod';

export const loginFormSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

export const registerFormSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
  email: z.string().trim().email('Enter a valid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Include at least one uppercase letter')
    .regex(/[a-z]/, 'Include at least one lowercase letter')
    .regex(/[0-9]/, 'Include at least one number'),
});

export const submitJobFormSchema = z.object({
  jobName: z.string().trim().min(2, 'Job name must be at least 2 characters').max(120),
  jobType: z.enum([
    'PDF_PROCESSING',
    'IMAGE_COMPRESSION',
    'CSV_PROCESSING',
    'BULK_EMAIL_SIMULATION',
    'FILE_TRANSFORMATION',
  ]),
  priority: z.enum(['HIGH', 'NORMAL', 'LOW']),
  maxRetries: z.coerce.number().int().min(0).max(10),
});
