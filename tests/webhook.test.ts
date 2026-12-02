import { randomUUID } from 'node:crypto';
import type { JobsOptions } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TEST_STRIPE_WEBHOOK_SECRET } from '../src/config.js';
import { acquireSeatLock, seatLockKey } from '../src/lib/redisLock.js';
import { sweepExpiredReservations } from '../src/workers/expirationSweeper.js';
import {
  createTicketQueue,
  generateTicketQrPayload,
  processTicketFulfillmentJob,
  type TicketFulfillmentJobData,
  type TicketFulfillmentQueue,
} from '../src/workers/ticketWorker.js';
import {
  createTestInfrastructure,
  type TestInfrastructure,
} from './helpers/testInfra.js';

interface RecordedJob {
  name: string;
  data: TicketFulfillmentJobData;
  opts?: JobsOptions;
}

class RecordingTicketQueue implements TicketFulfillmentQueue {
  public readonly jobs: RecordedJob[] = [];
  private readonly delegate?: TicketFulfillmentQueue;

  constructor(delegate?: TicketFulfillmentQueue) {
    this.delegate = delegate;
  }

  async add(
    name: string,
    data: TicketFulfillmentJobData,
    opts?: JobsOptions,
  ): Promise<{ id?: string }> {
    this.jobs.push({ name, data, opts });
    if (this.delegate) {
      return this.delegate.add(name, data, opts);
    }
    return { id: opts?.jobId ?? `recorded-${this.jobs.length}` };
  }

  clear(): void {
    this.jobs.length = 0;
  }

  async close(): Promise<void> {
    if (this.delegate) {
      await this.delegate.close();
    }
  }
}

