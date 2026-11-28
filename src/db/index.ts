import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

const connectionString =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_URL_NON_POOLING ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.SUPABASE_DB_URL ||
  '';

export function isDatabaseConfigured(): boolean {
  return Boolean(connectionString.trim() || process.env.SQL_HOST?.trim());
}

const isLocalConnection =
  !connectionString ||
  connectionString.includes('localhost') ||
  connectionString.includes('127.0.0.1') ||
  connectionString.includes('sslmode=disable');

const pool = connectionString
  ? new Pool({
      connectionString,
      ssl: isLocalConnection ? false : { rejectUnauthorized: false },
      max: process.env.VERCEL ? 3 : 10,
      connectionTimeoutMillis: 15000,
    })
  : new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: process.env.VERCEL ? 3 : 10,
      connectionTimeoutMillis: 15000,
    });

export const db = drizzle(pool, { schema });
export { pool };

