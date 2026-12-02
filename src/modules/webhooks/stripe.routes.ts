import type { FastifyPluginAsync } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import Stripe from 'stripe';
import { config, getStripeWebhookSecret } from '../../config.js';
import type { TicketFulfillmentQueue } from '../../workers/ticketWorker.js';
import { handleCheckoutSessionCompleted } from './stripe.service.js';

export interface StripeWebhookRoutesOptions {
  dbPool: pg.Pool;
  redisClient: Redis;
  getTicketQueue: () => TicketFulfillmentQueue;
}

export const stripeWebhookRoutes: FastifyPluginAsync<StripeWebhookRoutesOptions> = async (
  app,
  opts,
) => {
  const { dbPool, redisClient, getTicketQueue } = opts;
  const stripe = new Stripe(config.stripeSecretKey || 'stripe-unused-key-webhook-only');

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  app.post('/api/webhooks/stripe', async (request, reply) => {
    const signatureHeader = request.headers['stripe-signature'];
    const signature = typeof signatureHeader === 'string' ? signatureHeader.trim() : '';

    if (!signature) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'Missing Stripe signature header',
      });
    }

    const rawBody = request.body;
    if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'Invalid webhook payload',
      });
    }

    const webhookSecret = getStripeWebhookSecret();
    let event: Stripe.Event;

    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    } catch {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'Invalid Stripe webhook signature',
      });
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      const reservationId = session.metadata?.reservationId?.trim();

      if (!reservationId) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'Missing reservationId in checkout session metadata',
        });
      }

      const result = await handleCheckoutSessionCompleted({
        dbPool,
        redisClient,
        getTicketQueue,
        reservationId,
        stripeSessionId: session.id ?? null,
      });

      return reply.code(200).send({
        received: true,
        status: result.status,
      });
    }

    return reply.code(200).send({
      received: true,
      ignored: true,
    });
  });
};
