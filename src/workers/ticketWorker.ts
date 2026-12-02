import { createHash } from 'node:crypto';
import { Queue, Worker, type Job, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from '../config.js';

export const TICKET_FULFILLMENT_QUEUE = 'ticket-fulfillment';

export const DEFAULT_TICKET_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 1_000,
  },
};

export interface TicketFulfillmentJobData {
  reservationId: string;
  seatId: string;
  userId: string;
  stripeSessionId: string | null;
}

export interface TicketFulfillmentQueue {
  add(
    name: string,
    data: TicketFulfillmentJobData,
    opts?: JobsOptions,
  ): Promise<{ id?: string }>;
  close(): Promise<void>;
}

export function generateTicketQrPayload(input: {
  reservationId: string;
  seatId: string;
  userId: string;
}): string {
  const digest = createHash('sha256')
    .update(`flashtix:v1:${input.reservationId}:${input.seatId}:${input.userId}`)
    .digest('hex');

  return `flashtix://ticket/${input.reservationId}?sig=${digest}`;
}

export async function processTicketFulfillmentJob(
  job: Pick<Job<TicketFulfillmentJobData>, 'id' | 'data' | 'attemptsMade'>,
): Promise<{ qrPayload: string; deliveredAt: string }> {
  const { reservationId, seatId, userId } = job.data;
  const qrPayload = generateTicketQrPayload({ reservationId, seatId, userId });
  const deliveredAt = new Date().toISOString();

  console.info('Simulated ticket email delivery', {
    jobId: job.id,
    reservationId,
    userId,
    seatId,
    qrPayload,
    attempt: job.attemptsMade + 1,
    deliveredAt,
  });

  return { qrPayload, deliveredAt };
}

export function createBullMqConnection(redisUrl = config.redisUrl): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
  });
}

export function createTicketQueue(
  redisUrl = config.redisUrl,
): Queue<TicketFulfillmentJobData> {
  return new Queue<TicketFulfillmentJobData>(TICKET_FULFILLMENT_QUEUE, {
    connection: createBullMqConnection(redisUrl),
    defaultJobOptions: DEFAULT_TICKET_JOB_OPTIONS,
  });
}

export function createTicketWorker(
  redisUrl = config.redisUrl,
): Worker<TicketFulfillmentJobData> {
  return new Worker<TicketFulfillmentJobData>(
    TICKET_FULFILLMENT_QUEUE,
    processTicketFulfillmentJob,
    {
      connection: createBullMqConnection(redisUrl),
    },
  );
}

export function createInMemoryTicketQueue(): TicketFulfillmentQueue {
  return {
    async add(_name, data, opts) {
      const id = opts?.jobId ?? `mem-job-${Date.now()}`;
      await processTicketFulfillmentJob({
        id,
        data,
        attemptsMade: 0,
      });
      return { id };
    },
    async close() {
      return;
    },
  };
}

export function enqueueTicketFulfillment(
  data: TicketFulfillmentJobData,
  queue: TicketFulfillmentQueue,
): Promise<{ id?: string }> {
  return queue.add('fulfill-ticket', data, {
    ...DEFAULT_TICKET_JOB_OPTIONS,
    jobId: `ticket-${data.reservationId}`,
  });
}
