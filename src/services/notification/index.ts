import { bootstrap, createApp, finish, every, callService, type Ctx, type InvariantResult } from '../../platform/runtime.js';
import { enqueue, handleOnce } from '../../platform/outbox.js';
import { eligibleAsV1, type Envelope } from '../../platform/envelope.js';
import { QUEUES } from '../../platform/topology.js';
import { config } from '../../platform/config.js';
import { now, nowMs } from '../../platform/clock.js';
import { requireRole, requireSelfOr } from '../../platform/auth.js';
import { withTx } from '../../platform/db.js';
import { log } from '../../platform/trace.js';

// Notification service: SMS and WhatsApp with a delivery ledger.
//  - Every notification has a business key (e.g. result:r1:A0000042).
//  - (key, channel) is unique: at most one send per channel. The vendors are
//    also given clientMsgId = key:channel, so a crash between "vendor
//    accepted" and "we recorded it" cannot produce a second message.
//  - SMS is the default channel. The SMS vendor drops ~2% silently, so an SMS
//    without a delivery receipt after SMS_RECEIPT_TIMEOUT_MS is treated as
//    not delivered and the same key is sent on WhatsApp (a different channel).
//  - A global rate limit (Redis, shared by all sms-worker replicas) keeps us
//    under the vendor's 100/s; excess work waits in the queue (back-pressure).
// Owns schema `notif`.

const S = 'notif';
const SERVICE = 'notification';
type Channel = 'sms' | 'whatsapp';

function render(template: string, data: any, name: string) {
  switch (template) {
    case 'result.published':
      return `SSRB: Dear ${name}, your result is published. Rank ${data.rank}, marks ${data.normalised}. Check the results site.`;
    case 'result.revised':
      return `SSRB: Dear ${name}, your result was revised (revision ${data.revision}). Rank ${data.rank}, marks ${data.normalised}. See the results site for the reason.`;
    case 'admitcard.reissued':
      return `SSRB: Dear ${name}, your admit card was reissued (v${data.version}): ${data.centre}, shift ${data.shift}. Your old card is no longer valid.`;
    default:
      return `SSRB: ${template}`;
  }
}

async function onRecipient(ctx: Ctx, e: Envelope) {
  // Deliberately still a v1 consumer (scenario 17). It reads v1 even if the producer moves on.
  const a = eligibleAsV1(e);
  await handleOnce(ctx.db, S, 'recipients', e, async (tx) => {
    await tx.query(`INSERT INTO notif.recipients VALUES ($1,$2,$3) ON CONFLICT (applicant_id) DO UPDATE SET phone=EXCLUDED.phone`, [a.applicantId, a.name, a.phone]);
  });
}

async function onRequest(ctx: Ctx, e: Envelope) {
  const p = e.payload as { key: string; applicantId: string; template: string; data: unknown; channel?: Channel };
  await handleOnce(ctx.db, S, 'requests', e, async (tx) => {
    const { rows: [r] } = await tx.query(`SELECT * FROM notif.recipients WHERE applicant_id=$1`, [p.applicantId]);
    if (!r) throw new Error('recipient not known yet; retry');
    const channel: Channel = p.channel ?? (process.env.PRIMARY_CHANNEL as Channel) ?? 'sms';
    const ins = await tx.query(
      `INSERT INTO notif.notifications (key, channel, applicant_id, template, body, status, created_at) VALUES ($1,$2,$3,$4,$5,'queued',$6) ON CONFLICT DO NOTHING RETURNING 1`,
      [p.key, channel, p.applicantId, p.template, render(p.template, p.data, r.name), now()],
    );
    if (ins.rowCount) await enqueue(tx, S, channel === 'sms' ? QUEUES.smsJobs.name : QUEUES.waJobs.name, [{ type: `job.${channel}`, payload: { key: p.key }, key: p.applicantId }]);
  });
}

/** Global token bucket shared by every replica: at most `rate` sends per wall-clock second. */
async function acquire(ctx: Ctx, channel: Channel, rate: number) {
  for (;;) {
    const sec = Math.floor(Date.now() / 1000);
    const k = `rl:${channel}:${sec}`;
    const n = await ctx.redis.incr(k);
    if (n === 1) await ctx.redis.expire(k, 5);
    if (n <= rate) return;
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + 5));
  }
}

async function onSend(ctx: Ctx, channel: Channel, e: Envelope) {
  const { key } = e.payload as { key: string };
  const { rows: [n] } = await ctx.db.query(
    `SELECT n.*, r.phone FROM notif.notifications n JOIN notif.recipients r USING (applicant_id) WHERE key=$1 AND channel=$2`,
    [key, channel],
  );
  if (!n || n.status !== 'queued') return; // already sent (duplicate job) or superseded
  await acquire(ctx, channel, channel === 'sms' ? config.smsSendRatePerSec : config.waRatePerSec);
  const r = await callService(`${config.urls.simulators}/${channel === 'sms' ? 'sms' : 'wa'}/send`, {
    body: { clientMsgId: `${key}:${channel}`, to: n.phone, body: n.body, callbackUrl: `${config.urls.notification}/dlr/${channel}` },
  });
  if (!r.ok) {
    await ctx.db.query(`UPDATE notif.notifications SET attempts=attempts+1, last_error=$3 WHERE key=$1 AND channel=$2`, [key, channel, `HTTP ${r.status}`]);
    throw new Error(`${channel} vendor returned ${r.status}`); // retried with back-off, then DLQ + alert
  }
  await ctx.db.query(
    `UPDATE notif.notifications SET status='sent', vendor_msg_id=$3, sent_at=$4, attempts=attempts+1 WHERE key=$1 AND channel=$2 AND status='queued'`,
    [key, channel, r.json.vendorMsgId, now()],
  );
}

