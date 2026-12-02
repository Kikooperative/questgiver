import { Pool } from "pg";

/**
 * shared postgres pool for the API
 */
const connectionString =
  process.env.DATABASE_URL ||
  "postgresql://questgiver:password@db:5432/questgiver";

export const pool = new Pool({
  connectionString,
  max: process.env.VERCEL ? 1 : 10,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 5_000,
});
