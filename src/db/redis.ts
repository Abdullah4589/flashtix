import { Redis } from 'ioredis';
import { config } from '../config.js';

export function createRedisClient(url = config.redisUrl): Redis {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 3,
  });

  client.on('error', (err) => {
    console.error('Redis client error:', err.message);
  });

  return client;
}

export const redis = createRedisClient();
