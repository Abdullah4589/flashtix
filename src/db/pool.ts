import pg from 'pg';
import { config } from '../config.js';

const { Pool } = pg;

export function createPool(connectionString = config.databaseUrl): pg.Pool {
  const dbPool = new Pool({
    connectionString,
    max: config.dbPoolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  dbPool.on('error', (err) => {
    console.error('Unexpected PostgreSQL pool error:', err.message);
  });

  return dbPool;
}

export const pool = createPool();
