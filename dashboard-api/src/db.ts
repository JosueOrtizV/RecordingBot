import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;

export const pool = new Pool({
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle PostgreSQL client', err);
});

export async function query(text: string, params?: any[]) {
  const start = Date.now();
  const res = await pool.query(text, params);
  const duration = Date.now() - start;
  if (config.nodeEnv === 'development') {
    console.log('Executed query', { text, duration, rows: res.rowCount });
  }
  return res;
}

/**
 * Idempotently ensure new schema columns exist on already-provisioned databases.
 */
export async function ensureDatabaseSchema(): Promise<void> {
  await pool.query(
    `ALTER TABLE recordings ADD COLUMN IF NOT EXISTS source VARCHAR(20) DEFAULT 'bot';`
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key VARCHAR(100) PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      updated_by UUID REFERENCES users(id) ON DELETE SET NULL
    );
  `);
}