/** SMS with no receipt in time: assume not delivered, send the same key on WhatsApp. */
async function sweepUnconfirmed(ctx: Ctx) {
  const cutoff = new Date(nowMs() - config.smsReceiptTimeoutMs);
  for (;;) {
    const n = await withTx(ctx.db, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE notif.notifications SET status='unconfirmed' WHERE (key, channel) IN (
           SELECT key, channel FROM notif.notifications WHERE channel='sms' AND status='sent' AND sent_at < $1 LIMIT 1000 FOR UPDATE SKIP LOCKED)
         RETURNING key, applicant_id, template, body`,
        [cutoff],
      );
      const jobs = [];
      for (const r of rows) {
        const ins = await tx.query(
          `INSERT INTO notif.notifications (key, channel, applicant_id, template, body, status, created_at) VALUES ($1,'whatsapp',$2,$3,$4,'queued',$5) ON CONFLICT DO NOTHING RETURNING 1`,
          [r.key, r.applicant_id, r.template, r.body, now()],
        );
        if (ins.rowCount) jobs.push({ type: 'job.whatsapp', payload: { key: r.key }, key: r.applicant_id });
      }
      await enqueue(tx, S, QUEUES.waJobs.name, jobs);
      return rows.length;
    });
    if (n) log.info({ fallback: n }, 'sms receipts missing; falling back to whatsapp');
    if (n < 1000) break;
  }
}

async function invariants(ctx: Ctx): Promise<InvariantResult[]> {
  const { rows: [r] } = await ctx.db.query(`SELECT
    (SELECT count(DISTINCT key)::int FROM notif.notifications) AS keys,
    (SELECT count(*)::int FROM (SELECT key FROM notif.notifications GROUP BY key HAVING bool_or(status='delivered')) d) AS delivered,
    (SELECT count(*)::int FROM (SELECT key FROM notif.notifications GROUP BY key HAVING NOT bool_or(status IN ('delivered','queued','sent'))
        AND bool_and(status IN ('unconfirmed','failed')) AND bool_or(channel='whatsapp')) d) AS exhausted,
    (SELECT count(*)::int FROM notif.notifications WHERE status IN ('queued','sent')) AS in_flight`);
  return [
    { id: 'INV9.no-key-without-a-channel-left', ok: r.exhausted === 0, detail: r },
    { id: 'info.notifications', ok: true, detail: r },
  ];
}

export async function startApi() {
  const ctx = await bootstrap(SERVICE, S);
  const app = createApp(ctx, { invariants: () => invariants(ctx) });
  // Delivery receipts from vendors (WhatsApp receipts can arrive late; that is fine).
  app.post('/dlr/:channel', async (req, res) => {
    const channel = req.params.channel === 'whatsapp' ? 'whatsapp' : 'sms';
    const key = String(req.body.clientMsgId ?? '').replace(/:(sms|whatsapp)$/, '');
    // A receipt can beat our own "sent" update (vendor is fast, our DB is busy): accept it from 'queued' too.
    // A late SMS receipt after fallback still marks the SMS delivered (status was 'unconfirmed').
    await ctx.db.query(
      `UPDATE notif.notifications SET status='delivered', delivered_at=$3, sent_at=coalesce(sent_at,$3) WHERE key=$1 AND channel=$2 AND status IN ('queued','sent','unconfirmed')`,
      [key, channel, now()],
    );
    res.json({ ok: true });
  });
  app.get('/notifications/:id', requireSelfOr('id', 'controller'), async (req, res) => {
    const { rows } = await ctx.db.query(`SELECT key, channel, template, status, sent_at, delivered_at FROM notif.notifications WHERE applicant_id=$1 ORDER BY created_at`, [req.params.id]);
    res.json(rows);
  });
  app.get('/admin/recipients/:id', requireRole('admin'), async (req, res) => {
    const { rows: [r] } = await ctx.db.query(`SELECT * FROM notif.recipients WHERE applicant_id=$1`, [req.params.id]);
    if (!r) return void res.status(404).json({ error: 'unknown' });
    res.json(r);
  });
  app.get('/stats', requireRole('controller'), async (_req, res) => {
    const { rows } = await ctx.db.query(`SELECT channel, status, count(*)::int AS n FROM notif.notifications GROUP BY 1,2 ORDER BY 1,2`);
    res.json(rows);
  });
  finish(app, config.ports.notification, ctx);
}

export async function startWorker() {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(QUEUES.notifRecipients, (e) => onRecipient(ctx, e), { prefetch: 100 });
  await ctx.broker.consume(QUEUES.notifRequests, (e) => onRequest(ctx, e), { prefetch: 100 });
  every(2000, 'sms-fallback-sweeper', () => sweepUnconfirmed(ctx));
}

export async function startChannelWorker(channel: Channel) {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(channel === 'sms' ? QUEUES.smsJobs : QUEUES.waJobs, (e) => onSend(ctx, channel, e), { prefetch: Number(process.env.SEND_CONCURRENCY ?? 50) });
}
