import { z } from 'zod';

const DEFAULT_DEV_ACCESS = 'dev-access-secret-change-in-production-min-32';
const DEFAULT_DEV_REFRESH = 'dev-refresh-secret-change-in-production-min-32';

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    CORS_ORIGIN: z.string().default('http://localhost:5173'),
    DB_PROVIDER: z.enum(['cosmos', 'local']).default('local'),
    QUEUE_PROVIDER: z.enum(['servicebus', 'local']).default('local'),
    STORAGE_PROVIDER: z.enum(['azure', 'local']).default('local'),
    REALTIME_PROVIDER: z.enum(['signalr', 'local']).default('local'),
    SECRETS_PROVIDER: z.enum(['keyvault', 'env']).default('env'),
    LOCAL_DATA_DIR: z.string().default('.local-data'),
    MAX_UPLOAD_SIZE_BYTES: z.coerce.number().int().positive().default(26_214_400),
    MAX_QUEUE_DEPTH_BACKPRESSURE: z.coerce.number().int().positive().default(5000),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(120),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    JWT_ACCESS_SECRET: z.string().min(16).default(DEFAULT_DEV_ACCESS),
    JWT_REFRESH_SECRET: z.string().min(16).default(DEFAULT_DEV_REFRESH),
    JWT_ACCESS_TTL: z.string().default('15m'),
    JWT_REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(7),
    COOKIE_SECURE: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production') {
      if (data.JWT_ACCESS_SECRET === DEFAULT_DEV_ACCESS || data.JWT_ACCESS_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_ACCESS_SECRET'],
          message: 'Production requires a non-default JWT_ACCESS_SECRET of at least 32 characters',
        });
      }
      if (data.JWT_REFRESH_SECRET === DEFAULT_DEV_REFRESH || data.JWT_REFRESH_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_REFRESH_SECRET'],
          message: 'Production requires a non-default JWT_REFRESH_SECRET of at least 32 characters',
        });
      }
      if (!data.COOKIE_SECURE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['COOKIE_SECURE'],
          message: 'Production requires COOKIE_SECURE=true for HttpOnly refresh cookies',
        });
      }
    }
  });

export type ApiEnv = z.infer<typeof envSchema>;

export function loadApiEnv(rawEnv: Record<string, string | undefined> = process.env): ApiEnv {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    throw new Error(`Invalid API environment configuration: ${parsed.error.message}`);
  }
  return parsed.data;
}
