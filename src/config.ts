import { z } from 'zod';

const bool = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? fallback : v === 'true' || v === '1'));

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z.string().min(1),
    DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(100).default(10),

    TELNYX_API_KEY: optionalString,
    TELNYX_PUBLIC_KEY: z.string().min(1, 'TELNYX_PUBLIC_KEY (Base64 Ed25519) is required'),
    TELNYX_API_BASE_URL: z.string().url().default('https://api.telnyx.com'),
    TELNYX_MESSAGING_PROFILE_ID: optionalString,
    TELNYX_DRY_RUN: bool(false),
    WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().min(30).max(900).default(300),

    OPERATOR_ALERT_URL: optionalString,
    TELEGRAM_BOT_TOKEN: optionalString,
    SMTP_URL: optionalString,
    ALERT_EMAIL_FROM: z.string().default('alerts@socialdense.agency'),

    ADMIN_TOKEN: optionalString,
    METRICS_TOKEN: optionalString,
    SEND_KEYWORD_REPLIES: bool(true),
    WORKERS_ENABLED: bool(true),
    RUN_MIGRATIONS_ON_BOOT: bool(true),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(25_000),
  })
  .superRefine((env, ctx) => {
    if (!env.TELNYX_DRY_RUN && !env.TELNYX_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['TELNYX_API_KEY'], message: 'required unless TELNYX_DRY_RUN=true' });
    }
  });

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Only print paths + messages, never values (they may be secrets).
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
