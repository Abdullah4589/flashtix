import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { releaseSeatLock } from '../../lib/redisLock.js';
import { sweepExpiredReservations } from '../../workers/expirationSweeper.js';
import {
  enqueueTicketFulfillment,
  generateTicketQrPayload,
  type TicketFulfillmentQueue,
} from '../../workers/ticketWorker.js';
import { reserveSeat } from '../reservations/reservations.service.js';
import type {
  EventSummaryDto,
  ReservationStatus,
  SeatStatus,
} from '../reservations/reservations.types.js';
import type {
  CreateEventBody,
  CreateEventSectionInput,
  EventDetailResponse,
  EventSeatmapResponse,
  SeatmapSeatDto,
  SectionSummaryDto,
  SimulateRushResponse,
  UserReservationItemDto,
  UserReservationsResponse,
  VerifyTicketResponse,
} from './storefront.types.js';

const DEFAULT_CREATE_EVENT_SECTIONS: CreateEventSectionInput[] = [
  { section: 'VIP', rows: 4, seatsPerRow: 20, priceCents: 18_000 },
  { section: 'A', rows: 8, seatsPerRow: 25, priceCents: 12_000 },
  { section: 'B', rows: 8, seatsPerRow: 25, priceCents: 7_500 },
];

interface DemoEventDefinition {
  title: string;
  venue: string;
  eventDate: string;
  sections: CreateEventSectionInput[];
}

const DEMO_EVENTS: DemoEventDefinition[] = [
  {
    title: 'Solaris Symphony: Orchestral Sci-Fi Night',
    venue: 'Grand Celestial Hall',
    eventDate: '2027-07-22T20:00:00Z',
    sections: [
      { section: 'VIP', rows: 4, seatsPerRow: 20, priceCents: 18_500 },
      { section: 'ORCH', rows: 8, seatsPerRow: 25, priceCents: 13_500 },
      { section: 'BALC', rows: 8, seatsPerRow: 25, priceCents: 8_500 },
    ],
  },
  {
    title: 'Apex Cyber League: World Finals 2027',
    venue: 'Nexus Esports Colosseum',
    eventDate: '2027-08-10T18:00:00Z',
    sections: [
      { section: 'FLOOR', rows: 5, seatsPerRow: 20, priceCents: 21_000 },
      { section: 'LOWER', rows: 10, seatsPerRow: 25, priceCents: 12_500 },
      { section: 'UPPER', rows: 10, seatsPerRow: 25, priceCents: 6_500 },
    ],
  },
];

const TICKET_PAYLOAD_REGEX =
  /^flashtix:\/\/ticket\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\?sig=([0-9a-fA-F]{64})$/;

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

