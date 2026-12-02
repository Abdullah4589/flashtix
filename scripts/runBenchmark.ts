import { spawn } from 'node:child_process';
import { createTestInfrastructure } from '../tests/helpers/testInfra.js';

process.env.NODE_ENV = 'production';
process.env.LOG_LEVEL ??= 'warn';

const [{ buildApp }, { seedDatabase }] = await Promise.all([
  import('../dist/app.js'),
  import('../dist/db/seed.js'),
]);

function runK6(k6Bin: string, baseUrl: string, eventId: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      k6Bin,
      [
        'run',
        '-e',
        `BASE_URL=${baseUrl}`,
        '-e',
        `EVENT_ID=${eventId}`,
        'load-tests/flash_sale.js',
      ],
      {
        stdio: 'inherit',
        windowsHide: true,
      },
    );

    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

const k6Bin = process.env.K6_BIN || 'k6';
const port = Number(process.env.BENCH_PORT || 3000);
const host = '127.0.0.1';
const baseUrl = `http://${host}:${port}`;

const infra = await createTestInfrastructure();
const seeded = await seedDatabase(infra.dbPool);

const app = buildApp({
  dbPool: infra.dbPool,
  redisClient: infra.redisClient,
});

let exitCode = 0;

try {
  await app.listen({ port, host, backlog: 1024 });
  console.log(
    `[benchmark] Production Fastify listening on ${baseUrl} (NODE_ENV=${process.env.NODE_ENV}, backend=${infra.mode}, eventId=${seeded.eventId}, seats=${seeded.seatCount})`,
  );

  const k6ExitCode = await runK6(k6Bin, baseUrl, seeded.eventId);

  console.log('\n=== PostgreSQL Post-Benchmark Verification ===');
  const pendingResult = await infra.dbPool.query<{ pending_reservations: number }>(
    `SELECT COUNT(*)::int AS pending_reservations
     FROM reservations
     WHERE status = 'PENDING'`,
  );
  const pendingCount = pendingResult.rows[0]?.pending_reservations ?? -1;
  console.log(
    `SQL> SELECT COUNT(*)::int AS pending_reservations FROM reservations WHERE status = 'PENDING';`,
  );
  console.log(`Result: pending_reservations = ${pendingCount}`);

  const seatStatusResult = await infra.dbPool.query<{ status: string; seat_count: number }>(
    `SELECT status, COUNT(*)::int AS seat_count
     FROM seats
     GROUP BY status
     ORDER BY status`,
  );
  console.log(
    `SQL> SELECT status, COUNT(*)::int AS seat_count FROM seats GROUP BY status ORDER BY status;`,
  );
  console.table(seatStatusResult.rows);

  const duplicatesResult = await infra.dbPool.query<{
    seat_id: string;
    booking_count: number;
  }>(
    `SELECT seat_id, COUNT(*)::int AS booking_count
     FROM reservations
     GROUP BY seat_id
     HAVING COUNT(*) > 1`,
  );
  console.log(
    `SQL> SELECT seat_id, COUNT(*)::int AS booking_count FROM reservations GROUP BY seat_id HAVING COUNT(*) > 1;`,
  );
  console.log(`Result: duplicate seat bookings = ${duplicatesResult.rows.length}`);

  if (pendingCount !== 50 || duplicatesResult.rows.length !== 0) {
    console.error(
      `[benchmark] Verification FAILED: expected 50 PENDING reservations and 0 duplicates, got ${pendingCount} and ${duplicatesResult.rows.length}.`,
    );
    exitCode = 1;
  } else if (k6ExitCode !== 0) {
    console.error(`[benchmark] k6 exited with status ${k6ExitCode}.`);
    exitCode = k6ExitCode;
  }
} finally {
  await app.close();
}

process.exit(exitCode);
