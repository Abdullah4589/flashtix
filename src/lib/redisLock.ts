import type { Redis } from 'ioredis';
import { redis } from '../db/redis.js';

const RELEASE_LOCK_LUA =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

export function seatLockKey(seatId: string): string {
  return `seat_lock:${seatId}`;
}

async function ensureConnected(client: Redis): Promise<void> {
  if ('status' in client && client.status === 'wait') {
    await client.connect();
  }
}

export async function acquireSeatLock(
  seatId: string,
  userId: string,
  ttlSeconds = 600,
  client: Redis = redis,
): Promise<boolean> {
  await ensureConnected(client);
  const result = await client.set(seatLockKey(seatId), userId, 'EX', ttlSeconds, 'NX');
  return result === 'OK';
}

export async function releaseSeatLock(
  seatId: string,
  userId: string,
  client: Redis = redis,
): Promise<boolean> {
  await ensureConnected(client);
  const result = await client.eval(RELEASE_LOCK_LUA, 1, seatLockKey(seatId), userId);
  return Number(result) === 1;
}
