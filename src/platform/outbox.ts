import type { Db, Tx } from './db.js';
import type { Broker } from './broker.js';
import { EVENTS_EXCHANGE } from './topology.js';
import { makeEvent, routingKey, type Envelope } from './envelope.js';
import { log, withTrace } from './trace.js';
import { config } from './config.js';

// Outbox rows are written in the same transaction as the state change and
// published by the relay. Published rows are kept as the event history.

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

export async function emit(tx: Tx, schema: string, events: Envelope | Envelope[]) {
  const list = Array.isArray(events) ? events : [events];
  await insertRows(
    tx,
    schema,
    list.map((e) => ({ exchange: EVENTS_EXCHANGE, routingKey: routingKey(e), envelope: e, priority: 0 })),
  );
}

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

/** Runs fn once per (consumer, event id) in the same transaction. False if already seen. */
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
