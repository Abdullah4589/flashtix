import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { redis } from './db/redis.js';
import { reservationRoutes } from './modules/reservations/reservations.routes.js';
import { listEvents } from './modules/reservations/reservations.service.js';
import { storefrontRoutes } from './modules/storefront/storefront.routes.js';
import { stripeWebhookRoutes } from './modules/webhooks/stripe.routes.js';
import {
  createTicketQueue,
  type TicketFulfillmentQueue,
} from './workers/ticketWorker.js';

export interface AppDependencies {
  dbPool?: pg.Pool;
  redisClient?: Redis;
  ticketQueue?: TicketFulfillmentQueue;
  logger?: boolean;
}

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="ft-bg" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#6366f1"/>
    </linearGradient>
  </defs>
  <rect x="4" y="8" width="56" height="48" rx="12" fill="url(#ft-bg)"/>
  <circle cx="4" cy="32" r="5" fill="#020617"/>
  <circle cx="60" cy="32" r="5" fill="#020617"/>
  <path d="M35 15L20 34h11l-3 15 16-20H33l2-14z" fill="#f8fafc"/>
</svg>`;

function resolvePublicDir(): string {
  const relativePublic = fileURLToPath(new URL('../public', import.meta.url));
  if (existsSync(relativePublic)) {
    return relativePublic;
  }
  return path.resolve(process.cwd(), 'public');
}

function buildFallbackHtml(
  events: Awaited<ReturnType<typeof listEvents>>,
): string {
  const eventCards = events
    .map(
      (ev) => `
          <div style="border:1px solid #334155;border-radius:12px;padding:18px;margin:14px 0;background:#0f172a">
            <h2 style="margin:0 0 6px 0;color:#f8fafc">${ev.title}</h2>
            <p style="margin:0 0 12px 0;color:#94a3b8">${ev.venue} &middot; ${ev.eventDate}</p>
            <div style="display:flex;gap:16px;flex-wrap:wrap;font-family:monospace">
              <span style="color:#4ade80">AVAILABLE: ${ev.availableSeats}</span>
              <span style="color:#facc15">RESERVED: ${ev.reservedSeats}</span>
              <span style="color:#38bdf8">BOOKED: ${ev.bookedSeats}</span>
              <span style="color:#cbd5e1">TOTAL: ${ev.totalSeats}</span>
            </div>
            <p style="margin:12px 0 0 0"><a style="color:#38bdf8" href="/api/events/${ev.id}/seats">GET /api/events/${ev.id}/seats</a></p>
          </div>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>FlashTix</title></head>
<body style="font-family:system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 20px;background:#020617;color:#e2e8f0">
  <h1 style="margin-bottom:4px">FlashTix High-Concurrency Ticketing Backend</h1>
  <p style="color:#94a3b8;margin-top:0">Fastify + PostgreSQL + Redis Lock + BullMQ + Stripe Webhooks</p>
  <p>
    <a style="color:#38bdf8;margin-right:16px" href="/health">/health</a>
    <a style="color:#38bdf8" href="/api/events">/api/events</a>
  </p>
  ${eventCards || '<p style="color:#94a3b8">No events seeded yet.</p>'}
</body>
</html>`;
}

export function buildApp(deps: AppDependencies = {}): FastifyInstance {
  const dbPool = deps.dbPool ?? pool;
  const redisClient = deps.redisClient ?? redis;
  const publicDir = resolvePublicDir();
  let ownedTicketQueue: TicketFulfillmentQueue | undefined;

  const getTicketQueue = (): TicketFulfillmentQueue => {
    if (deps.ticketQueue) {
      return deps.ticketQueue;
    }
    if (!ownedTicketQueue) {
      ownedTicketQueue = createTicketQueue();
    }
    return ownedTicketQueue;
  };

  const app = Fastify({
    logger: deps.logger === undefined ? { level: config.logLevel } : deps.logger,
  });

  app.register(reservationRoutes, { dbPool, redisClient });
  app.register(storefrontRoutes, { dbPool, redisClient, getTicketQueue });
  app.register(stripeWebhookRoutes, { dbPool, redisClient, getTicketQueue });

  const serveStaticAsset = async (
    filename: 'index.html' | 'styles.css' | 'app.js',
    contentType: string,
    reply: {
      type(value: string): {
        header(name: string, value: string): { send(payload: string): unknown };
      };
      code(statusCode: number): { send(payload: unknown): unknown };
    },
  ) => {
    try {
      const content = await readFile(path.join(publicDir, filename), 'utf8');
      return reply
        .type(contentType)
        .header('cache-control', 'no-cache')
        .send(content);
    } catch {
      return reply.code(404).send({
        error: 'Not Found',
        message: `Static asset ${filename} not found`,
      });
    }
  };

  app.get('/', async (request, reply) => {
    const accept = request.headers.accept ?? '';

    if (accept.includes('text/html')) {
      try {
        const html = await readFile(path.join(publicDir, 'index.html'), 'utf8');
        return reply
          .type('text/html; charset=utf-8')
          .header('cache-control', 'no-cache')
          .send(html);
      } catch {
        const events = await listEvents(dbPool).catch(() => []);
        return reply
          .type('text/html; charset=utf-8')
          .header('cache-control', 'no-cache')
          .send(buildFallbackHtml(events));
      }
    }

    const events = await listEvents(dbPool).catch(() => []);

    return {
      service: 'flashtix',
      status: 'running',
      endpoints: [
        'GET /health',
        'GET /api/events',
        'POST /api/events',
        'GET /api/events/:eventId',
        'GET /api/events/:eventId/seats',
        'GET /api/events/:eventId/seatmap',
        'POST /api/events/:eventId/simulate-rush',
        'POST /api/reservations',
        'POST /api/reservations/:reservationId/confirm',
        'POST /api/reservations/:reservationId/cancel',
        'GET /api/users/:userId/reservations',
        'GET /api/tickets/verify',
        'POST /api/maintenance/sweep',
        'POST /api/webhooks/stripe',
      ],
      events,
    };
  });

  app.get('/index.html', async (_request, reply) =>
    serveStaticAsset('index.html', 'text/html; charset=utf-8', reply),
  );

  app.get('/styles.css', async (_request, reply) =>
    serveStaticAsset('styles.css', 'text/css; charset=utf-8', reply),
  );

  app.get('/app.js', async (_request, reply) =>
    serveStaticAsset('app.js', 'application/javascript; charset=utf-8', reply),
  );

  app.get('/favicon.svg', async (_request, reply) =>
    reply
      .type('image/svg+xml')
      .header('cache-control', 'public, max-age=86400')
      .send(FAVICON_SVG),
  );

  app.get('/favicon.ico', async (_request, reply) => reply.code(204).send());

  app.get('/health', async (_request, reply) => {
    try {
      await dbPool.query('SELECT 1');
      if (redisClient.status === 'wait') {
        await redisClient.connect();
      }
      const pong = await redisClient.ping();

      return {
        status: 'ok',
        postgres: 'up',
        redis: pong === 'PONG' ? 'up' : 'degraded',
      };
    } catch (error) {
      app.log.error({ err: error }, 'Health check failed');
      return reply.code(503).send({
        status: 'degraded',
      });
    }
  });

  app.addHook('onClose', async () => {
    if (ownedTicketQueue) {
      await ownedTicketQueue.close();
      ownedTicketQueue = undefined;
    }
    if (redisClient.status === 'ready' || redisClient.status === 'connect') {
      await redisClient.quit();
    } else {
      redisClient.disconnect();
    }
    await dbPool.end();
  });

  return app;
}
