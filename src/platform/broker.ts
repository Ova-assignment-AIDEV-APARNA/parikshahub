import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import type { Redis } from 'ioredis';
import { config } from './config.js';
import { EVENTS_EXCHANGE, QUEUES, RETRY_TIERS_MS, type QueueDef } from './topology.js';
import { log, withTrace, component } from './trace.js';
import type { Envelope } from './envelope.js';
import { raiseAlert } from './alerts.js';

/**
 * RabbitMQ wrapper.
 *  - publish(): confirm channel; resolves only after the broker has the message.
 *  - consume(): manual ack, bounded prefetch (back-pressure), tiered delayed
 *    retries (<queue>.retry.<ms> queues dead-lettering back to the queue),
 *    then <queue>.dlq plus an alert once attempts are exhausted.
 * If the connection drops the process exits and the orchestrator restarts it;
 * unacked messages are redelivered, which every handler tolerates.
 */
export class Broker {
  private constructor(
    private conn: ChannelModel,
    private pub: ConfirmChannel,
    private redis?: Redis,
  ) {}

  static async connect(redis?: Redis): Promise<Broker> {
    let lastErr: unknown;
    for (let i = 0; i < 30; i++) {
      try {
        const conn = await amqp.connect(config.amqpUrl);
        conn.on('close', () => {
          log.error('broker connection closed; exiting so the supervisor restarts us');
          process.exit(1);
        });
        conn.on('error', (e) => log.error({ err: String(e) }, 'broker error'));
        const pub = await conn.createConfirmChannel();
        const b = new Broker(conn, pub, redis);
        await b.declareTopology();
        return b;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    throw lastErr;
  }

  private async declareQueue(ch: ConfirmChannel, q: QueueDef) {
    const args: Record<string, unknown> = {};
    if (q.maxPriority) args['x-max-priority'] = q.maxPriority;
    await ch.assertQueue(q.name, { durable: true, arguments: args });
    await ch.assertQueue(`${q.name}.dlq`, { durable: true });
    for (const ms of RETRY_TIERS_MS) {
      await ch.assertQueue(`${q.name}.retry.${ms}`, {
        durable: true,
        arguments: { 'x-message-ttl': ms, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': q.name },
      });
    }
    for (const rk of q.bindings ?? []) await ch.bindQueue(q.name, EVENTS_EXCHANGE, rk);
  }

  async declareTopology() {
    await this.pub.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    for (const q of Object.values(QUEUES)) await this.declareQueue(this.pub, q);
  }

  /** Publish many messages and wait for broker confirms. */
  async publishBatch(msgs: { exchange: string; routingKey: string; envelope: Envelope; priority?: number }[]) {
    for (const m of msgs) {
      this.pub.publish(m.exchange, m.routingKey, Buffer.from(JSON.stringify(m.envelope)), {
        persistent: true,
        messageId: m.envelope.id,
        priority: m.priority ?? 0,
        contentType: 'application/json',
        headers: { traceId: m.envelope.traceId, 'x-attempts': 0 },
      });
    }
    await this.pub.waitForConfirms();
  }

  async consume(
    q: QueueDef,
    handler: (e: Envelope, msg: ConsumeMessage) => Promise<void>,
    opts: { prefetch?: number } = {},
  ) {
    const ch = await this.conn.createConfirmChannel();
    await ch.prefetch(opts.prefetch ?? config.prefetch);
    const maxAttempts = q.maxAttempts ?? 6;
    await ch.consume(q.name, async (msg) => {
      if (!msg) return;
      let env: Envelope | undefined;
      try {
        env = JSON.parse(msg.content.toString());
      } catch {
        // Unparseable: retrying cannot help.
        ch.sendToQueue(`${q.name}.dlq`, msg.content, { persistent: true, headers: msg.properties.headers });
        await raiseAlert(this.redis, { kind: 'poison-message', queue: q.name, detail: 'unparseable JSON' });
        ch.ack(msg);
        return;
      }
      await withTrace(env!.traceId, async () => {
        try {
          await handler(env!, msg);
          ch.ack(msg);
        } catch (err: any) {
          const attempts = Number(msg.properties.headers?.['x-attempts'] ?? 0) + 1;
          const permanent = !!err?.permanent;
          const headers = { ...msg.properties.headers, 'x-attempts': attempts, 'x-last-error': String(err?.message ?? err) };
          if (permanent || attempts >= maxAttempts) {
            ch.sendToQueue(`${q.name}.dlq`, msg.content, { persistent: true, headers });
            log.error({ queue: q.name, type: env!.type, id: env!.id, attempts, err: String(err?.message ?? err) }, 'message dead-lettered');
            await raiseAlert(this.redis, {
              kind: 'dead-letter',
              queue: q.name,
              eventType: env!.type,
              eventId: env!.id,
              detail: String(err?.message ?? err),
            });
          } else {
            const tier = RETRY_TIERS_MS[Math.min(attempts - 1, RETRY_TIERS_MS.length - 1)];
            ch.sendToQueue(`${q.name}.retry.${tier}`, msg.content, {
              persistent: true,
              headers,
              priority: msg.properties.priority,
              messageId: msg.properties.messageId,
            });
            log.warn({ queue: q.name, type: env!.type, attempts, tier, err: String(err?.message ?? err) }, 'handler failed, retry scheduled');
          }
          await ch.waitForConfirms().catch(() => {});
          ch.ack(msg);
        }
      });
    });
    log.info({ queue: q.name }, 'consuming');
  }

  async queueDepths() {
    const out: Record<string, { ready: number; consumers: number; dlq: number }> = {};
    const ch = await this.conn.createChannel();
    try {
      for (const q of Object.values(QUEUES)) {
        const a = await ch.checkQueue(q.name);
        const d = await ch.checkQueue(`${q.name}.dlq`);
        out[q.name] = { ready: a.messageCount, consumers: a.consumerCount, dlq: d.messageCount };
      }
    } finally {
      await ch.close();
    }
    return out;
  }

  async purgeAll() {
    const ch = await this.conn.createChannel();
    try {
      for (const q of Object.values(QUEUES)) {
        await ch.purgeQueue(q.name);
        await ch.purgeQueue(`${q.name}.dlq`);
        for (const ms of RETRY_TIERS_MS) await ch.purgeQueue(`${q.name}.retry.${ms}`);
      }
    } finally {
      await ch.close();
    }
  }

  async close() {
    await this.conn.close().catch(() => {});
  }
}

export { component };
