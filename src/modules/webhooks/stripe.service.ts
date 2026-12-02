import type { Redis } from 'ioredis';
import type pg from 'pg';
import { releaseSeatLock } from '../../lib/redisLock.js';
import type { ReservationStatus } from '../reservations/reservations.types.js';
import {
  enqueueTicketFulfillment,
  type TicketFulfillmentQueue,
} from '../../workers/ticketWorker.js';

interface ConfirmedReservationRow {
  id: string;
  user_id: string;
  seat_id: string;
  stripe_session_id: string | null;
}

export interface HandleCheckoutSessionCompletedInput {
  dbPool: pg.Pool;
  redisClient: Redis;
  getTicketQueue: () => TicketFulfillmentQueue;
  reservationId: string;
  stripeSessionId: string | null;
}

export type CheckoutCompletionResult =
  | { status: 'confirmed'; reservationId: string; seatId: string }
  | { status: 'already_confirmed' }
  | { status: 'not_found' }
  | { status: 'not_pending' };

export async function handleCheckoutSessionCompleted(
  input: HandleCheckoutSessionCompletedInput,
): Promise<CheckoutCompletionResult> {
  const { dbPool, redisClient, getTicketQueue, reservationId, stripeSessionId } = input;

  let client: pg.PoolClient | undefined;
  let inTransaction = false;
  let confirmedRow: ConfirmedReservationRow | undefined;

  try {
    client = await dbPool.connect();
    await client.query('BEGIN');
    inTransaction = true;

    const reservationUpdate = await client.query<ConfirmedReservationRow>(
      `UPDATE reservations
       SET status = 'CONFIRMED',
           stripe_session_id = COALESCE($2, stripe_session_id)
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id, user_id, seat_id, stripe_session_id`,
      [reservationId, stripeSessionId],
    );

    if (reservationUpdate.rowCount === 0 || !reservationUpdate.rows[0]) {
      const existing = await client.query<{ status: ReservationStatus }>(
        `SELECT status
         FROM reservations
         WHERE id = $1
         LIMIT 1`,
        [reservationId],
      );

      await client.query('COMMIT');
      inTransaction = false;

      const existingRow = existing.rows[0];
      if (!existingRow) {
        return { status: 'not_found' };
      }

      if (existingRow.status === 'CONFIRMED') {
        return { status: 'already_confirmed' };
      }

      return { status: 'not_pending' };
    }

    confirmedRow = reservationUpdate.rows[0];

    const seatUpdate = await client.query<{ id: string }>(
      `UPDATE seats
       SET status = 'BOOKED', version = version + 1
       WHERE id = $1 AND status IN ('RESERVED', 'AVAILABLE')
       RETURNING id`,
      [confirmedRow.seat_id],
    );

    if (seatUpdate.rowCount === 0) {
      throw new Error(
        `Seat ${confirmedRow.seat_id} could not be booked for reservation ${reservationId}.`,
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

  await enqueueTicketFulfillment(
    {
      reservationId: confirmedRow.id,
      seatId: confirmedRow.seat_id,
      userId: confirmedRow.user_id,
      stripeSessionId: confirmedRow.stripe_session_id,
    },
    getTicketQueue(),
  );

  await releaseSeatLock(confirmedRow.seat_id, confirmedRow.user_id, redisClient).catch(
    () => undefined,
  );

  return {
    status: 'confirmed',
    reservationId: confirmedRow.id,
    seatId: confirmedRow.seat_id,
  };
}
