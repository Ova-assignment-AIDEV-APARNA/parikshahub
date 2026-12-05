import type { Db, Tx } from './db.js';
import type { Broker } from './broker.js';
import { EVENTS_EXCHANGE } from './topology.js';
import { makeEvent, routingKey, type Envelope } from './envelope.js';
import { log, withTrace } from './trace.js';
import { config } from './config.js';

/**
 * Transactional outbox. A service writes its state change and the messages
 * announcing it in ONE database transaction; a relay publishes them later.
 * A crash between the two can only delay a message, never lose or invent one.
 * The relay may publish a row twice (crash after publish, before marking), so
 * every consumer is idempotent (inbox table or natural keys).
 *
 * Published rows are kept: the outbox is also the service's event history,
 * which is what read models and the merit list are rebuilt from.
 */
// Table DDL (outbox + inbox) is part of each service's first migration.

async function insertRows(
  tx: Tx,
  schema: string,
  rows: { exchange: string; routingKey: string; envelope: Envelope; priority: number }[],
) {
  if (!rows.length) return;
  const CHUNK = 1000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    const vals: unknown[] = [];
    const ph = part.map((r, j) => {
      vals.push(r.envelope.id, r.exchange, r.routingKey, JSON.stringify(r.envelope), r.priority);
      const b = j * 5;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4}::jsonb,$${b + 5})`;
    });
    await tx.query(`INSERT INTO ${schema}.outbox (id, exchange, routing_key, envelope, priority) VALUES ${ph.join(',')}`, vals);
  }
}

/** Record domain events (published to the `events` topic exchange). */
export async function emit(tx: Tx, schema: string, events: Envelope | Envelope[]) {
  const list = Array.isArray(events) ? events : [events];
  await insertRows(
    tx,
    schema,
    list.map((e) => ({ exchange: EVENTS_EXCHANGE, routingKey: routingKey(e), envelope: e, priority: 0 })),
  );
}

/** Enqueue jobs for a worker queue (default exchange, routed by queue name). */
export async function enqueue(
  tx: Tx,
  schema: string,
  queue: string,
  jobs: { type: string; payload: unknown; key?: string }[],
  priority = 0,
) {
  await insertRows(
    tx,
    schema,
    jobs.map((j) => ({
      exchange: '',
      routingKey: queue,
      envelope: makeEvent(j.type, 1, j.payload, { key: j.key }),
      priority,
    })),
  );
}

/** Relay loop: safe to run in every replica (FOR UPDATE SKIP LOCKED). */
export function startRelay(db: Db, broker: Broker, schema: string) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      let n = 0;
      try {
        n = await relayOnce(db, broker, schema);
      } catch (e) {
        log.error({ err: String(e), schema }, 'outbox relay error');
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (n === 0) await new Promise((r) => setTimeout(r, 50));
    }
  };
  loop();
  return () => {
    stopped = true;
  };
}

export async function relayOnce(db: Db, broker: Broker, schema: string): Promise<number> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Urgent rows (priority) first, then in commit order.
    const { rows } = await client.query(
      `SELECT seq, exchange, routing_key, envelope, priority FROM ${schema}.outbox
       WHERE published_at IS NULL ORDER BY priority DESC, seq LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [config.relayBatch],
    );
    if (!rows.length) {
      await client.query('COMMIT');
      return 0;
    }
    await withTrace(rows[0].envelope.traceId, () =>
      broker.publishBatch(
        rows.map((r) => ({ exchange: r.exchange, routingKey: r.routing_key, envelope: r.envelope, priority: r.priority })),
      ),
    );
    await client.query(`UPDATE ${schema}.outbox SET published_at = now() WHERE seq = ANY($1::bigint[])`, [rows.map((r) => r.seq)]);
    await client.query('COMMIT');
    return rows.length;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Run `fn` at most once per (consumer, event id), atomically with its effects.
 * Returns false if the event had already been processed (duplicate delivery,
 * or the same logical event arriving under two versions).
 */
export async function handleOnce(db: Db, schema: string, consumer: string, e: Envelope, fn: (tx: Tx) => Promise<void>) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `INSERT INTO ${schema}.inbox (consumer, event_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1`,
      [consumer, e.id],
    );
    if (!r.rowCount) {
      await client.query('ROLLBACK');
      return false;
    }
    await fn(client);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
