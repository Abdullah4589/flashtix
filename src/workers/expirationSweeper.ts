import type { Redis } from 'ioredis';
import type pg from 'pg';
import { pool } from '../db/pool.js';
import { redis } from '../db/redis.js';
import { releaseSeatLock } from '../lib/redisLock.js';

export const SWEEP_INTERVAL_MS = 30_000;

interface ExpiredReservationRow {
  id: string;
  seat_id: string;
  user_id: string;
}

export interface SweepExpiredReservationsResult {
  expiredCount: number;
  reservationIds: string[];
}

export interface ExpirationSweeperOptions {
  dbPool?: pg.Pool;
  redisClient?: Redis;
  intervalMs?: number;
}

export interface ExpirationSweeperHandle {
  stop: () => void;
}

export async function sweepExpiredReservations(
  dbPool: pg.Pool = pool,
  redisClient: Redis = redis,
): Promise<SweepExpiredReservationsResult> {
  let client: pg.PoolClient | undefined;
  let inTransaction = false;
  let expiredRows: ExpiredReservationRow[] = [];

  try {
    client = await dbPool.connect();
    await client.query('BEGIN');
    inTransaction = true;

    const expiredResult = await client.query<ExpiredReservationRow>(
      `UPDATE reservations
       SET status = 'EXPIRED'
       WHERE status = 'PENDING' AND expires_at < NOW()
       RETURNING id, seat_id, user_id`,
    );

    expiredRows = expiredResult.rows;

    if (expiredRows.length > 0) {
      const seatIds = expiredRows.map((row) => row.seat_id);
      await client.query(
        `UPDATE seats
         SET status = 'AVAILABLE', version = version + 1
         WHERE id = ANY($1::uuid[]) AND status = 'RESERVED'`,
        [seatIds],
      );
    }

    await client.query('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction && client) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    client?.release();
  }

  if (expiredRows.length > 0) {
    await Promise.all(
      expiredRows.map((row) =>
        releaseSeatLock(row.seat_id, row.user_id, redisClient).catch(() => undefined),
      ),
    );
  }

  return {
    expiredCount: expiredRows.length,
    reservationIds: expiredRows.map((row) => row.id),
  };
}

export function startExpirationSweeper(
  options?: ExpirationSweeperOptions,
): ExpirationSweeperHandle {
  const dbPool = options?.dbPool ?? pool;
  const redisClient = options?.redisClient ?? redis;
  const intervalMs = options?.intervalMs ?? SWEEP_INTERVAL_MS;
  let isRunning = false;

  const runSweep = async (): Promise<void> => {
    if (isRunning) {
      return;
    }

    isRunning = true;
    try {
      await sweepExpiredReservations(dbPool, redisClient);
    } catch (error) {
      console.error('Expiration sweeper failed:', error);
    } finally {
      isRunning = false;
    }
  };

  const timer = setInterval(() => {
    void runSweep();
  }, intervalMs);

  timer.unref();

  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
