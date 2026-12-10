export type Env = Record<string, string | undefined>;

/** HMAC algorithms only: the secret is shared, so asymmetric algorithms (and "none") are refused. */
export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512';

export interface JwtConfig {
  secret: string;
  algorithm: JwtAlgorithm;
  /** When set, tokens must carry this `iss`. */
  issuer?: string;
  /** When set, tokens must carry this `aud`. */
  audience?: string;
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
  /** null when DASHBOARD_USER/DASHBOARD_PASSWORD are not set: the dashboard is not mounted. */
  dashboard: DashboardConfig | null;
}

export interface DashboardConfig {
  path: string;
  user: string;
  password: string;
  /** Retry, clean or delete jobs from the UI only when explicitly allowed. */
  readOnly: boolean;
}

const MIN_DASHBOARD_PASSWORD = 12;

function dashboard(env: Env): DashboardConfig | null {
  const user = env.DASHBOARD_USER;
  const password = env.DASHBOARD_PASSWORD;
  if (!user && !password) return null;
  if (!user || !password) throw new Error('Set both DASHBOARD_USER and DASHBOARD_PASSWORD, or neither.');
  if (password.length < MIN_DASHBOARD_PASSWORD)
    throw new Error(`DASHBOARD_PASSWORD must have at least ${MIN_DASHBOARD_PASSWORD} characters.`);
  const path = env.DASHBOARD_PATH || '/admin';
  if (!/^\/[\w-]+(\/[\w-]+)*$/.test(path)) throw new Error('DASHBOARD_PATH must look like /admin.');
  return { path, user, password, readOnly: env.DASHBOARD_READ_ONLY !== 'false' };
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Environment variable ${name} is missing.`);
  return value;
}

// RFC 7518, section 3.2: an HMAC key must be at least as long as the hash output.
const HMAC_MIN_BYTES: Record<JwtAlgorithm, number> = { HS256: 32, HS384: 48, HS512: 64 };

function isJwtAlgorithm(value: string): value is JwtAlgorithm {
  return Object.prototype.hasOwnProperty.call(HMAC_MIN_BYTES, value);
}

/** Reads one token type (`suffix` is '' or '_SERVICES'). */
function jwtConfig(env: Env, suffix: string): JwtConfig {
  const secretName = `JWT_SECRET${suffix}`;
  const algorithmName = `JWT_ALGORITHM${suffix}`;
  const secret = required(env, secretName);
  const algorithm = env[algorithmName] || 'HS256';
  if (!isJwtAlgorithm(algorithm))
    throw new Error(`${algorithmName} must be one of ${Object.keys(HMAC_MIN_BYTES).join(', ')}.`);
  const minBytes = HMAC_MIN_BYTES[algorithm];
  if (Buffer.byteLength(secret, 'utf8') < minBytes)
    throw new Error(`${secretName} must have at least ${minBytes} bytes for ${algorithm}.`);
  const issuer = env[`JWT_ISSUER${suffix}`] || undefined;
  const audience = env[`JWT_AUDIENCE${suffix}`] || undefined;
  return { secret, algorithm, ...(issuer ? { issuer } : {}), ...(audience ? { audience } : {}) };
}

function tokens(env: Env): AppConfig['tokens'] {
  const jwt = jwtConfig(env, '');
  const jwtExternal = jwtConfig(env, '_SERVICES');
  // With one secret, a token for external services would also pass as an internal token.
  if (jwt.secret === jwtExternal.secret)
    throw new Error('JWT_SECRET and JWT_SECRET_SERVICES must be different.');
  return { jwt, jwtExternal };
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
    tokens: tokens(env),
    dashboard: dashboard(env),
  };
}