interface SectionSummaryRow {
  section: string;
  price_cents: number;
  total_seats: number;
  available_seats: number;
  reserved_seats: number;
  booked_seats: number;
  row_count: number;
  seats_per_row: number;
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

interface UserReservationJoinedRow {
  id: string;
  user_id: string;
  seat_id: string;
  status: ReservationStatus;
  expires_at: Date | string;
  created_at: Date | string;
  stripe_session_id: string | null;
  event_id: string;
  event_title: string;
  event_venue: string;
  event_date: Date | string;
  seat_section: string;
  seat_row_label: string;
  seat_number: number;
  seat_price_cents: number;
  seat_status: SeatStatus;
}

interface ReservationLookupRow {
  id: string;
  user_id: string;
  seat_id: string;
  stripe_session_id: string | null;
  status: ReservationStatus;
  expires_at: Date | string;
}

interface VerifyTicketRow {
  reservation_id: string;
  user_id: string;
  seat_id: string;
  reservation_status: ReservationStatus;
  event_title: string;
  venue: string;
  event_date: Date | string;
  section: string;
  row_label: string;
  seat_number: number;
  price_cents: number;
}

interface RushSeatRow {
  id: string;
  section: string;
  row_label: string;
  seat_number: number;
  status: SeatStatus;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapEventSummaryRow(row: EventSummaryRow): EventSummaryDto {
  return {
    id: row.id,
    title: row.title,
    venue: row.venue,
    eventDate: toIsoString(row.event_date),
    totalSeats: Number(row.total_seats),
    availableSeats: Number(row.available_seats),
    reservedSeats: Number(row.reserved_seats),
    bookedSeats: Number(row.booked_seats),
  };
}

function mapSeatRow(row: SeatRow): SeatmapSeatDto {
  return {
    id: row.id,
    eventId: row.event_id,
    section: row.section,
    rowLabel: row.row_label,
    seatNumber: Number(row.seat_number),
    priceCents: Number(row.price_cents),
    status: row.status,
    version: Number(row.version),
  };
}

async function insertEventAndSeats(
  client: pg.PoolClient,
  input: {
    title: string;
    venue: string;
    eventDate: string;
    sections: CreateEventSectionInput[];
  },
): Promise<EventSummaryDto> {
  const totalSeats = input.sections.reduce(
    (acc, sec) => acc + sec.rows * sec.seatsPerRow,
    0,
  );

  const eventResult = await client.query<{
    id: string;
    title: string;
    venue: string;
    event_date: Date | string;
    total_seats: number;
  }>(
    `INSERT INTO events (title, venue, event_date, total_seats)
     VALUES ($1, $2, $3, $4)
     RETURNING id, title, venue, event_date, total_seats`,
    [input.title, input.venue, input.eventDate, totalSeats],
  );

  const createdEvent = eventResult.rows[0];
  if (!createdEvent) {
    throw new Error('Failed to create event.');
  }

  const eventIds = new Array<string>(totalSeats);
  const sections = new Array<string>(totalSeats);
  const rowLabels = new Array<string>(totalSeats);
  const seatNumbers = new Array<number>(totalSeats);
  const pricesCents = new Array<number>(totalSeats);
  const statuses = new Array<string>(totalSeats);

  let idx = 0;
  for (const sec of input.sections) {
    for (let row = 1; row <= sec.rows; row += 1) {
      const rowLabel = String(row);
      for (let seatNumber = 1; seatNumber <= sec.seatsPerRow; seatNumber += 1) {
        eventIds[idx] = createdEvent.id;
        sections[idx] = sec.section;
        rowLabels[idx] = rowLabel;
        seatNumbers[idx] = seatNumber;
        pricesCents[idx] = sec.priceCents;
        statuses[idx] = 'AVAILABLE';
        idx += 1;
      }
    }
  }

  if (totalSeats > 0) {
    await client.query(
      `INSERT INTO seats (event_id, section, row_label, seat_number, price_cents, status)
       SELECT *
       FROM UNNEST(
         $1::uuid[],
         $2::varchar[],
         $3::varchar[],
         $4::int[],
         $5::int[],
         $6::varchar[]
       )`,
      [eventIds, sections, rowLabels, seatNumbers, pricesCents, statuses],
    );
  }

  return {
    id: createdEvent.id,
    title: createdEvent.title,
    venue: createdEvent.venue,
    eventDate: toIsoString(createdEvent.event_date),
    totalSeats: Number(createdEvent.total_seats),
    availableSeats: totalSeats,
    reservedSeats: 0,
    bookedSeats: 0,
  };
}

export async function ensureDemoEvents(dbPool: pg.Pool): Promise<void> {
  const countResult = await dbPool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM events`,
  );
  const existingCount = Number(countResult.rows[0]?.count ?? 0);
  if (existingCount >= 3) {
    return;
  }

  const client = await dbPool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    const existingTitlesResult = await client.query<{ title: string }>(
      `SELECT title FROM events`,
    );
    const existingTitles = new Set(existingTitlesResult.rows.map((r) => r.title));

    for (const demo of DEMO_EVENTS) {
      if (!existingTitles.has(demo.title)) {
        await insertEventAndSeats(client, demo);
      }
    }

    await client.query('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function getEventDetail(
  dbPool: pg.Pool,
  eventId: string,
): Promise<EventDetailResponse | null> {
  const eventResult = await dbPool.query<EventSummaryRow>(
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
     WHERE e.id = $1
     GROUP BY e.id`,
    [eventId],
  );

  const eventRow = eventResult.rows[0];
  if (!eventRow) {
    return null;
  }