describe('Stripe webhooks, ticket fulfillment worker, and expiration sweeper', () => {
  const stripe = new Stripe('stripe-unused-key-test-signing-only');

  let infra: TestInfrastructure;
  let app: FastifyInstance;
  let ticketQueue: RecordingTicketQueue;

  let previousNodeEnv: string | undefined;
  let previousStripeWebhookSecret: string | undefined;

  let eventId: string;
  let reservedSeatId: string;

  beforeAll(async () => {
    previousNodeEnv = process.env.NODE_ENV;
    previousStripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    process.env.NODE_ENV = 'test';
    delete process.env.STRIPE_WEBHOOK_SECRET;

    infra = await createTestInfrastructure();
    const liveQueue = infra.mode === 'live' ? createTicketQueue() : undefined;
    ticketQueue = new RecordingTicketQueue(liveQueue);

    app = buildApp({
      dbPool: infra.dbPool,
      redisClient: infra.redisClient,
      ticketQueue,
      logger: false,
    });
    await app.ready();
  });

  beforeEach(async () => {
    ticketQueue.clear();
    await infra.cleanup();
    await infra.dbPool.query('TRUNCATE TABLE reservations, seats, events CASCADE');

    const eventResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO events (title, venue, event_date, total_seats)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      ['Webhook Integration Concert', 'Grand Hall', '2027-08-15T20:00:00Z', 2],
    );
    eventId = eventResult.rows[0].id;

    const seatResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO seats (event_id, section, row_label, seat_number, price_cents, status)
       VALUES ($1, 'A', '1', 1, 12500, 'RESERVED')
       RETURNING id`,
      [eventId],
    );
    reservedSeatId = seatResult.rows[0].id;
  });

  afterAll(async () => {
    await app.close();
    await ticketQueue.close();

    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }

    if (previousStripeWebhookSecret === undefined) {
      delete process.env.STRIPE_WEBHOOK_SECRET;
    } else {
      process.env.STRIPE_WEBHOOK_SECRET = previousStripeWebhookSecret;
    }
  });

  it('handles parallel duplicate checkout.session.completed webhooks idempotently and enqueues exactly 1 fulfillment job', async () => {
    const userId = randomUUID();
    const stripeSessionId = `cs_local_${randomUUID()}`;

    await acquireSeatLock(reservedSeatId, userId, 600, infra.redisClient);

    const reservationResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO reservations (user_id, seat_id, idempotency_key, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() + INTERVAL '10 minutes')
       RETURNING id`,
      [userId, reservedSeatId, `idem-${randomUUID()}`],
    );
    const reservationId = reservationResult.rows[0].id;

    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`,
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: stripeSessionId,
          object: 'checkout.session',
          metadata: {
            reservationId,
          },
        },
      },
    });

    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: TEST_STRIPE_WEBHOOK_SECRET,
    });

    const [resA, resB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signature,
        },
        payload,
      }),
      app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signature,
        },
        payload,
      }),
    ]);

    expect(resA.statusCode).toBe(200);
    expect(resB.statusCode).toBe(200);

    const bodyA = resA.json<{ received: boolean; status: string }>();
    const bodyB = resB.json<{ received: boolean; status: string }>();
    expect(bodyA.received).toBe(true);
    expect(bodyB.received).toBe(true);
    expect([bodyA.status, bodyB.status].sort()).toEqual(['already_confirmed', 'confirmed']);

    const seatRow = await infra.dbPool.query<{ status: string; version: number }>(
      'SELECT status, version FROM seats WHERE id = $1',
      [reservedSeatId],
    );
    expect(seatRow.rows[0]).toEqual({ status: 'BOOKED', version: 2 });

    const reservationRow = await infra.dbPool.query<{
      status: string;
      stripe_session_id: string | null;
    }>('SELECT status, stripe_session_id FROM reservations WHERE id = $1', [reservationId]);
    expect(reservationRow.rows[0]).toEqual({
      status: 'CONFIRMED',
      stripe_session_id: stripeSessionId,
    });

    expect(await infra.redisClient.get(seatLockKey(reservedSeatId))).toBeNull();

    expect(ticketQueue.jobs).toHaveLength(1);
    const [enqueued] = ticketQueue.jobs;
    expect(enqueued.name).toBe('fulfill-ticket');
    expect(enqueued.data).toEqual({
      reservationId,
      seatId: reservedSeatId,
      userId,
      stripeSessionId,
    });
    expect(enqueued.opts?.attempts).toBe(3);
    expect(enqueued.opts?.backoff).toMatchObject({ type: 'exponential' });
    expect(enqueued.opts?.jobId).toBe(`ticket-${reservationId}`);
  });

  it('rejects requests with missing or invalid stripe-signature with 400', async () => {
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`,
      object: 'event',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: `cs_local_${randomUUID()}`,
          object: 'checkout.session',
          metadata: {
            reservationId: randomUUID(),
          },
        },
      },
    });

    const missingHeaderRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
      },
      payload,
    });
    expect(missingHeaderRes.statusCode).toBe(400);

    const invalidSignatureRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': 't=1700000000,v1=invalid-signature-digest',
      },
      payload,
    });
    expect(invalidSignatureRes.statusCode).toBe(400);

    expect(ticketQueue.jobs).toHaveLength(0);
  });

  it('processes ticket fulfillment jobs with deterministic SHA-256 QR payloads and simulated email logging', async () => {
    const reservationId = randomUUID();
    const seatId = randomUUID();
    const userId = randomUUID();

    const qrFirst = generateTicketQrPayload({ reservationId, seatId, userId });
    const qrSecond = generateTicketQrPayload({ reservationId, seatId, userId });

    expect(qrFirst).toBe(qrSecond);
    expect(qrFirst).toMatch(
      new RegExp(`^flashtix://ticket/${reservationId}\\?sig=[0-9a-f]{64}$`),
    );

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const result = await processTicketFulfillmentJob({
        id: `ticket-${reservationId}`,
        attemptsMade: 0,
        data: {
          reservationId,
          seatId,
          userId,
          stripeSessionId: `cs_local_${randomUUID()}`,
        },
      });

      expect(result.qrPayload).toBe(qrFirst);
      expect(Number.isNaN(Date.parse(result.deliveredAt))).toBe(false);
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('Simulated ticket email delivery'),
        expect.objectContaining({
          reservationId,
          seatId,
          userId,
          qrPayload: qrFirst,
          attempt: 1,
        }),
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('expires overdue PENDING reservations and frees seats while keeping active PENDING reservations intact', async () => {
    const activeSeatResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO seats (event_id, section, row_label, seat_number, price_cents, status)
       VALUES ($1, 'A', '1', 2, 12500, 'RESERVED')
       RETURNING id`,
      [eventId],
    );
    const activeSeatId = activeSeatResult.rows[0].id;

    const expiredUserId = randomUUID();
    const activeUserId = randomUUID();

    await acquireSeatLock(reservedSeatId, expiredUserId, 600, infra.redisClient);
    await acquireSeatLock(activeSeatId, activeUserId, 600, infra.redisClient);

    const expiredResResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO reservations (user_id, seat_id, idempotency_key, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() - INTERVAL '1 minute')
       RETURNING id`,
      [expiredUserId, reservedSeatId, `expired-${randomUUID()}`],
    );
    const expiredReservationId = expiredResResult.rows[0].id;

    const activeResResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO reservations (user_id, seat_id, idempotency_key, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() + INTERVAL '9 minutes')
       RETURNING id`,
      [activeUserId, activeSeatId, `active-${randomUUID()}`],
    );
    const activeReservationId = activeResResult.rows[0].id;

    const sweepResult = await sweepExpiredReservations(infra.dbPool, infra.redisClient);

    expect(sweepResult.expiredCount).toBe(1);
    expect(sweepResult.reservationIds).toEqual([expiredReservationId]);

    const reservationsAfter = await infra.dbPool.query<{ id: string; status: string }>(
      'SELECT id, status FROM reservations WHERE id = ANY($1::uuid[])',
      [[expiredReservationId, activeReservationId]],
    );
    const statusByReservation = new Map(
      reservationsAfter.rows.map((row) => [row.id, row.status]),
    );
    expect(statusByReservation.get(expiredReservationId)).toBe('EXPIRED');
    expect(statusByReservation.get(activeReservationId)).toBe('PENDING');

    const seatsAfter = await infra.dbPool.query<{ id: string; status: string; version: number }>(
      'SELECT id, status, version FROM seats WHERE id = ANY($1::uuid[])',
      [[reservedSeatId, activeSeatId]],
    );
    const seatById = new Map(seatsAfter.rows.map((row) => [row.id, row]));
    expect(seatById.get(reservedSeatId)).toEqual({
      id: reservedSeatId,
      status: 'AVAILABLE',
      version: 2,
    });
    expect(seatById.get(activeSeatId)).toEqual({
      id: activeSeatId,
      status: 'RESERVED',
      version: 1,
    });

    expect(await infra.redisClient.get(seatLockKey(reservedSeatId))).toBeNull();
    expect(await infra.redisClient.get(seatLockKey(activeSeatId))).toBe(activeUserId);
  });
});
