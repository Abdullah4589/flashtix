import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { requireDatabaseUrl } from '../config.js';
import { createPool } from './pool.js';

export const SECTIONS = ['A', 'B', 'C', 'D', 'E'] as const;
export const ROWS_PER_SECTION = 20;
export const SEATS_PER_ROW = 50;

export const SECTION_PRICES_CENTS: Record<(typeof SECTIONS)[number], number> = {
  A: 15_000,
  B: 12_000,
  C: 9_500,
  D: 7_500,
  E: 5_000,
};

export interface SeatRecord {
  eventId: string;
  section: (typeof SECTIONS)[number];
  rowLabel: string;
  seatNumber: number;
  priceCents: number;
  status: 'AVAILABLE';
}

export function generateConcertSeats(eventId: string): SeatRecord[] {
  const seats: SeatRecord[] = [];

  for (const section of SECTIONS) {
    const priceCents = SECTION_PRICES_CENTS[section];
    for (let row = 1; row <= ROWS_PER_SECTION; row += 1) {
      const rowLabel = String(row);
      for (let seatNumber = 1; seatNumber <= SEATS_PER_ROW; seatNumber += 1) {
        seats.push({
          eventId,
          section,
          rowLabel,
          seatNumber,
          priceCents,
          status: 'AVAILABLE',
        });
      }
    }
  }

  return seats;
}

export function resolveSchemaPath(): string {
  const adjacentPath = fileURLToPath(new URL('./schema.sql', import.meta.url));
  if (existsSync(adjacentPath)) {
    return adjacentPath;
  }
  return path.resolve(process.cwd(), 'src/db/schema.sql');
}

export interface SeedResult {
  eventId: string;
  seatCount: number;
}

export async function seedDatabase(dbPool: pg.Pool): Promise<SeedResult> {
  const schemaPath = resolveSchemaPath();
  const schemaSql = await readFile(schemaPath, 'utf8');
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');
    await client.query(schemaSql);
    await client.query('TRUNCATE TABLE reservations, seats, events CASCADE');

    const totalSeats = SECTIONS.length * ROWS_PER_SECTION * SEATS_PER_ROW;
    const eventResult = await client.query<{ id: string }>(
      `INSERT INTO events (title, venue, event_date, total_seats)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [
        'FlashTix Live: Neon Horizon World Tour',
        'Aurora Dome Arena',
        '2027-06-15T19:30:00Z',
        totalSeats,
      ],
    );

    const eventId = eventResult.rows[0]?.id;
    if (!eventId) {
      throw new Error('Failed to create seed concert event.');
    }

    const seats = generateConcertSeats(eventId);
    const eventIds = new Array<string>(seats.length);
    const sections = new Array<string>(seats.length);
    const rowLabels = new Array<string>(seats.length);
    const seatNumbers = new Array<number>(seats.length);
    const pricesCents = new Array<number>(seats.length);
    const statuses = new Array<string>(seats.length);

    for (let i = 0; i < seats.length; i += 1) {
      const seat = seats[i];
      eventIds[i] = seat.eventId;
      sections[i] = seat.section;
      rowLabels[i] = seat.rowLabel;
      seatNumbers[i] = seat.seatNumber;
      pricesCents[i] = seat.priceCents;
      statuses[i] = seat.status;
    }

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

    await client.query('COMMIT');
    return { eventId, seatCount: seats.length };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const dbPool = createPool(requireDatabaseUrl());
  seedDatabase(dbPool)
    .then(({ eventId, seatCount }) => {
      console.log(`Seeded event ${eventId} with ${seatCount} seats.`);
    })
    .catch((error: unknown) => {
      console.error('Database seed failed:', error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await dbPool.end();
    });
}