  const sectionsResult = await dbPool.query<SectionSummaryRow>(
    `SELECT
       section,
       MIN(price_cents)::int AS price_cents,
       COUNT(*)::int AS total_seats,
       COUNT(*) FILTER (WHERE status = 'AVAILABLE')::int AS available_seats,
       COUNT(*) FILTER (WHERE status = 'RESERVED')::int AS reserved_seats,
       COUNT(*) FILTER (WHERE status = 'BOOKED')::int AS booked_seats,
       COUNT(DISTINCT row_label)::int AS row_count,
       MAX(seat_number)::int AS seats_per_row
     FROM seats
     WHERE event_id = $1
     GROUP BY section
     ORDER BY section ASC`,
    [eventId],
  );

  const sections: SectionSummaryDto[] = sectionsResult.rows.map((row) => ({
    section: row.section,
    priceCents: Number(row.price_cents),
    totalSeats: Number(row.total_seats),
    availableSeats: Number(row.available_seats),
    reservedSeats: Number(row.reserved_seats),
    bookedSeats: Number(row.booked_seats),
    rowCount: Number(row.row_count),
    seatsPerRow: Number(row.seats_per_row),
  }));

  return {
    event: mapEventSummaryRow(eventRow),
    sections,
  };
}

export async function getEventSeatmap(
  dbPool: pg.Pool,
  eventId: string,
  requestedSection?: string,
): Promise<EventSeatmapResponse | null> {
  const eventCheck = await dbPool.query<{ id: string }>(
    `SELECT id FROM events WHERE id = $1 LIMIT 1`,
    [eventId],
  );
  if (eventCheck.rows.length === 0) {
    return null;
  }

  let targetSection = requestedSection?.trim();
  if (!targetSection) {
    const firstSectionResult = await dbPool.query<{ section: string }>(
      `SELECT section
       FROM seats
       WHERE event_id = $1
       GROUP BY section
       ORDER BY section ASC
       LIMIT 1`,
      [eventId],
    );
    targetSection = firstSectionResult.rows[0]?.section ?? '';
  }

  if (!targetSection) {
    return {
      eventId,
      section: '',
      count: 0,
      seats: [],
    };
  }

  const seatsResult = await dbPool.query<SeatRow>(
    `SELECT id, event_id, section, row_label, seat_number, price_cents, status, version
     FROM seats
     WHERE event_id = $1 AND section = $2
     ORDER BY length(row_label) ASC, row_label ASC, seat_number ASC`,
    [eventId, targetSection],
  );

  const seats = seatsResult.rows.map(mapSeatRow);
  return {
    eventId,
    section: targetSection,
    count: seats.length,
    seats,
  };
}

export async function createEventWithSeats(
  dbPool: pg.Pool,
  body: CreateEventBody,
): Promise<EventSummaryDto> {
  const sections =
    body.sections && body.sections.length > 0
      ? body.sections.map((sec) => ({
          section: sec.section.trim(),
          rows: sec.rows,
          seatsPerRow: sec.seatsPerRow,
          priceCents: sec.priceCents,
        }))
      : DEFAULT_CREATE_EVENT_SECTIONS;

  const client = await dbPool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    const event = await insertEventAndSeats(client, {
      title: body.title.trim(),
      venue: body.venue.trim(),
      eventDate: new Date(body.eventDate).toISOString(),
      sections,
    });

    await client.query('COMMIT');
    inTransaction = false;
    return event;
  } catch (error) {
    if (inTransaction) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function listUserReservations(
  dbPool: pg.Pool,
  redisClient: Redis,
  userId: string,
): Promise<UserReservationsResponse> {
  await sweepExpiredReservations(dbPool, redisClient).catch(() => undefined);

  const result = await dbPool.query<UserReservationJoinedRow>(
    `SELECT
       r.id,
       r.user_id,
       r.seat_id,
       r.status,
       r.expires_at,
       r.created_at,
       r.stripe_session_id,
       e.id AS event_id,
       e.title AS event_title,
       e.venue AS event_venue,
       e.event_date AS event_date,
       s.section AS seat_section,
       s.row_label AS seat_row_label,
       s.seat_number AS seat_number,
       s.price_cents AS seat_price_cents,
       s.status AS seat_status
     FROM reservations r
     INNER JOIN seats s ON s.id = r.seat_id
     INNER JOIN events e ON e.id = s.event_id
     WHERE r.user_id = $1
     ORDER BY r.created_at DESC`,
    [userId],
  );

  const reservations: UserReservationItemDto[] = result.rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    seatId: row.seat_id,
    status: row.status,
    expiresAt: toIsoString(row.expires_at),
    createdAt: toIsoString(row.created_at),
    stripeSessionId: row.stripe_session_id,
    qrPayload:
      row.status === 'CONFIRMED'
        ? generateTicketQrPayload({
            reservationId: row.id,
            seatId: row.seat_id,
            userId: row.user_id,
          })
        : null,
    event: {
      id: row.event_id,
      title: row.event_title,
      venue: row.event_venue,
      eventDate: toIsoString(row.event_date),
    },
    seat: {
      section: row.seat_section,
      rowLabel: row.seat_row_label,
      seatNumber: Number(row.seat_number),
      priceCents: Number(row.seat_price_cents),
      status: row.seat_status,
    },
  }));

  return {
    userId,
    count: reservations.length,
    reservations,
  };
}

