import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { seatLockKey } from '../src/lib/redisLock.js';
import { ensureDemoEvents } from '../src/modules/storefront/storefront.routes.js';
import type {
  EventDetailResponse,
  EventSeatmapResponse,
  SimulateRushResponse,
  UserReservationsResponse,
  VerifyTicketResponse,
} from '../src/modules/storefront/storefront.types.js';
import {
  createInMemoryTicketQueue,
  generateTicketQrPayload,
  type TicketFulfillmentQueue,
} from '../src/workers/ticketWorker.js';
import {
  createTestInfrastructure,
  type TestInfrastructure,
} from './helpers/testInfra.js';

describe('FlashTix storefront routes, static UI serving, and end-to-end flows', () => {
  let infra: TestInfrastructure;
  let app: FastifyInstance;
  let ticketQueue: TicketFulfillmentQueue;

  beforeAll(async () => {
    infra = await createTestInfrastructure();
    ticketQueue = createInMemoryTicketQueue();

    app = buildApp({
      dbPool: infra.dbPool,
      redisClient: infra.redisClient,
      ticketQueue,
      logger: false,
    });
    await app.ready();
  });

  beforeEach(async () => {
    await infra.cleanup();
    await infra.dbPool.query('TRUNCATE TABLE reservations, seats, events CASCADE');
  });

  afterAll(async () => {
    await app.close();
    await ticketQueue.close();
  });

  it('serves the interactive HTML shell, static assets, favicon, and JSON service status', async () => {
    const htmlRes = await app.inject({
      method: 'GET',
      url: '/',
      headers: {
        accept: 'text/html,application/xhtml+xml',
      },
    });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.headers['content-type']).toContain('text/html');
    expect(htmlRes.body).toContain('id="events-grid"');
    expect(htmlRes.body).toContain('id="seatmap-container"');
    expect(htmlRes.body).toContain('id="hold-cart-panel"');

    const cssRes = await app.inject({
      method: 'GET',
      url: '/styles.css',
    });
    expect(cssRes.statusCode).toBe(200);
    expect(cssRes.headers['content-type']).toContain('text/css');
    expect(cssRes.body).toContain('.seat-available');

    const jsRes = await app.inject({
      method: 'GET',
      url: '/app.js',
    });
    expect(jsRes.statusCode).toBe(200);
    expect(jsRes.headers['content-type']).toContain('application/javascript');
    expect(jsRes.body).toContain('/api/events');

    const faviconRes = await app.inject({
      method: 'GET',
      url: '/favicon.svg',
    });
    expect(faviconRes.statusCode).toBe(200);
    expect(faviconRes.headers['content-type']).toContain('image/svg+xml');
    expect(faviconRes.body).toContain('<svg');

    const jsonRes = await app.inject({
      method: 'GET',
      url: '/',
      headers: {
        accept: 'application/json',
      },
    });
    expect(jsonRes.statusCode).toBe(200);
    expect(jsonRes.headers['content-type']).toContain('application/json');
    const jsonBody = jsonRes.json<{
      service: string;
      status: string;
      endpoints: string[];
      events: unknown[];
    }>();
    expect(jsonBody.service).toBe('flashtix');
    expect(jsonBody.status).toBe('running');
    expect(Array.isArray(jsonBody.endpoints)).toBe(true);
    expect(Array.isArray(jsonBody.events)).toBe(true);
  });

  it('populates showcase demo events idempotently, creates custom events, and distinguishes seatmap vs available seats', async () => {
    await ensureDemoEvents(infra.dbPool);
    const firstList = await app.inject({ method: 'GET', url: '/api/events' });
    expect(firstList.statusCode).toBe(200);
    const firstBody = firstList.json<{ count: number; events: Array<{ id: string; title: string }> }>();
    expect(firstBody.count).toBeGreaterThanOrEqual(2);

    // Second call must be idempotent (no duplicates)
    await ensureDemoEvents(infra.dbPool);
    const secondList = await app.inject({ method: 'GET', url: '/api/events' });
    expect(secondList.statusCode).toBe(200);
    const secondBody = secondList.json<{ count: number; events: Array<{ id: string; title: string }> }>();
    expect(secondBody.count).toBe(firstBody.count);

    // Create a custom event with 2 sections (2*3 + 2*4 = 14 seats)
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        title: 'Quantum Synth Live',
        venue: 'Pulse Pavilion',
        eventDate: '2027-09-15T20:00:00Z',
        sections: [
          { section: 'VIP', rows: 2, seatsPerRow: 3, priceCents: 20000 },
          { section: 'GA', rows: 2, seatsPerRow: 4, priceCents: 9500 },
        ],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdEvent = createRes.json<{
      event: {
        id: string;
        title: string;
        totalSeats: number;
        availableSeats: number;
        reservedSeats: number;
        bookedSeats: number;
      };
    }>().event;
    expect(createdEvent.title).toBe('Quantum Synth Live');
    expect(createdEvent.totalSeats).toBe(14);
    expect(createdEvent.availableSeats).toBe(14);
    expect(createdEvent.reservedSeats).toBe(0);
    expect(createdEvent.bookedSeats).toBe(0);

    // Fetch VIP seatmap to pick 2 seats: one to reserve, one to book
    const vipMapBefore = await app.inject({
      method: 'GET',
      url: `/api/events/${createdEvent.id}/seatmap?section=VIP`,
    });
    expect(vipMapBefore.statusCode).toBe(200);
    const vipBeforeBody = vipMapBefore.json<EventSeatmapResponse>();
    expect(vipBeforeBody.section).toBe('VIP');
    expect(vipBeforeBody.count).toBe(6);

    const seatToReserve = vipBeforeBody.seats[0];
    const seatToBook = vipBeforeBody.seats[1];
    const userId = randomUUID();

    const reserveRes1 = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: { 'idempotency-key': `idem-${randomUUID()}` },
      payload: { seatId: seatToReserve.id, userId },
    });
    expect(reserveRes1.statusCode).toBe(201);

    const reserveRes2 = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: { 'idempotency-key': `idem-${randomUUID()}` },
      payload: { seatId: seatToBook.id, userId },
    });
    expect(reserveRes2.statusCode).toBe(201);
    const res2Id = reserveRes2.json<{ id: string }>().id;

    const confirmRes = await app.inject({
      method: 'POST',
      url: `/api/reservations/${res2Id}/confirm`,
      payload: { userId },
    });
    expect(confirmRes.statusCode).toBe(200);

    // Check GET /api/events/:eventId counts
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/events/${createdEvent.id}`,
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json<EventDetailResponse>();
    expect(detail.event.totalSeats).toBe(14);
    expect(detail.event.availableSeats).toBe(12);
    expect(detail.event.reservedSeats).toBe(1);
    expect(detail.event.bookedSeats).toBe(1);

    const vipSummary = detail.sections.find((s) => s.section === 'VIP');
    expect(vipSummary).toMatchObject({
      section: 'VIP',
      totalSeats: 6,
      availableSeats: 4,
      reservedSeats: 1,
      bookedSeats: 1,
    });

    // Check GET /api/events/:eventId/seatmap?section=VIP includes AVAILABLE, RESERVED, and BOOKED
    const vipMapAfter = await app.inject({
      method: 'GET',
      url: `/api/events/${createdEvent.id}/seatmap?section=VIP`,
    });
    expect(vipMapAfter.statusCode).toBe(200);
    const vipAfterBody = vipMapAfter.json<EventSeatmapResponse>();
    expect(vipAfterBody.count).toBe(6);
    const statusById = new Map(vipAfterBody.seats.map((s) => [s.id, s.status]));
    expect(statusById.get(seatToReserve.id)).toBe('RESERVED');
    expect(statusById.get(seatToBook.id)).toBe('BOOKED');
    expect(vipAfterBody.seats.filter((s) => s.status === 'AVAILABLE')).toHaveLength(4);

    // Check GET /api/events/:eventId/seats still returns ONLY AVAILABLE seats
    const availableSeatsRes = await app.inject({
      method: 'GET',
      url: `/api/events/${createdEvent.id}/seats`,
    });
    expect(availableSeatsRes.statusCode).toBe(200);
    const availableSeatsBody = availableSeatsRes.json<{
      eventId: string;
      count: number;
      seats: Array<{ id: string; status: string }>;
    }>();
    expect(availableSeatsBody.count).toBe(12);
    expect(availableSeatsBody.seats.every((s) => s.status === 'AVAILABLE')).toBe(true);
    expect(availableSeatsBody.seats.some((s) => s.id === seatToReserve.id)).toBe(false);
    expect(availableSeatsBody.seats.some((s) => s.id === seatToBook.id)).toBe(false);
  });

  it('completes full booking lifecycle from hold to confirmation, Redis lock release, and QR gate verification', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        title: 'Midnight Jazz Showcase',
        venue: 'Velvet Room',
        eventDate: '2027-10-05T21:00:00Z',
        sections: [{ section: 'MAIN', rows: 1, seatsPerRow: 3, priceCents: 11000 }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const eventId = createRes.json<{ event: { id: string } }>().event.id;

    const seatmapRes = await app.inject({
      method: 'GET',
      url: `/api/events/${eventId}/seatmap?section=MAIN`,
    });
    const seatId = seatmapRes.json<EventSeatmapResponse>().seats[0].id;
    const userId = randomUUID();

    // 1. Reserve seat
    const reserveRes = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: { 'idempotency-key': `idem-${randomUUID()}` },
      payload: { seatId, userId },
    });
    expect(reserveRes.statusCode).toBe(201);
    const reservationId = reserveRes.json<{ id: string }>().id;

    // 2. Verify PENDING appears in GET /api/users/:userId/reservations
    const pendingListRes = await app.inject({
      method: 'GET',
      url: `/api/users/${userId}/reservations`,
    });
    expect(pendingListRes.statusCode).toBe(200);
    const pendingList = pendingListRes.json<UserReservationsResponse>();
    expect(pendingList.count).toBe(1);
    expect(pendingList.reservations[0]).toMatchObject({
      id: reservationId,
      seatId,
      status: 'PENDING',
      qrPayload: null,
    });

    // Wrong user cannot confirm (403)
    const forbiddenRes = await app.inject({
      method: 'POST',
      url: `/api/reservations/${reservationId}/confirm`,
      payload: { userId: randomUUID() },
    });
    expect(forbiddenRes.statusCode).toBe(403);

    // 3. Confirm reservation
    const confirmRes = await app.inject({
      method: 'POST',
      url: `/api/reservations/${reservationId}/confirm`,
      payload: { userId },
    });
    expect(confirmRes.statusCode).toBe(200);
    const confirmBody = confirmRes.json<{
      status: string;
      reservationId: string;
      seatId: string;
      qrPayload: string;
    }>();

    const expectedQr = generateTicketQrPayload({ reservationId, seatId, userId });
    expect(confirmBody).toEqual({
      status: 'confirmed',
      reservationId,
      seatId,
      qrPayload: expectedQr,
    });

    // Seat is BOOKED and Redis lock is released
    const seatRow = await infra.dbPool.query<{ status: string }>(
      'SELECT status FROM seats WHERE id = $1',
      [seatId],
    );
    expect(seatRow.rows[0]?.status).toBe('BOOKED');
    expect(await infra.redisClient.get(seatLockKey(seatId))).toBeNull();

    // Confirmed reservation now includes qrPayload in user reservations
    const confirmedListRes = await app.inject({
      method: 'GET',
      url: `/api/users/${userId}/reservations`,
    });
    const confirmedList = confirmedListRes.json<UserReservationsResponse>();
    expect(confirmedList.reservations[0]?.status).toBe('CONFIRMED');
    expect(confirmedList.reservations[0]?.qrPayload).toBe(expectedQr);

    // 4. Verify valid QR payload at gate
    const verifyValidRes = await app.inject({
      method: 'GET',
      url: `/api/tickets/verify?payload=${encodeURIComponent(expectedQr)}`,
    });
    expect(verifyValidRes.statusCode).toBe(200);
    const verifyValid = verifyValidRes.json<VerifyTicketResponse>();
    expect(verifyValid.valid).toBe(true);
    expect(verifyValid.ticket).toMatchObject({
      reservationId,
      userId,
      eventTitle: 'Midnight Jazz Showcase',
      venue: 'Velvet Room',
      section: 'MAIN',
      rowLabel: '1',
      seatNumber: 1,
      priceCents: 11000,
      confirmedStatus: 'CONFIRMED',
    });

    // 5. Tampered signature must fail verification
    const tamperedQr = `${expectedQr.slice(0, -1)}${expectedQr.endsWith('0') ? '1' : '0'}`;
    const verifyTamperedRes = await app.inject({
      method: 'GET',
      url: `/api/tickets/verify?payload=${encodeURIComponent(tamperedQr)}`,
    });
    expect(verifyTamperedRes.statusCode).toBe(200);
    const verifyTampered = verifyTamperedRes.json<VerifyTicketResponse>();
    expect(verifyTampered.valid).toBe(false);
    expect(verifyTampered.reason).toBeTruthy();
  });

  it('cancels a PENDING hold, marks it FAILED, restores seat to AVAILABLE, and releases Redis lock for another buyer', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        title: 'Acoustic Sessions',
        venue: 'Echo Loft',
        eventDate: '2027-11-01T19:00:00Z',
        sections: [{ section: 'A', rows: 1, seatsPerRow: 2, priceCents: 8500 }],
      },
    });
    const eventId = createRes.json<{ event: { id: string } }>().event.id;
    const seatId = (
      await app.inject({ method: 'GET', url: `/api/events/${eventId}/seatmap?section=A` })
    ).json<EventSeatmapResponse>().seats[0].id;

    const userA = randomUUID();
    const userB = randomUUID();

    const reserveA = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: { 'idempotency-key': `idem-${randomUUID()}` },
      payload: { seatId, userId: userA },
    });
    expect(reserveA.statusCode).toBe(201);
    const reservationAId = reserveA.json<{ id: string }>().id;

    // Cancel by userA
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/reservations/${reservationAId}/cancel`,
      payload: { userId: userA },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json()).toEqual({
      status: 'cancelled',
      reservationId: reservationAId,
      seatId,
    });

    const resRow = await infra.dbPool.query<{ status: string }>(
      'SELECT status FROM reservations WHERE id = $1',
      [reservationAId],
    );
    expect(resRow.rows[0]?.status).toBe('FAILED');

    const seatRow = await infra.dbPool.query<{ status: string }>(
      'SELECT status FROM seats WHERE id = $1',
      [seatId],
    );
    expect(seatRow.rows[0]?.status).toBe('AVAILABLE');
    expect(await infra.redisClient.get(seatLockKey(seatId))).toBeNull();

    // Another user can now reserve the exact same seat
    const reserveB = await app.inject({
      method: 'POST',
      url: '/api/reservations',
      headers: { 'idempotency-key': `idem-${randomUUID()}` },
      payload: { seatId, userId: userB },
    });
    expect(reserveB.statusCode).toBe(201);
  });

  it('runs the flash-sale rush lab with 30 contenders and guarantees exactly 1 winner and zero oversell', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        title: 'Flash Rush Arena Night',
        venue: 'Thunder Dome',
        eventDate: '2027-12-12T20:00:00Z',
        sections: [{ section: 'FLOOR', rows: 1, seatsPerRow: 5, priceCents: 15000 }],
      },
    });
    const eventId = createRes.json<{ event: { id: string } }>().event.id;

    const rushRes = await app.inject({
      method: 'POST',
      url: `/api/events/${eventId}/simulate-rush`,
      payload: { contenders: 30 },
    });
    expect(rushRes.statusCode).toBe(200);

    const rushBody = rushRes.json<SimulateRushResponse>();
    expect(rushBody.contenders).toBe(30);
    expect(rushBody.createdCount).toBe(1);
    expect(rushBody.conflictCount).toBe(29);
    expect(rushBody.zeroOversellVerified).toBe(true);
    expect(rushBody.winnerReservationId).toBeTruthy();
    expect(rushBody.durationMs).toBeGreaterThanOrEqual(1);
  });

  it('executes manual maintenance sweep and returns expiredCount and reservationIds', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        title: 'Late Night Encore',
        venue: 'Metro Stage',
        eventDate: '2027-12-20T22:00:00Z',
        sections: [{ section: 'MAIN', rows: 1, seatsPerRow: 2, priceCents: 7500 }],
      },
    });
    const eventId = createRes.json<{ event: { id: string } }>().event.id;
    const seatId = (
      await app.inject({ method: 'GET', url: `/api/events/${eventId}/seatmap?section=MAIN` })
    ).json<EventSeatmapResponse>().seats[0].id;

    // Seed an already-expired PENDING hold directly in Postgres
    await infra.dbPool.query(
      `UPDATE seats SET status = 'RESERVED', version = version + 1 WHERE id = $1`,
      [seatId],
    );
    const expiredRes = await infra.dbPool.query<{ id: string }>(
      `INSERT INTO reservations (user_id, seat_id, idempotency_key, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() - INTERVAL '2 minutes')
       RETURNING id`,
      [randomUUID(), seatId, `expired-${randomUUID()}`],
    );
    const expiredReservationId = expiredRes.rows[0].id;

    const sweepRes = await app.inject({
      method: 'POST',
      url: '/api/maintenance/sweep',
    });
    expect(sweepRes.statusCode).toBe(200);
    expect(sweepRes.json()).toEqual({
      expiredCount: 1,
      reservationIds: [expiredReservationId],
    });
  });
});
