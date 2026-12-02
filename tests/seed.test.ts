import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  ROWS_PER_SECTION,
  SEATS_PER_ROW,
  SECTIONS,
  generateConcertSeats,
  resolveSchemaPath,
} from '../src/db/seed.js';

describe('seed seat generation', () => {
  it('generates 5,000 unique seats across Sections A-E, 20 rows, 50 seats per row', () => {
    const eventId = '00000000-0000-4000-8000-000000000001';
    const seats = generateConcertSeats(eventId);

    assert.equal(seats.length, 5_000);
    assert.equal(SECTIONS.length * ROWS_PER_SECTION * SEATS_PER_ROW, 5_000);

    const uniqueKeys = new Set<string>();
    const sectionCounts = new Map<string, number>();

    for (const seat of seats) {
      assert.equal(seat.eventId, eventId);
      assert.equal(seat.status, 'AVAILABLE');
      assert.ok(seat.priceCents > 0);
      assert.ok(seat.seatNumber >= 1 && seat.seatNumber <= 50);

      const rowNum = Number.parseInt(seat.rowLabel, 10);
      assert.ok(rowNum >= 1 && rowNum <= 20);

      const key = `${seat.section}-${seat.rowLabel}-${seat.seatNumber}`;
      assert.equal(uniqueKeys.has(key), false, `Duplicate seat key: ${key}`);
      uniqueKeys.add(key);

      sectionCounts.set(seat.section, (sectionCounts.get(seat.section) ?? 0) + 1);
    }

    assert.equal(uniqueKeys.size, 5_000);
    for (const section of SECTIONS) {
      assert.equal(sectionCounts.get(section), 1_000);
    }
  });
});

describe('schema.sql definition', () => {
  it('defines required tables, constraints, and indexes', async () => {
    const schemaPath = resolveSchemaPath();
    const sql = await readFile(schemaPath, 'utf8');

    assert.match(sql, /CREATE TABLE IF NOT EXISTS events\b/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS seats\b/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS reservations\b/i);
    assert.match(sql, /UNIQUE\s*\(\s*event_id,\s*section,\s*row_label,\s*seat_number\s*\)/i);
    assert.match(sql, /CHECK\s*\(\s*status\s+IN\s*\(\s*'AVAILABLE',\s*'RESERVED',\s*'BOOKED'\s*\)\s*\)/i);
    assert.match(
      sql,
      /CHECK\s*\(\s*status\s+IN\s*\(\s*'PENDING',\s*'CONFIRMED',\s*'EXPIRED',\s*'FAILED'\s*\)\s*\)/i,
    );
    assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_seats_event_status\s+ON seats\s*\(\s*event_id,\s*status\s*\)/i);
    assert.match(
      sql,
      /CREATE INDEX IF NOT EXISTS idx_reservations_expires_at\s+ON reservations\s*\(\s*expires_at\s*\)\s+WHERE\s+status\s*=\s*'PENDING'/i,
    );
  });
});

describe('Fastify app bootstrap', () => {
  it('initializes without eagerly connecting to Postgres or Redis', async () => {
    const app = buildApp();
    assert.ok(app);
    await app.ready();
    await app.close();
  });
});