export type ConfirmReservationOutcome =
  | { outcome: 'NOT_FOUND' }
  | { outcome: 'FORBIDDEN' }
  | { outcome: 'CONFLICT'; message: string }
  | {
      outcome: 'ALREADY_CONFIRMED';
      reservationId: string;
      seatId: string;
      qrPayload: string;
    }
  | {
      outcome: 'CONFIRMED';
      reservationId: string;
      seatId: string;
      qrPayload: string;
    };

export async function confirmReservation(input: {
  dbPool: pg.Pool;
  redisClient: Redis;
  getTicketQueue: () => TicketFulfillmentQueue;
  reservationId: string;
  userId: string;
}): Promise<ConfirmReservationOutcome> {
  const { dbPool, redisClient, getTicketQueue, reservationId, userId } = input;
  const client = await dbPool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    const lookupResult = await client.query<ReservationLookupRow>(
      `SELECT id, user_id, seat_id, stripe_session_id, status, expires_at
       FROM reservations
       WHERE id = $1
       LIMIT 1`,
      [reservationId],
    );

    const row = lookupResult.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return { outcome: 'NOT_FOUND' };
    }

    if (row.user_id !== userId) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return { outcome: 'FORBIDDEN' };
    }

    if (row.status === 'CONFIRMED') {
      await client.query('ROLLBACK');
      inTransaction = false;
      const qrPayload = generateTicketQrPayload({
        reservationId: row.id,
        seatId: row.seat_id,
        userId: row.user_id,
      });
      return {
        outcome: 'ALREADY_CONFIRMED',
        reservationId: row.id,
        seatId: row.seat_id,
        qrPayload,
      };
    }

    if (row.status !== 'PENDING') {
      await client.query('ROLLBACK');
      inTransaction = false;
      return {
        outcome: 'CONFLICT',
        message: 'Reservation is no longer pending',
      };
    }

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE reservations
         SET status = 'EXPIRED'
         WHERE id = $1 AND status = 'PENDING'`,
        [reservationId],
      );
      await client.query(
        `UPDATE seats
         SET status = 'AVAILABLE', version = version + 1
         WHERE id = $1 AND status = 'RESERVED'`,
        [row.seat_id],
      );
      await client.query('COMMIT');
      inTransaction = false;

      await releaseSeatLock(row.seat_id, userId, redisClient).catch(() => undefined);
      return {
        outcome: 'CONFLICT',
        message: 'Reservation has expired',
      };
    }

    const directSessionId = `direct_${reservationId}`;
    const updateRes = await client.query<{ stripe_session_id: string | null }>(
      `UPDATE reservations
       SET status = 'CONFIRMED', stripe_session_id = COALESCE(stripe_session_id, $2)
       WHERE id = $1 AND status = 'PENDING'
       RETURNING stripe_session_id`,
      [reservationId, directSessionId],
    );

    if (updateRes.rowCount === 0) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return {
        outcome: 'CONFLICT',
        message: 'Reservation is no longer pending',
      };
    }

    await client.query(
      `UPDATE seats
       SET status = 'BOOKED', version = version + 1
       WHERE id = $1 AND status IN ('RESERVED', 'AVAILABLE')`,
      [row.seat_id],
    );

    await client.query('COMMIT');
    inTransaction = false;

    const stripeSessionId = updateRes.rows[0]?.stripe_session_id ?? directSessionId;
    await enqueueTicketFulfillment(
      {
        reservationId,
        seatId: row.seat_id,
        userId,
        stripeSessionId,
      },
      getTicketQueue(),
    ).catch(() => undefined);

    await releaseSeatLock(row.seat_id, userId, redisClient).catch(() => undefined);

    const qrPayload = generateTicketQrPayload({
      reservationId,
      seatId: row.seat_id,
      userId,
    });

    return {
      outcome: 'CONFIRMED',
      reservationId,
      seatId: row.seat_id,
      qrPayload,
    };
  } catch (error) {
    if (inTransaction) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    client.release();
  }
}

export type CancelReservationOutcome =
  | { outcome: 'NOT_FOUND' }
  | { outcome: 'FORBIDDEN' }
  | { outcome: 'CONFLICT'; message: string }
  | { outcome: 'CANCELLED'; reservationId: string; seatId: string };

export async function cancelReservation(input: {
  dbPool: pg.Pool;
  redisClient: Redis;
  reservationId: string;
  userId: string;
}): Promise<CancelReservationOutcome> {
  const { dbPool, redisClient, reservationId, userId } = input;
  const client = await dbPool.connect();
  let inTransaction = false;

  try {
    await client.query('BEGIN');
    inTransaction = true;

    const lookupResult = await client.query<{
      id: string;
      user_id: string;
      seat_id: string;
      status: ReservationStatus;
    }>(
      `SELECT id, user_id, seat_id, status
       FROM reservations
       WHERE id = $1
       LIMIT 1`,
      [reservationId],
    );

    const row = lookupResult.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return { outcome: 'NOT_FOUND' };
    }

    if (row.user_id !== userId) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return { outcome: 'FORBIDDEN' };
    }

    if (row.status !== 'PENDING') {
      await client.query('ROLLBACK');
      inTransaction = false;
      return {
        outcome: 'CONFLICT',
        message: 'Reservation is no longer pending',
      };
    }

    const updateRes = await client.query(
      `UPDATE reservations
       SET status = 'FAILED'
       WHERE id = $1 AND user_id = $2 AND status = 'PENDING'`,
      [reservationId, userId],
    );

    if (updateRes.rowCount === 0) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return {
        outcome: 'CONFLICT',
        message: 'Reservation is no longer pending',
      };
    }

    await client.query(
      `UPDATE seats
       SET status = 'AVAILABLE', version = version + 1
       WHERE id = $1 AND status = 'RESERVED'`,
      [row.seat_id],
    );

    await client.query('COMMIT');
    inTransaction = false;

    await releaseSeatLock(row.seat_id, userId, redisClient).catch(() => undefined);

    return {
      outcome: 'CANCELLED',
      reservationId,
      seatId: row.seat_id,
    };
  } catch (error) {
    if (inTransaction) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function verifyTicketPayload(
  dbPool: pg.Pool,
  rawPayload: string | undefined,
): Promise<VerifyTicketResponse> {
  const payload = typeof rawPayload === 'string' ? rawPayload.trim() : '';
  if (!payload) {
    return {
      valid: false,
      reason: 'Missing ticket payload',
    };
  }

  const match = TICKET_PAYLOAD_REGEX.exec(payload);
  if (!match || !match[1]) {
    return {
      valid: false,
      reason: 'Invalid ticket payload format',
    };
  }

  const reservationId = match[1];

  try {
    const result = await dbPool.query<VerifyTicketRow>(
      `SELECT
         r.id AS reservation_id,
         r.user_id,
         r.seat_id,
         r.status AS reservation_status,
         e.title AS event_title,
         e.venue,
         e.event_date,
         s.section,
         s.row_label,
         s.seat_number,
         s.price_cents
       FROM reservations r
       INNER JOIN seats s ON s.id = r.seat_id
       INNER JOIN events e ON e.id = s.event_id
       WHERE r.id = $1
       LIMIT 1`,
      [reservationId],
    );

    const row = result.rows[0];
    if (!row) {
      return {
        valid: false,
        reason: 'Reservation not found',
      };
    }

    const expectedPayload = generateTicketQrPayload({
      reservationId: row.reservation_id,
      seatId: row.seat_id,
      userId: row.user_id,
    });

    if (payload !== expectedPayload) {
      return {
        valid: false,
        reason: 'Invalid ticket signature',
      };
    }

    if (row.reservation_status !== 'CONFIRMED') {
      return {
        valid: false,
        reason: `Reservation status is ${row.reservation_status}, expected CONFIRMED`,
      };
    }

    return {
      valid: true,
      ticket: {
        reservationId: row.reservation_id,
        userId: row.user_id,
        eventTitle: row.event_title,
        venue: row.venue,
        eventDate: toIsoString(row.event_date),
        section: row.section,
        rowLabel: row.row_label,
        seatNumber: Number(row.seat_number),
        priceCents: Number(row.price_cents),
        confirmedStatus: row.reservation_status,
      },
    };
  } catch {
    return {
      valid: false,
      reason: 'Unable to verify ticket payload',
    };
  }
}

export type SimulateRushOutcome =
  | { outcome: 'EVENT_NOT_FOUND' }
  | { outcome: 'SEAT_NOT_FOUND' }
  | { outcome: 'NO_AVAILABLE_SEAT' }
  | { outcome: 'OK'; data: SimulateRushResponse };

export async function simulateRush(input: {
  dbPool: pg.Pool;
  redisClient: Redis;
  eventId: string;
  seatId?: string;
  contenders?: number;
}): Promise<SimulateRushOutcome> {
  const { dbPool, redisClient, eventId, seatId } = input;
  const rawContenders =
    typeof input.contenders === 'number' && Number.isFinite(input.contenders)
      ? Math.floor(input.contenders)
      : 50;
  const contenders = Math.min(100, Math.max(2, rawContenders));

  const eventCheck = await dbPool.query<{ id: string }>(
    `SELECT id FROM events WHERE id = $1 LIMIT 1`,
    [eventId],
  );
  if (eventCheck.rows.length === 0) {
    return { outcome: 'EVENT_NOT_FOUND' };
  }

  let targetSeat: RushSeatRow | undefined;
  if (seatId) {
    const seatResult = await dbPool.query<RushSeatRow>(
      `SELECT id, section, row_label, seat_number, status
       FROM seats
       WHERE id = $1 AND event_id = $2
       LIMIT 1`,
      [seatId, eventId],
    );
    targetSeat = seatResult.rows[0];
    if (!targetSeat) {
      return { outcome: 'SEAT_NOT_FOUND' };
    }
  } else {
    const seatResult = await dbPool.query<RushSeatRow>(
      `SELECT id, section, row_label, seat_number, status
       FROM seats
       WHERE event_id = $1 AND status = 'AVAILABLE'
       ORDER BY section ASC, length(row_label) ASC, row_label ASC, seat_number ASC
       LIMIT 1`,
      [eventId],
    );
    targetSeat = seatResult.rows[0];
    if (!targetSeat) {
      return { outcome: 'NO_AVAILABLE_SEAT' };
    }
  }

  const resolvedSeat = targetSeat;
  const seatLabel = `Section ${resolvedSeat.section} Row ${resolvedSeat.row_label} Seat ${resolvedSeat.seat_number}`;

  const startedAt = performance.now();
  const attempts = Array.from({ length: contenders }, () =>
    reserveSeat({
      dbPool,
      redisClient,
      seatId: resolvedSeat.id,
      userId: randomUUID(),
      idempotencyKey: `rush-${randomUUID()}`,
    }),
  );

  const results = await Promise.all(attempts);
  const durationMs = Math.max(1, Math.round(performance.now() - startedAt));

  let createdCount = 0;
  let conflictCount = 0;
  let winnerReservationId: string | null = null;

  for (const res of results) {
    if (res.outcome === 'CREATED') {
      createdCount += 1;
      if (winnerReservationId === null) {
        winnerReservationId = res.reservation.id;
      }
    } else if (res.outcome === 'LOCK_CONFLICT' || res.outcome === 'SEAT_UNAVAILABLE') {
      conflictCount += 1;
    }
  }

  const verifyResult = await dbPool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM reservations
     WHERE seat_id = $1 AND status IN ('PENDING', 'CONFIRMED')`,
    [resolvedSeat.id],
  );
  const activeCount = Number(verifyResult.rows[0]?.cnt ?? 0);
  const zeroOversellVerified = activeCount <= 1;

  return {
    outcome: 'OK',
    data: {
      seatId: resolvedSeat.id,
      seatLabel,
      contenders,
      createdCount,
      conflictCount,
      durationMs,
      winnerReservationId,
      zeroOversellVerified,
    },
  };
}
