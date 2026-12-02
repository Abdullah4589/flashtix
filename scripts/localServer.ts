import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { seedDatabase } from '../src/db/seed.js';
import { ensureDemoEvents } from '../src/modules/storefront/storefront.routes.js';
import { startExpirationSweeper } from '../src/workers/expirationSweeper.js';
import {
  createInMemoryTicketQueue,
  createTicketQueue,
  createTicketWorker,
} from '../src/workers/ticketWorker.js';
import { createTestInfrastructure } from '../tests/helpers/testInfra.js';

process.env.NODE_ENV ??= 'production';

function isAddrInUseError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'EADDRINUSE'
  );
}

const infra = await createTestInfrastructure();
const existingEvents = await infra.dbPool.query<{ count: string }>(
  'SELECT COUNT(*)::text AS count FROM events',
);

if (Number(existingEvents.rows[0]?.count ?? 0) === 0) {
  const seeded = await seedDatabase(infra.dbPool);
  console.log(`Seeded event ${seeded.eventId} with ${seeded.seatCount} seats.`);
}

await ensureDemoEvents(infra.dbPool);

const sweeper = startExpirationSweeper({
  dbPool: infra.dbPool,
  redisClient: infra.redisClient,
});

const ticketQueue =
  infra.mode === 'embedded'
    ? createInMemoryTicketQueue()
    : createTicketQueue();
const ticketWorker =
  infra.mode === 'live' ? createTicketWorker() : undefined;

const app = buildApp({
  dbPool: infra.dbPool,
  redisClient: infra.redisClient,
  ticketQueue,
});

const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  console.log(`Received ${signal}, shutting down FlashTix (${infra.mode})...`);
  sweeper.stop();
  if (ticketWorker) {
    await ticketWorker.close();
  }
  await ticketQueue.close();
  await app.close();
  process.exit(0);
};

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

const maxRetries = process.env.STRICT_PORT ? 0 : 5;
let boundPort = config.port;

for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
  const candidatePort = config.port + attempt;
  try {
    await app.listen({ port: candidatePort, host: config.host, backlog: 1024 });
    boundPort = candidatePort;
    break;
  } catch (error) {
    if (isAddrInUseError(error) && attempt < maxRetries) {
      console.warn(
        `Port ${candidatePort} is in use; retrying on port ${candidatePort + 1}...`,
      );
      continue;
    }
    throw error;
  }
}

const addressInfo = app.server.address();
const actualPort =
  typeof addressInfo === 'object' && addressInfo !== null
    ? addressInfo.port
    : boundPort;

console.log(
  `FlashTix listening on http://localhost:${actualPort} (NODE_ENV=${process.env.NODE_ENV}, backend=${infra.mode})`,
);
