import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import type { Redis } from 'ioredis';
import RedisMock from 'ioredis-mock';
import type pg from 'pg';
import { createPool } from '../../src/db/pool.js';
import { createRedisClient } from '../../src/db/redis.js';
import { resolveSchemaPath } from '../../src/db/seed.js';

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const previous = this.tail;
    this.tail = this.tail.then(() => current);
    await previous;
    return releaseCurrent;
  }
}

function createPglitePoolAdapter(pglite: PGlite): pg.Pool {
  const mutex = new AsyncMutex();

  const executeQuery = async <R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>> => {
    const trimmed = text.trim();
    const hasMultipleStatements =
      (!values || values.length === 0) &&
      trimmed.indexOf(';') !== -1 &&
      trimmed.indexOf(';') < trimmed.length - 1;

    if (hasMultipleStatements) {
      await pglite.exec(text);
      return {
        command: 'EXEC',
        oid: 0,
        fields: [],
        rows: [],
        rowCount: 0,
      };
    }

    const result = await pglite.query<R>(text, values);
    return {
      command: trimmed.split(/\s+/)[0]?.toUpperCase() ?? '',
      oid: 0,
      fields: [],
      rows: result.rows,
      rowCount: result.affectedRows ?? result.rows.length,
    };
  };

  const poolLike = {
    async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<pg.QueryResult<R>> {
      const release = await mutex.acquire();
      try {
        return await executeQuery<R>(text, values);
      } finally {
        release();
      }
    },

    async connect(): Promise<pg.PoolClient> {
      const releaseMutex = await mutex.acquire();
      let released = false;

      const clientLike = {
        query<R extends pg.QueryResultRow = pg.QueryResultRow>(
          text: string,
          values?: unknown[],
        ): Promise<pg.QueryResult<R>> {
          return executeQuery<R>(text, values);
        },
        release(): void {
          if (!released) {
            released = true;
            releaseMutex();
          }
        },
      };

      return clientLike as unknown as pg.PoolClient;
    },

    async end(): Promise<void> {
      if (!pglite.closed) {
        await pglite.close();
      }
    },
  };

  return poolLike as unknown as pg.Pool;
}

function isPortOpen(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;

    const finish = (open: boolean): void => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(open);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export interface TestInfrastructure {
  mode: 'live' | 'embedded';
  dbPool: pg.Pool;
  redisClient: Redis;
  cleanup: () => Promise<void>;
}

export async function createTestInfrastructure(): Promise<TestInfrastructure> {
  const databaseUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const schemaSql = await readFile(resolveSchemaPath(), 'utf8');

  if (databaseUrl) {
    const pgParsed = new URL(databaseUrl);
    const redisParsed = new URL(redisUrl);
    const [pgOpen, redisOpen] = await Promise.all([
      isPortOpen(pgParsed.hostname, Number(pgParsed.port || 5432)),
      isPortOpen(redisParsed.hostname, Number(redisParsed.port || 6379)),
    ]);

    if (pgOpen && redisOpen) {
      const dbPool = createPool(databaseUrl);
      const redisClient = createRedisClient(redisUrl);
      await redisClient.connect();
      await dbPool.query(schemaSql);

      return {
        mode: 'live',
        dbPool,
        redisClient,
        cleanup: async () => {
          await redisClient.flushdb();
        },
      };
    }
  }

  const pglite = new PGlite();
  await pglite.exec(schemaSql);
  const dbPool = createPglitePoolAdapter(pglite);
  const redisClient = new RedisMock();

  return {
    mode: 'embedded',
    dbPool,
    redisClient,
    cleanup: async () => {
      await redisClient.flushall();
    },
  };
}
