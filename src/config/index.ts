export type Env = Record<string, string | undefined>;

export interface JwtConfig {
  secret: string;
  algorithm: string;
}

export interface AppConfig {
  env: string;
  port: number;
  trustProxy: number;
  corsOrigins: string[];
  rateLimit: { windowMs: number; max: number };
  redis: { host: string; port: number; db: number; password?: string };
  /** Redis key prefix for every queue; lets several environments share one Redis. */
  queuePrefix: string;
  jobs: {
    /** Attempts per job, first run included. */
    attempts: number;
    /** First retry delay; doubles on every attempt (exponential backoff). */
    backoffMs: number;
    completedRetentionSeconds: number;
    failedRetentionSeconds: number;
    concurrency: number;
  };
  tokens: { jwt: JwtConfig; jwtExternal: JwtConfig };
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Environment variable ${name} is missing.`);
  return value;
}

function integer(env: Env, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min)
    throw new Error(`Environment variable ${name} must be an integer >= ${min}.`);
  return value;
}

function list(env: Env, name: string, fallback: string[]): string[] {
  const raw = env[name];
  if (!raw) return fallback;
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Reads and validates the configuration once, at startup: a missing secret fails fast. */
export function loadConfig(env: Env = process.env): AppConfig {
  return {
    env: env.NODE_ENV || 'prod',
    port: integer(env, 'PORT', 9091),
    trustProxy: integer(env, 'TRUST_PROXY', 1),
    corsOrigins: list(env, 'CORS_ORIGINS', []),
    rateLimit: {
      windowMs: integer(env, 'RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000, 1),
      max: integer(env, 'RATE_LIMIT_MAX', 100, 1),
    },
    redis: {
      host: env.REDIS_HOST || '127.0.0.1',
      port: integer(env, 'REDIS_PORT', 6379),
      db: integer(env, 'REDIS_DB', 0),
      password: env.REDIS_PASSWORD || undefined,
    },
    queuePrefix: env.QUEUE_PREFIX || 'bull',
    jobs: {
      attempts: integer(env, 'JOB_ATTEMPTS', 3, 1),
      backoffMs: integer(env, 'JOB_BACKOFF_MS', 1000),
      completedRetentionSeconds: integer(env, 'JOB_COMPLETED_RETENTION_SECONDS', 24 * 60 * 60),
      failedRetentionSeconds: integer(env, 'JOB_FAILED_RETENTION_SECONDS', 7 * 24 * 60 * 60),
      concurrency: integer(env, 'WORKER_CONCURRENCY', 8, 1),
    },
    tokens: {
      jwt: {
        secret: required(env, 'JWT_SECRET'),
        algorithm: env.JWT_ALGORITHM || 'HS256',
      },
      jwtExternal: {
        secret: required(env, 'JWT_SECRET_SERVICES'),
        algorithm: env.JWT_ALGORITHM_SERVICES || 'HS256',
      },
    },
  };
}
