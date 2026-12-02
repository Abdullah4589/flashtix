import type { FastifyPluginAsync } from 'fastify';
import { sweepExpiredReservations } from '../../workers/expirationSweeper.js';
import {
  cancelReservation,
  confirmReservation,
  createEventWithSeats,
  ensureDemoEvents,
  getEventDetail,
  getEventSeatmap,
  listUserReservations,
  simulateRush,
  verifyTicketPayload,
} from './storefront.service.js';
import type {
  CreateEventBody,
  ReservationActionBody,
  SimulateRushBody,
  StorefrontRoutesOptions,
} from './storefront.types.js';

export type { StorefrontRoutesOptions };
export { ensureDemoEvents };

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export const storefrontRoutes: FastifyPluginAsync<StorefrontRoutesOptions> = async (
  app,
  opts,
) => {
  const { dbPool, redisClient, getTicketQueue } = opts;

  app.get<{ Params: { eventId: string } }>(
    '/api/events/:eventId',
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
    async (request, reply) => {
      const detail = await getEventDetail(dbPool, request.params.eventId);
      if (!detail) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'Event not found',
        });
      }

      return detail;
    },
  );

  app.get<{
    Params: { eventId: string };
    Querystring: { section?: string };
  }>(
    '/api/events/:eventId/seatmap',
    {
      schema: {
        params: {
          type: 'object',
          required: ['eventId'],
          properties: {
            eventId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            section: { type: 'string', maxLength: 32 },
          },
        },
      },
    },
    async (request, reply) => {
      const seatmap = await getEventSeatmap(
        dbPool,
        request.params.eventId,
        request.query.section,
      );
      if (!seatmap) {
        return reply.code(404).send({
          error: 'Not Found',
          message: 'Event not found',
        });
      }

      return seatmap;
    },
  );

  app.post<{ Body: CreateEventBody }>(
    '/api/events',
    {
      schema: {
        body: {
          type: 'object',
          required: ['title', 'venue', 'eventDate'],
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 3, maxLength: 200 },
            venue: { type: 'string', minLength: 2, maxLength: 200 },
            eventDate: { type: 'string', minLength: 4, maxLength: 64 },
            sections: {
              type: 'array',
              minItems: 1,
              maxItems: 20,
              items: {
                type: 'object',
                required: ['section', 'rows', 'seatsPerRow', 'priceCents'],
                additionalProperties: false,
                properties: {
                  section: { type: 'string', minLength: 1, maxLength: 32 },
                  rows: { type: 'integer', minimum: 1, maximum: 30 },
                  seatsPerRow: { type: 'integer', minimum: 1, maximum: 60 },
                  priceCents: { type: 'integer', minimum: 100, maximum: 500_000 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { title, venue, eventDate, sections } = request.body;

      const trimmedTitle = title.trim();
      if (trimmedTitle.length < 3 || trimmedTitle.length > 200) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'Event title must be between 3 and 200 characters',
        });
      }

      const trimmedVenue = venue.trim();
      if (trimmedVenue.length < 2 || trimmedVenue.length > 200) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'Event venue must be between 2 and 200 characters',
        });
      }

      if (Number.isNaN(Date.parse(eventDate))) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'Invalid eventDate format',
        });
      }

      if (sections) {
        const seen = new Set<string>();
        for (const sec of sections) {
          const trimmedSec = sec.section.trim();
          if (trimmedSec.length === 0 || trimmedSec.length > 32) {
            return reply.code(400).send({
              error: 'Bad Request',
              message: 'Section name must be between 1 and 32 characters',
            });
          }
          if (seen.has(trimmedSec)) {
            return reply.code(400).send({
              error: 'Bad Request',
              message: `Duplicate section name: ${trimmedSec}`,
            });
          }
          seen.add(trimmedSec);
        }
      }

      const event = await createEventWithSeats(dbPool, {
        title: trimmedTitle,
        venue: trimmedVenue,
        eventDate,
        sections,
      });

      return reply.code(201).send({ event });
    },
  );

  app.get<{ Params: { userId: string } }>(
    '/api/users/:userId/reservations',
    {
      schema: {
        params: {
          type: 'object',
          required: ['userId'],
          properties: {
            userId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request) => {
      return listUserReservations(dbPool, redisClient, request.params.userId);
    },
  );

  app.post<{
    Params: { reservationId: string };
    Body: ReservationActionBody;
  }>(
    '/api/reservations/:reservationId/confirm',
    {
      schema: {
        params: {
          type: 'object',
          required: ['reservationId'],
          properties: {
            reservationId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
        body: {
          type: 'object',
          required: ['userId'],
          additionalProperties: false,
          properties: {
            userId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const result = await confirmReservation({
        dbPool,
        redisClient,
        getTicketQueue,
        reservationId: request.params.reservationId,
        userId: request.body.userId,
      });

      switch (result.outcome) {
        case 'NOT_FOUND':
          return reply.code(404).send({
            error: 'Not Found',
            message: 'Reservation not found',
          });
        case 'FORBIDDEN':
          return reply.code(403).send({
            error: 'Forbidden',
            message: 'Reservation belongs to another user',
          });
        case 'CONFLICT':
          return reply.code(409).send({
            error: 'Conflict',
            message: result.message,
          });
        case 'ALREADY_CONFIRMED':
          return reply.code(200).send({
            status: 'already_confirmed',
            reservationId: result.reservationId,
            seatId: result.seatId,
            qrPayload: result.qrPayload,
          });
        case 'CONFIRMED':
          return reply.code(200).send({
            status: 'confirmed',
            reservationId: result.reservationId,
            seatId: result.seatId,
            qrPayload: result.qrPayload,
          });
      }
    },
  );

  app.post<{
    Params: { reservationId: string };
    Body: ReservationActionBody;
  }>(
    '/api/reservations/:reservationId/cancel',
    {
      schema: {
        params: {
          type: 'object',
          required: ['reservationId'],
          properties: {
            reservationId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
        body: {
          type: 'object',
          required: ['userId'],
          additionalProperties: false,
          properties: {
            userId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
      },
    },
    async (request, reply) => {
      const result = await cancelReservation({
        dbPool,
        redisClient,
        reservationId: request.params.reservationId,
        userId: request.body.userId,
      });

      switch (result.outcome) {
        case 'NOT_FOUND':
          return reply.code(404).send({
            error: 'Not Found',
            message: 'Reservation not found',
          });
        case 'FORBIDDEN':
          return reply.code(403).send({
            error: 'Forbidden',
            message: 'Reservation belongs to another user',
          });
        case 'CONFLICT':
          return reply.code(409).send({
            error: 'Conflict',
            message: result.message,
          });
        case 'CANCELLED':
          return reply.code(200).send({
            status: 'cancelled',
            reservationId: result.reservationId,
            seatId: result.seatId,
          });
      }
    },
  );

  app.get<{ Querystring: { payload?: string } }>(
    '/api/tickets/verify',
    async (request) => {
      const rawPayload =
        typeof request.query?.payload === 'string' ? request.query.payload : undefined;
      return verifyTicketPayload(dbPool, rawPayload);
    },
  );

  app.post<{
    Params: { eventId: string };
    Body?: SimulateRushBody;
  }>(
    '/api/events/:eventId/simulate-rush',
    {
      schema: {
        params: {
          type: 'object',
          required: ['eventId'],
          properties: {
            eventId: { type: 'string', pattern: UUID_PATTERN },
          },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            seatId: { type: 'string', pattern: UUID_PATTERN },
            contenders: { type: 'number' },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body ?? {};
      const result = await simulateRush({
        dbPool,
        redisClient,
        eventId: request.params.eventId,
        seatId: body.seatId,
        contenders: body.contenders,
      });

      switch (result.outcome) {
        case 'EVENT_NOT_FOUND':
          return reply.code(404).send({
            error: 'Not Found',
            message: 'Event not found',
          });
        case 'SEAT_NOT_FOUND':
          return reply.code(404).send({
            error: 'Not Found',
            message: 'Seat not found for this event',
          });
        case 'NO_AVAILABLE_SEAT':
          return reply.code(409).send({
            error: 'Conflict',
            message: 'No available seats remaining for this event',
          });
        case 'OK':
          return reply.code(200).send(result.data);
      }
    },
  );

  app.post('/api/maintenance/sweep', async () => {
    const result = await sweepExpiredReservations(dbPool, redisClient);
    return {
      expiredCount: result.expiredCount,
      reservationIds: result.reservationIds,
    };
  });
};
