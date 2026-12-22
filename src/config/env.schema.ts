import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((val) =>
      val
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),

  DATABASE_URL: z.url('DATABASE_URL must be a valid connection URL'),
  REDIS_URL: z.url('REDIS_URL must be a valid connection URL'),

  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters long'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),

  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().min(1).default('auto'),
  S3_BUCKET: z.string().min(1),
  S3_PUBLIC_BUCKET: z.string().min(1),
  S3_PUBLIC_BASE_URL: z.url(),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // MOMO_BASE_URL: z.url('MOMO_BASE_URL must be a valid URL'),
  // MOMO_SUBSCRIPTION_KEY: z
  //   .string()
  //   .min(32, 'MOMO_SUBSCRIPTION_KEY must be at least 32 characters long'),
  // MOMO_API_USER: z.string().min(1, 'MOMO_API_USER is required'),
  // MOMO_API_KEY: z.string().min(32, 'MOMO_API_KEY must be at least 32 characters long'),
  // MOMO_CALLBACK_URL: z.url('MOMO_CALLBACK_URL must be a valid URL'),

  HOLD_TTL_SECONDS: z.coerce.number().int().positive().default(600),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(config: NodeJS.ProcessEnv): Env {
  const parsed = envSchema.safeParse(config);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  • ${issue.path.join('.') || 'ENV'}: ${issue.message}`)
      .join('\n');

    throw new Error(
      `Invalid environment variables:\n${details}\nFix the variables above in your .env file and restart.`,
    );
  }

  return parsed.data;
}
