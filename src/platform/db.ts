import pg from 'pg';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { config } from './config.js';
import { log } from './trace.js';

// Each service owns one schema and never queries another.

pg.types.setTypeParser(20, (v) => Number(v)); // bigint -> number (counts)
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric -> number
// Keep DATE as 'YYYY-MM-DD'; a JS Date at local midnight shifts the day in IST.
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(max = Number(process.env.PG_POOL ?? 10)): Db {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max });
  pool.on('error', (e) => log.error({ err: String(e) }, 'pg pool error'));
  return pool;
}

export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>, isolation?: 'serializable'): Promise<T> {
  const client = await db.connect();
  try {
    await client.query(isolation === 'serializable' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Advisory lock so replicas starting together do not race on migrations.
export async function migrateService(service: string, schema: string) {
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [`migrate:${schema}`]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    const db = drizzle(client);
    await migrate(db, {
      migrationsFolder: path.join(process.cwd(), 'src', 'services', service, 'migrations'),
      migrationsSchema: schema,
      migrationsTable: '__migrations',
    });
    log.info({ schema }, 'migrations applied');
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`migrate:${schema}`]).catch(() => {});
    await client.end();
  }
}

// Used by tests only (ALLOW_RESET).
export async function resetSchema(db: Db, schema: string) {
  const { rows } = await db.query(
    `SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename <> '__migrations'`,
    [schema],
  );
  if (rows.length)
    await db.query(`TRUNCATE ${rows.map((r) => `${schema}."${r.tablename}"`).join(',')} RESTART IDENTITY CASCADE`);
}
