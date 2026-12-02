import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { acquireSeatLock, releaseSeatLock, seatLockKey } from '../src/lib/redisLock.js';
import type {
  AvailableSeatDto,
  ReservationDto,
} from '../src/modules/reservations/reservations.types.js';
import {
  createTestInfrastructure,
  type TestInfrastructure,
} from './helpers/testInfra.js';

describe('high-concurrency seat reservation engine', () => {
  let infra: TestInfrastructure;
  let app: FastifyInstance;
  let eventId: string;
  let targetSeatId: string;
  let otherSeatId: string;

  beforeAll(async () => {
    infra = await createTestInfrastructure();
    app = buildApp({
      dbPool: infra.dbPool,
      redisClient: infra.redisClient,
      logger: false,
    });
    await app.ready();
  });

  beforeEach(async () => {
    await infra.cleanup();
    await infra.dbPool.query('TRUNCATE TABLE reservations, seats, events CASCADE');

    const eventResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO events (title, venue, event_date, total_seats)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      ['Concurrency Stress Concert', 'Main Arena', '2027-07-01T20:00:00Z', 2],
    );
    eventId = eventResult.rows[0].id;

    const seatsResult = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO seats (event_id, section, row_label, seat_number, price_cents, status)
       VALUES
         ($1, 'A', '1', 1, 15000, 'AVAILABLE'),
         ($1, 'A', '1', 2, 15000, 'AVAILABLE')
       RETURNING id`,
      [eventId],
    );
    targetSeatId = seatsResult.rows[0].id;
    otherSeatId = seatsResult.rows[1].id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('allows exactly 1 of 50 concurrent POST /api/reservations requests to succeed (201) and rejects 49 (409)', async () => {
    const contenders = Array.from({ length: 50 }, (_, index) => ({
      userId: randomUUID(),
      idempotencyKey: `stress-key-${index}-${randomUUID()}`,
    }));

    const responses = await Promise.all(
      contenders.map(({ userId, idempotencyKey }) =>
        app.inject({
          method: 'POST',
          url: '/api/reservations',
          headers: {
            'idempotency-key': idempotencyKey,
          },
          payload: {
            seatId: targetSeatId,
            userId,
          },
        }),
      ),
    );

    const createdResponses = responses.filter((res) => res.statusCode === 201);
    const conflictResponses = responses.filter((res) => res.statusCode === 409);

    expect(createdResponses).toHaveLength(1);
    expect(conflictResponses).toHaveLength(49);

    const winnerPayload = createdResponses[0].json<ReservationDto>();
    expect(winnerPayload.seatId).toBe(targetSeatId);
    expect(winnerPayload.status).toBe('PENDING');

    const reservationCountResult = await infra.dbPool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM reservations',
    );
    expect(Number(reservationCountResult.rows[0].count)).toBe(1);

    const seatRow = await infra.dbPool.query<{ status: string; version: number }>(
      'SELECT status, version FROM seats WHERE id = $1',
      [targetSeatId],
    );
    expect(seatRow.rows[0]).toEqual({ status: 'RESERVED', version: 2 });

    // Replaying the winning Idempotency-Key returns 200 OK with the existing reservation
    const replay = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: {
        'idempotency-key': winnerPayload.idempotencyKey,
      },
      payload: {
        seatId: targetSeatId,
        userId: winnerPayload.userId,
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json<ReservationDto>().id).toBe(winnerPayload.id);

    const countAfterReplay = await infra.dbPool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM reservations',
    );
    expect(Number(countAfterReplay.rows[0].count)).toBe(1);
  });

  it('enforces Lua lock ownership on releaseSeatLock and cleans up lock on DB seat conflict', async () => {
    const ownerId = randomUUID();
    const intruderId = randomUUID();

    expect(await acquireSeatLock(targetSeatId, ownerId, 600, infra.redisClient)).toBe(true);
    expect(await acquireSeatLock(targetSeatId, intruderId, 600, infra.redisClient)).toBe(false);

    // Intruder cannot release owner's lock
    expect(await releaseSeatLock(targetSeatId, intruderId, infra.redisClient)).toBe(false);
    expect(await infra.redisClient.get(seatLockKey(targetSeatId))).toBe(ownerId);

    // Owner releases their own lock
    expect(await releaseSeatLock(targetSeatId, ownerId, infra.redisClient)).toBe(true);
    expect(await infra.redisClient.get(seatLockKey(targetSeatId))).toBeNull();

    // Mark seat RESERVED directly in DB with no Redis lock present; POST must rollback & release lock
    await infra.dbPool.query(
      "UPDATE seats SET status = 'RESERVED', version = version + 1 WHERE id = $1",
      [targetSeatId],
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: { 'idempotency-key': `conflict-${randomUUID()}` },
      payload: { seatId: targetSeatId, userId: intruderId },
    });

    expect(response.statusCode).toBe(409);
    expect(await infra.redisClient.get(seatLockKey(targetSeatId))).toBeNull();
  });

  it('lists only AVAILABLE seats via GET /api/events/:eventId/seats', async () => {
    const initial = await app.inject({
      method: 'GET',
      url: `/api/events/${eventId}/seats`,
    });
    expect(initial.statusCode).toBe(200);
    const initialBody = initial.json<{
      eventId: string;
      count: number;
      seats: AvailableSeatDto[];
    }>();
    expect(initialBody.eventId).toBe(eventId);
    expect(initialBody.count).toBe(2);

    const reserveRes = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: { 'idempotency-key': `list-${randomUUID()}` },
      payload: { seatId: targetSeatId, userId: randomUUID() },
    });
    expect(reserveRes.statusCode).toBe(201);

    const afterReserve = await app.inject({
      method: 'GET',
      url: `/api/events/${eventId}/seats`,
    });
    expect(afterReserve.statusCode).toBe(200);
    const afterBody = afterReserve.json<{
      eventId: string;
      count: number;
      seats: AvailableSeatDto[];
    }>();
    expect(afterBody.count).toBe(1);
    expect(afterBody.seats[0].id).toBe(otherSeatId);
    expect(afterBody.seats[0].status).toBe('AVAILABLE');
  });
});
