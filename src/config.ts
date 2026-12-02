export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string | undefined;
  redisUrl: string;
  dbPoolMax: number;
  stripeSecretKey: string | undefined;
  stripeWebhookSecret: string | undefined;
}

export const TEST_STRIPE_WEBHOOK_SECRET = 'local-test-webhook-signing-secret';

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const config: AppConfig = {
  port: parsePositiveInt(process.env.PORT, 3000),
  host: process.env.HOST ?? '0.0.0.0',
  logLevel:
    process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'production' ? 'warn' : 'info'),
  databaseUrl: process.env.DATABASE_URL,
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  dbPoolMax: parsePositiveInt(process.env.DB_POOL_MAX, 20),
  stripeSecretKey: process.env.STRIPE_SECRET_KEY,
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
};

export function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL ?? config.databaseUrl;
  if (!url) {
    throw new Error('DATABASE_URL environment variable is required.');
  }
  return url;
}

export function getStripeWebhookSecret(): string {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (secret && secret.trim().length > 0) {
    return secret;
  }

  if (process.env.NODE_ENV === 'test') {
    return TEST_STRIPE_WEBHOOK_SECRET;
  }

  throw new Error('STRIPE_WEBHOOK_SECRET environment variable is required.');
}
