import { describe, expect, it } from 'vitest';
import {
  loginFormSchema,
  registerFormSchema,
  submitJobFormSchema,
} from '../src/validation/schemas.ts';

describe('Phase 9: Frontend Zod Validation Schemas', () => {
  it('validates login and registration inputs', () => {
    expect(loginFormSchema.safeParse({ email: 'alice@example.com', password: 'pw' }).success).toBe(
      true,
    );
    expect(loginFormSchema.safeParse({ email: 'bad', password: '' }).success).toBe(false);

    expect(
      registerFormSchema.safeParse({
        name: 'Alice Chen',
        email: 'alice@example.com',
        password: 'Password123',
      }).success,
    ).toBe(true);
    expect(
      registerFormSchema.safeParse({
        name: 'A',
        email: 'alice@example.com',
        password: 'weak',
      }).success,
    ).toBe(false);
  });

  it('validates job submission metadata for all 5 job types', () => {
    const types = [
      'PDF_PROCESSING',
      'IMAGE_COMPRESSION',
      'CSV_PROCESSING',
      'BULK_EMAIL_SIMULATION',
      'FILE_TRANSFORMATION',
    ] as const;

    for (const jobType of types) {
      const res = submitJobFormSchema.safeParse({
        jobName: `Test ${jobType}`,
        jobType,
        priority: 'HIGH',
        maxRetries: 3,
      });
      expect(res.success).toBe(true);
    }
  });
});
