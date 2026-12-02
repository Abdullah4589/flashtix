import type { Redis } from 'ioredis';
import type pg from 'pg';
import { acquireSeatLock, releaseSeatLock } from '../../lib/redisLock.js';
import type {
  AvailableSeatDto,
  EventSummaryDto,
  ReservationDto,
  ReservationStatus,
  SeatStatus,
} from './reservations.types.js';

interface ReservationRow {
  id: string;
  user_id: string;
  seat_id: string;
  idempotency_key: string;
  stripe_session_id: string | null;
  status: ReservationStatus;
  expires_at: Date | string;
  created_at: Date | string;
}

interface SeatRow {
  id: string;
  event_id: string;
  section: string;
  row_label: string;
  seat_number: number;
  price_cents: number;
  status: SeatStatus;
  version: number;
}

export interface ReserveSeatInput {
  dbPool: pg.Pool;
  redisClient: Redis;
  seatId: string;
  userId: string;
  idempotencyKey: string;
}

export type ReserveSeatResult =
  | { outcome: 'IDEMPOTENT_REPLAY'; reservation: ReservationDto }
  | { outcome: 'CREATED'; reservation: ReservationDto }
  | { outcome: 'LOCK_CONFLICT'; message: string }
  | { outcome: 'SEAT_UNAVAILABLE'; message: string };

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapReservationRow(row: ReservationRow): ReservationDto {
  return {
    id: row.id,
    userId: row.user_id,
    seatId: row.seat_id,
    idempotencyKey: row.idempotency_key,
    stripeSessionId: row.stripe_session_id,
    status: row.status,
    expiresAt: toIsoString(row.expires_at),
    createdAt: toIsoString(row.created_at),
  };
}

function mapSeatRow(row: SeatRow): AvailableSeatDto {
  return {
    id: row.id,
    eventId: row.event_id,
    section: row.section,
    rowLabel: row.row_label,
    seatNumber: row.seat_number,
    priceCents: row.price_cents,
    status: row.status,
    version: row.version,
  };
}

const SEAT_LOCK_TTL_SECONDS = 600;

export async function reserveSeat(input: ReserveSeatInput): Promise<ReserveSeatResult> {
  const { dbPool, redisClient, seatId, userId, idempotencyKey } = input;

  const existing = await dbPool.query<ReservationRow>(
    `SELECT id, user_id, seat_id, idempotency_key, stripe_session_id, status, expires_at, created_at
     FROM reservations
     WHERE idempotency_key = $1
     LIMIT 1`,
    [idempotencyKey],
  );

  if (existing.rows[0]) {
    return {
      outcome: 'IDEMPOTENT_REPLAY',
      reservation: mapReservationRow(existing.rows[0]),
    };
  }

  const lockAcquired = await acquireSeatLock(
    seatId,
    userId,
    SEAT_LOCK_TTL_SECONDS,
    redisClient,
  );

  if (!lockAcquired) {
    return {
      outcome: 'LOCK_CONFLICT',
      message: 'Seat is currently held by another user',
    };
  }

  let client: pg.PoolClient | undefined;
  let inTransaction = false;

  try {
    client = await dbPool.connect();
    await client.query('BEGIN');
    inTransaction = true;

    const seatUpdate = await client.query<{ id: string }>(
      `UPDATE seats
       SET status = 'RESERVED', version = version + 1
       WHERE id = $1 AND status = 'AVAILABLE'
       RETURNING id`,
      [seatId],
    );

    if (seatUpdate.rowCount === 0) {
      await client.query('ROLLBACK');
      inTransaction = false;
      await releaseSeatLock(seatId, userId, redisClient);
      return {
        outcome: 'SEAT_UNAVAILABLE',
        message: 'Seat is no longer available',
      };
    }

    const insertResult = await client.query<ReservationRow>(
      `INSERT INTO reservations (user_id, seat_id, idempotency_key, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() + INTERVAL '10 minutes')
       RETURNING id, user_id, seat_id, idempotency_key, stripe_session_id, status, expires_at, created_at`,
      [userId, seatId, idempotencyKey],
    );

    await client.query('COMMIT');
    inTransaction = false;

    const createdRow = insertResult.rows[0];
    if (!createdRow) {
      throw new Error('Reservation insert returned no row.');
    }

    return {
      outcome: 'CREATED',
      reservation: mapReservationRow(createdRow),
    };
  } catch (error) {
    if (inTransaction && client) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    await releaseSeatLock(seatId, userId, redisClient).catch(() => undefined);
    throw error;
  } finally {
    client?.release();
  }
}

interface EventSummaryRow {
  id: string;
  title: string;
  venue: string;
  event_date: Date | string;
  total_seats: number;
  available_seats: number;
  reserved_seats: number;
  booked_seats: number;
}

export async function listEvents(dbPool: pg.Pool): Promise<EventSummaryDto[]> {
  const result = await dbPool.query<EventSummaryRow>(
    `SELECT
       e.id,
       e.title,
       e.venue,
       e.event_date,
       e.total_seats,
       COUNT(s.id) FILTER (WHERE s.status = 'AVAILABLE')::int AS available_seats,
       COUNT(s.id) FILTER (WHERE s.status = 'RESERVED')::int AS reserved_seats,
       COUNT(s.id) FILTER (WHERE s.status = 'BOOKED')::int AS booked_seats
     FROM events e
     LEFT JOIN seats s ON s.event_id = e.id
     GROUP BY e.id
     ORDER BY e.event_date ASC`,
  );

  return result.rows.map((row) => ({
    id: row.id,
    title: row.title,
    venue: row.venue,
    eventDate: toIsoString(row.event_date),
    totalSeats: row.total_seats,
    availableSeats: row.available_seats,
    reservedSeats: row.reserved_seats,
    bookedSeats: row.booked_seats,
  }));
}

export async function listAvailableSeats(
  dbPool: pg.Pool,
  eventId: string,
): Promise<AvailableSeatDto[]> {
  const result = await dbPool.query<SeatRow>(
    `SELECT id, event_id, section, row_label, seat_number, price_cents, status, version
     FROM seats
     WHERE event_id = $1 AND status = 'AVAILABLE'
     ORDER BY section ASC, length(row_label) ASC, row_label ASC, seat_number ASC`,
    [eventId],
  );

  return result.rows.map(mapSeatRow);
}
