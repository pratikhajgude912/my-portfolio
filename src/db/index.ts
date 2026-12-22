import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

const EXPECTED_IDLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08006', // connection_failure
  '08003', // connection_does_not_exist
]);

export function isConnectionTerminationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : '';
  if (EXPECTED_IDLE_ERROR_CODES.has(code)) return true;
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : '';
  return /connection terminated unexpectedly|server closed the connection unexpectedly|socket hang up|read ECONNRESET/i.test(
    message,
  );
}

export function sanitizePoolError(err: unknown): { code: string; message: string } {
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'UNKNOWN';
  const rawMessage =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : 'Unknown PostgreSQL pool error';
  // Redact any accidental credential/URI fragments before logging
  const safeMessage = rawMessage
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, 'postgresql://[redacted]')
    .replace(/password=[^\s&;]+/gi, 'password=[redacted]')
    .slice(0, 240);
  return { code, message: safeMessage };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      idleTimeoutMillis: 20000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      allowExitOnIdle: false,
      application_name: 'prarts-server',
    });

    global._postgresPool.on('error', (err) => {
      // pg-pool automatically evicts errored idle clients and opens fresh ones on demand.
      const info = sanitizePoolError(err);
      if (isConnectionTerminationError(err)) {
        console.warn('[db] Idle PostgreSQL client terminated; pool evicted client and will reconnect on demand.', info);
      } else {
        console.error('[db] Unexpected error on idle PostgreSQL pool client:', info);
      }
    });
  }
  return global._postgresPool;
};

export async function closePool(): Promise<void> {
  if (!global._postgresPool) return;
  const activePool = global._postgresPool;
  global._postgresPool = undefined;
  await activePool.end().catch((err) => {
    console.warn('[db] Error while closing PostgreSQL pool during shutdown:', sanitizePoolError(err));
  });
}

export const pool = createPool();
export const db = drizzle(pool, { schema });
