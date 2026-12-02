import type { FastifyPluginAsync } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { listAvailableSeats, listEvents, reserveSeat } from './reservations.service.js';
import type { CreateReservationBody, EventSeatsParams } from './reservations.types.js';

export interface ReservationRoutesOptions {
  dbPool: pg.Pool;
  redisClient: Redis;
}

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export const reservationRoutes: FastifyPluginAsync<ReservationRoutesOptions> = async (
  app,
  opts,
) => {
  const { dbPool, redisClient } = opts;

  app.post<{
    Body: CreateReservationBody;
    Headers: { 'idempotency-key': string };
  }>(
    '/api/reservations',
    {
      schema: {
        headers: {
          type: 'object',
          required: ['idempotency-key'],
          properties: {
            'idempotency-key': {
              type: 'string',
              minLength: 1,
              maxLength: 128,
            },
          },
        },
        body: {
          type: 'object',
          required: ['seatId', 'userId'],
          additionalProperties: false,
          properties: {
            seatId: { type: 'string', pattern: UUID_PATTERN },
            userId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'].trim();
      if (idempotencyKey.length === 0) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'Idempotency-Key header must not be blank',
        });
      }

      const { seatId, userId } = request.body;

      const result = await reserveSeat({
        dbPool,
        redisClient,
        seatId,
        userId,
        idempotencyKey,
      });

      switch (result.outcome) {
        case 'IDEMPOTENT_REPLAY':
          return reply.code(200).send(result.reservation);
        case 'CREATED':
          return reply.code(201).send(result.reservation);
        case 'LOCK_CONFLICT':
        case 'SEAT_UNAVAILABLE':
          return reply.code(409).send({
            error: 'Conflict',
            message: result.message,
          });
      }
    },
  );

  app.get('/api/events', async () => {
    const events = await listEvents(dbPool);
    return {
      count: events.length,
      events,
    };
  });

  app.get<{ Params: EventSeatsParams }>(
    '/api/events/:eventId/seats',
    {
      schema: {
        params: {
          type: 'object',
          required: ['eventId'],
          properties: {
            eventId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request) => {
      const { eventId } = request.params;
      const seats = await listAvailableSeats(dbPool, eventId);

      return {
        eventId,
        count: seats.length,
        seats,
      };
    },
  );
};
