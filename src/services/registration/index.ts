import { z } from 'zod';
import { bootstrap, createApp, finish, every, HttpError, callService, type Ctx, type InvariantResult } from '../../platform/runtime.js';
import { emit, enqueue, handleOnce } from '../../platform/outbox.js';
import { makeEvent, type ApplicantEligibleV1, toEligibleV2, type Envelope } from '../../platform/envelope.js';
import { QUEUES } from '../../platform/topology.js';
import { config } from '../../platform/config.js';
import { now, nowMs } from '../../platform/clock.js';
import { requireRole, requireSelfOr, signPayload, issueToken, DEMO_USERS } from '../../platform/auth.js';
import { putObject } from '../../platform/storage.js';
import { log } from '../../platform/trace.js';
import { withTx, type Tx } from '../../platform/db.js';
import { applyStatus, canStartAttempt, type Attempt, type GatewayStatus } from '../../domain/payments.js';
import { objectionUpheld, type KeyEntry } from '../../domain/scoring.js';
import { demoApplicants, DISTRICTS } from '../../domain/demo.js';

// Registration service: applicants, exam fees, answer-key objections and
// their refunds. Owns schema `reg`. Talks to the payment gateway.

const S = 'reg';
const SERVICE = 'registration';
const GW = () => `${config.urls.simulators}/gw`;
const EMIT_KEY = 'reg:emitEligibleVersions';

async function emitVersions(ctx: Ctx): Promise<number[]> {
  const v = (await ctx.redis.get(EMIT_KEY)) ?? process.env.EMIT_ELIGIBLE_VERSIONS ?? '1,2';
  return v.split(',').map(Number).filter(Boolean);
}

/** Announce that an applicant may sit the exam. Dual-published during the v1->v2 transition. */
async function emitEligible(ctx: Ctx, tx: Tx, a: any) {
  const v1: ApplicantEligibleV1 = {
    applicantId: a.id,
    name: a.name,
    dob: a.dob, // 'YYYY-MM-DD' (DATE columns are parsed as strings)
    phone: a.phone,
    districtPrefs: a.district_prefs,
    appliedAt: new Date(a.applied_at).toISOString(),
    accessibility: { groundFloor: a.ground_floor, scribe: a.scribe },
    photoKey: a.photo_key,
    photoVersion: a.photo_version,
  };
  const id = crypto.randomUUID();
  const versions = await emitVersions(ctx);
  await emit(
    tx,
    S,
    versions.map((v) => makeEvent('applicant.eligible', v, v === 1 ? v1 : toEligibleV2(v1), { id, key: a.id })),
  );
}

const fmtApplicant = (a: any) => ({
  id: a.id,
  name: a.name,
  dob: a.dob,
  phone: a.phone,
  districtPrefs: a.district_prefs,
  groundFloor: a.ground_floor,
  scribe: a.scribe,
  appliedAt: a.applied_at,
  feeWaiver: a.fee_waiver,
  photoVersion: a.photo_version,
  status: a.status,
});

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

async function gatewayStatus(orderId: string): Promise<GatewayStatus> {
  try {
    const r = await callService(`${GW()}/orders/${orderId}`);
    if (r.status === 404) return { status: 'unknown' };
    if (!r.ok) return { status: 'pending' };
    if (r.json.status === 'captured') return { status: 'captured', txnId: r.json.txnId };
    if (r.json.status === 'failed') return { status: 'failed' };
    return { status: 'pending' };
  } catch {
    return { status: 'pending' }; // gateway timeout: we know nothing new
  }
}

/** Query the gateway for the truth about an order and apply it. Idempotent. */
export async function reconcile(ctx: Ctx, orderId: string) {
  const status = await gatewayStatus(orderId);
  return withTx(ctx.db, async (tx) => {
    const { rows: [att] } = await tx.query(`SELECT * FROM reg.payment_attempts WHERE order_id=$1`, [orderId]);
    if (!att) return null;
    // Lock every attempt for the same purpose/ref so two reconciles cannot both "capture first".
    const { rows: all } = await tx.query(
      `SELECT * FROM reg.payment_attempts WHERE purpose=$1 AND ref_id=$2 ORDER BY attempt_no FOR UPDATE`,
      [att.purpose, att.ref_id],
    );
    const me = all.find((r) => r.order_id === orderId)!;
    const others: Attempt[] = all.filter((r) => r.order_id !== orderId).map((r) => ({ orderId: r.order_id, status: r.status, txnId: r.txn_id }));
    let effective = status;
    // An order the gateway never heard of, after 10 minutes, is a failed attempt.
    if (status.status === 'unknown' && nowMs() - new Date(me.created_at).getTime() > 10 * 60_000) effective = { status: 'failed' };
    const { next, action } = applyStatus({ orderId, status: me.status, txnId: me.txn_id }, others, effective);
    if (next.status !== me.status || next.txnId !== me.txn_id) {
      await tx.query(`UPDATE reg.payment_attempts SET status=$2, txn_id=$3, updated_at=$4 WHERE order_id=$1`, [orderId, next.status, next.txnId ?? null, now()]);
    } else {
      await tx.query(`UPDATE reg.payment_attempts SET updated_at=$2 WHERE order_id=$1`, [orderId, now()]);
    }
    if (action.kind === 'captured') {
      if (me.purpose === 'EXAM_FEE') {
        const { rows: [a] } = await tx.query(`UPDATE reg.applicants SET status='eligible' WHERE id=$1 AND status='registered' RETURNING *`, [me.ref_id]);
        if (a) await emitEligible(ctx, tx, a);
        await emit(tx, S, makeEvent('fee.paid', 1, { applicantId: me.applicant_id, orderId, txnId: next.txnId, amount: me.amount }, { key: me.applicant_id }));
      } else {
        const { rows: [o] } = await tx.query(`UPDATE reg.objections SET status='filed' WHERE id=$1 AND status='awaiting_payment' RETURNING *`, [me.ref_id]);
        if (o) await emit(tx, S, makeEvent('objection.filed', 1, { objectionId: o.id, applicantId: o.applicant_id, shift: o.shift, question: o.question, claimed: o.claimed }, { key: o.applicant_id }));
      }
    } else if (action.kind === 'refund-duplicate') {
      await createRefund(tx, `DUP-${action.txnId}`, action.txnId, me.applicant_id, me.amount, 'duplicate capture');
    }
    return { orderId, status: next.status };
  });
}

async function createRefund(tx: Tx, key: string, txnId: string, applicantId: string, amount: number, reason: string) {
  const r = await tx.query(
    `INSERT INTO reg.refunds (idempotency_key, txn_id, applicant_id, amount, reason, created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING 1`,
    [key, txnId, applicantId, amount, reason, now()],
  );
  if (r.rowCount) await enqueue(tx, S, QUEUES.refundJobs.name, [{ type: 'job.refund', payload: { key }, key: applicantId }]);
}

async function startAttempt(ctx: Ctx, purpose: 'EXAM_FEE' | 'OBJECTION', refId: string, applicantId: string, amount: number) {
  const created = await withTx(ctx.db, async (tx) => {
    // Serialise attempt creation per purpose/ref.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`${purpose}:${refId}`]);
    const { rows } = await tx.query(`SELECT order_id, status, txn_id FROM reg.payment_attempts WHERE purpose=$1 AND ref_id=$2 ORDER BY attempt_no`, [purpose, refId]);
    const open = rows.find((r) => r.status === 'created' || r.status === 'pending');
    if (rows.some((r) => r.status === 'captured')) throw new HttpError(409, 'already paid');
    if (open) return { orderId: open.order_id, reused: true }; // still unresolved: never open a second order
    if (!canStartAttempt(rows.map((r) => ({ orderId: r.order_id, status: r.status })))) throw new HttpError(409, 'payment in progress');
    const n = rows.length + 1;
    const orderId = `${purpose === 'EXAM_FEE' ? 'FEE' : 'OBJ'}-${refId}-${n}`;
    await tx.query(
      `INSERT INTO reg.payment_attempts (order_id, purpose, ref_id, applicant_id, attempt_no, amount, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,'created',$7,$7)`,
      [orderId, purpose, refId, applicantId, n, amount, now()],
    );
    return { orderId, reused: false };
  });
  // Register the order with the gateway. If this call times out, the attempt
  // stays 'created' and the reconciler resolves it by status query.
  const r = await callService(`${GW()}/orders`, {
    body: { orderId: created.orderId, amount, ref: applicantId, callbackUrl: `${config.urls.registration}/payments/callback` },
  }).catch((e) => ({ ok: false, status: 0, json: String(e) }));
  await withTx(ctx.db, (tx) => tx.query(`UPDATE reg.payment_attempts SET status='pending', updated_at=$2 WHERE order_id=$1 AND status='created'`, [created.orderId, now()]));
  return { orderId: created.orderId, gatewayAccepted: r.ok, payUrl: `${config.urls.simulators}/gw/orders/${created.orderId}/pay` };
}

// ---------------------------------------------------------------------------
// Objections and refunds
// ---------------------------------------------------------------------------

async function onKeyRevised(ctx: Ctx, e: Envelope) {
  const p = e.payload as { shift: string; version: number; final: boolean; previous: KeyEntry[]; entries: KeyEntry[] };
  await handleOnce(ctx.db, S, 'key-revisions', e, async (tx) => {
    if (p.final) await tx.query(`INSERT INTO reg.closed_objection_windows VALUES ($1,$2) ON CONFLICT DO NOTHING`, [p.shift, now()]);
    const { rows } = await tx.query(`SELECT * FROM reg.objections WHERE shift=$1 AND status IN ('filed','rejected') FOR UPDATE`, [p.shift]);
    for (const o of rows) {
      const upheld = objectionUpheld(o.claimed, p.previous[o.question - 1], p.entries[o.question - 1]);
      if (upheld) {
        await tx.query(`UPDATE reg.objections SET status='upheld', decided_key_version=$2 WHERE id=$1`, [o.id, p.version]);
        const { rows: [pay] } = await tx.query(`SELECT txn_id, amount FROM reg.payment_attempts WHERE purpose='OBJECTION' AND ref_id=$1 AND status='captured' ORDER BY attempt_no LIMIT 1`, [o.id]);
        if (pay) await createRefund(tx, `OBJ-${o.id}`, pay.txn_id, o.applicant_id, pay.amount, `objection upheld (key v${p.version}, Q${o.question})`);
      } else if (p.final && o.status === 'filed') {
        await tx.query(`UPDATE reg.objections SET status='rejected', decided_key_version=$2 WHERE id=$1`, [o.id, p.version]);
      }
    }
  });
}

async function onRefundJob(ctx: Ctx, e: Envelope) {
  const { key } = e.payload as { key: string };
  const { rows: [r] } = await ctx.db.query(`SELECT * FROM reg.refunds WHERE idempotency_key=$1`, [key]);
  if (!r || r.status === 'done') return;
  // The gateway dedupes on idempotencyKey, so a retry after a crash cannot refund twice.
  const res = await callService(`${GW()}/refunds`, { body: { idempotencyKey: key, txnId: r.txn_id, amount: r.amount } });
  if (!res.ok) throw new Error(`gateway refund failed: ${res.status}`);
  await ctx.db.query(`UPDATE reg.refunds SET status='done', gateway_refund_id=$2, done_at=$3 WHERE idempotency_key=$1 AND status='pending'`, [key, res.json.refundId, now()]);
}

// ---------------------------------------------------------------------------
// Invariants (checked by the scenario runner via GET /admin/invariants)
// ---------------------------------------------------------------------------

async function invariants(ctx: Ctx): Promise<InvariantResult[]> {
  const q = async (sql: string) => (await ctx.db.query(sql)).rows;
  // Captures net of duplicate-capture refunds must be <= 1 per fee/objection.
  const doubleCaptured = await q(`
    WITH cap AS (SELECT purpose, ref_id, txn_id FROM reg.payment_attempts WHERE status='captured')
    SELECT purpose, ref_id, count(*)::int AS captured, count(r.idempotency_key)::int AS dup_refunds
    FROM cap LEFT JOIN reg.refunds r ON r.idempotency_key = 'DUP-' || cap.txn_id
    GROUP BY purpose, ref_id HAVING count(*) - count(r.idempotency_key) > 1`);
  const upheldWithoutRefund = await q(`
    SELECT o.id FROM reg.objections o
    JOIN reg.payment_attempts p ON p.purpose='OBJECTION' AND p.ref_id=o.id AND p.status='captured'
    LEFT JOIN reg.refunds r ON r.idempotency_key = 'OBJ-' || o.id
    WHERE o.status='upheld' AND r.idempotency_key IS NULL`);
  const refundsNotUpheld = await q(`
    SELECT r.idempotency_key FROM reg.refunds r LEFT JOIN reg.objections o ON 'OBJ-' || o.id = r.idempotency_key
    WHERE r.idempotency_key LIKE 'OBJ-%' AND (o.id IS NULL OR o.status <> 'upheld')`);
  const pendingRefunds = await q(`SELECT count(*)::int AS n FROM reg.refunds WHERE status='pending'`);
  const eligibleUnpaid = await q(`
    SELECT a.id FROM reg.applicants a WHERE a.status='eligible' AND NOT a.fee_waiver
    AND NOT EXISTS (SELECT 1 FROM reg.payment_attempts p WHERE p.purpose='EXAM_FEE' AND p.ref_id=a.id AND p.status='captured')`);
  return [
    { id: 'INV1.fee-charged-at-most-once', ok: doubleCaptured.length === 0, detail: doubleCaptured.slice(0, 10) },
    { id: 'INV1.upheld-objection-has-refund', ok: upheldWithoutRefund.length === 0, detail: upheldWithoutRefund.slice(0, 10) },
    { id: 'INV1.refund-only-if-upheld', ok: refundsNotUpheld.length === 0, detail: refundsNotUpheld.slice(0, 10) },
    { id: 'INV1.eligible-only-if-paid-or-waived', ok: eligibleUnpaid.length === 0, detail: eligibleUnpaid.slice(0, 10) },
    { id: 'info.pending-refunds', ok: true, detail: pendingRefunds[0].n },
  ];
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

const RegisterBody = z.object({
  name: z.string().min(1).max(200),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().min(8).max(20),
  districtPrefs: z.array(z.enum(DISTRICTS as [string, ...string[]])).length(3).refine((a) => new Set(a).size === 3, 'preferences must differ'),
  groundFloor: z.boolean().default(false),
  scribe: z.boolean().default(false),
  feeWaiver: z.boolean().default(false),
});

export async function startApi() {
  const ctx = await bootstrap(SERVICE, S);
  const app = createApp(ctx, { invariants: () => invariants(ctx) });

  // Login for every role (the gateway forwards /api/auth here).
  app.post('/auth/login', async (req, res) => {
    const { username, password, applicantId, dob } = req.body ?? {};
    if (applicantId) {
      const { rows: [a] } = await ctx.db.query(`SELECT id FROM reg.applicants WHERE id=$1 AND dob=$2`, [applicantId, dob]);
      if (!a) throw new HttpError(401, 'invalid applicant id or date of birth');
      return void res.json({ token: issueToken(a.id, 'candidate'), role: 'candidate', sub: a.id });
    }
    const u = DEMO_USERS[username];
    if (!u || u.password !== password) throw new HttpError(401, 'invalid credentials');
    res.json({ token: issueToken(u.sub, u.role), role: u.role, sub: u.sub });
  });

  app.post('/applicants', async (req, res) => {
    const b = RegisterBody.parse(req.body);
    const a = await withTx(ctx.db, async (tx) => {
      const { rows: [{ n }] } = await tx.query(`SELECT nextval('reg.applicant_seq') AS n`);
      const id = `A${String(5_000_000 + Number(n)).padStart(7, '0')}`;
      const { rows: [a] } = await tx.query(
        `INSERT INTO reg.applicants (id,name,dob,phone,district_prefs,ground_floor,scribe,applied_at,fee_waiver,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [id, b.name, b.dob, b.phone, b.districtPrefs, b.groundFloor || b.scribe, b.scribe, now(), b.feeWaiver, b.feeWaiver ? 'eligible' : 'registered'],
      );
      if (b.feeWaiver) await emitEligible(ctx, tx, a);
      return a;
    });
    res.status(201).json({ ...fmtApplicant(a), token: issueToken(a.id, 'candidate') });
  });

  app.get('/applicants/:id', requireSelfOr('id', 'controller', 'finance'), async (req, res) => {
    const { rows: [a] } = await ctx.db.query(`SELECT * FROM reg.applicants WHERE id=$1`, [req.params.id]);
    if (!a) throw new HttpError(404, 'not found');
    const { rows: payments } = await ctx.db.query(`SELECT order_id, purpose, status, amount, created_at FROM reg.payment_attempts WHERE applicant_id=$1 ORDER BY created_at`, [a.id]);
    const { rows: objections } = await ctx.db.query(`SELECT id, shift, question, claimed, status FROM reg.objections WHERE applicant_id=$1`, [a.id]);
    const { rows: refunds } = await ctx.db.query(`SELECT idempotency_key, amount, reason, status FROM reg.refunds WHERE applicant_id=$1`, [a.id]);
    res.json({ ...fmtApplicant(a), payments, objections, refunds });
  });

  app.post('/applicants/:id/payments', requireSelfOr('id'), async (req, res) => {
    const { rows: [a] } = await ctx.db.query(`SELECT * FROM reg.applicants WHERE id=$1`, [req.params.id]);
    if (!a) throw new HttpError(404, 'not found');
    if (a.fee_waiver) throw new HttpError(409, 'fee waived');
    res.json(await startAttempt(ctx, 'EXAM_FEE', a.id, a.id, config.exam.feePaise));
  });

  // Gateway callback: verify signature, record it, then ask the gateway for the truth.
  app.post('/payments/callback', async (req, res) => {
    const ts = req.header('x-gw-timestamp') ?? '';
    const sig = req.header('x-gw-signature') ?? '';
    if (signPayload(config.gatewayCallbackSecret, ts, (req as any).rawBody ?? '') !== sig) throw new HttpError(401, 'bad signature');
    await ctx.db.query(`INSERT INTO reg.gateway_callbacks (order_id, payload, received_at) VALUES ($1,$2,$3)`, [req.body.orderId, req.body, now()]);
    const r = await reconcile(ctx, String(req.body.orderId));
    res.json({ ok: true, state: r?.status ?? 'unknown-order' });
  });

  app.post('/payments/:orderId/reconcile', requireRole('finance'), async (req, res) => void res.json(await reconcile(ctx, String(req.params.orderId))));

  const ObjectionBody = z.object({ shift: z.enum(config.exam.shifts), question: z.number().int().min(1).max(150), claimed: z.enum(['A', 'B', 'C', 'D']) });
  app.post('/applicants/:id/objections', requireSelfOr('id'), async (req, res) => {
    const b = ObjectionBody.parse(req.body);
    const id = `OB-${req.params.id}-${b.shift}-${b.question}`;
    await withTx(ctx.db, async (tx) => {
      const { rows: closed } = await tx.query(`SELECT 1 FROM reg.closed_objection_windows WHERE shift=$1`, [b.shift]);
      if (closed.length) throw new HttpError(409, 'objection window closed');
      await tx.query(
        `INSERT INTO reg.objections (id, applicant_id, shift, question, claimed, status, created_at) VALUES ($1,$2,$3,$4,$5,'awaiting_payment',$6) ON CONFLICT DO NOTHING`,
        [id, req.params.id, b.shift, b.question, b.claimed, now()],
      );
    });
    const pay = await startAttempt(ctx, 'OBJECTION', id, String(req.params.id), config.exam.objectionFeePaise);
    res.status(201).json({ objectionId: id, ...pay });
  });

  app.get('/objections', requireRole('expert', 'finance'), async (req, res) => {
    const { rows } = await ctx.db.query(
      `SELECT shift, question, claimed, status, count(*)::int AS n FROM reg.objections WHERE status <> 'awaiting_payment' GROUP BY 1,2,3,4 ORDER BY 1,2`,
    );
    res.json(rows);
  });

  app.put('/applicants/:id/photo', requireSelfOr('id'), async (req, res) => {
    const img = Buffer.from(String(req.body.imageBase64 ?? ''), 'base64');
    if (!img.length) throw new HttpError(400, 'imageBase64 required');
    const out = await withTx(ctx.db, async (tx) => {
      const { rows: [a] } = await tx.query(`SELECT * FROM reg.applicants WHERE id=$1 FOR UPDATE`, [req.params.id]);
      if (!a) throw new HttpError(404, 'not found');
      const v = a.photo_version + 1;
      const key = `photos/${a.id}/v${v}`;
      await putObject(key, img, 'image/jpeg');
      await tx.query(`UPDATE reg.applicants SET photo_key=$2, photo_version=$3 WHERE id=$1`, [a.id, key, v]);
      await emit(tx, S, makeEvent('applicant.photo_updated', 1, { applicantId: a.id, photoKey: key, photoVersion: v }, { key: a.id }));
      return { photoVersion: v };
    });
    res.json(out);
  });

  // Demo / scenario seeding: bulk applicants, already paid or waived.
  app.post('/admin/seed', requireRole('admin'), async (req, res) => {
    const count = Number(req.body.count ?? 1000);
    const seed = Number(req.body.seed ?? 1);
    const start = Number(req.body.start ?? 1);
    const BATCH = 2000;
    for (let i = 0; i < count; i += BATCH) {
      const apps = demoApplicants(Math.min(BATCH, count - i), seed, start + i);
      await withTx(ctx.db, async (tx) => {
        for (const a of apps) {
          const { rows: [row] } = await tx.query(
            `INSERT INTO reg.applicants (id,name,dob,phone,district_prefs,ground_floor,scribe,applied_at,fee_waiver,status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'eligible') ON CONFLICT DO NOTHING RETURNING *`,
            [a.id, a.name, a.dob, a.phone, a.districtPrefs, a.groundFloor, a.scribe, a.appliedAt, a.feeWaiver],
          );
          if (!row) continue;
          if (!a.feeWaiver)
            await tx.query(
              `INSERT INTO reg.payment_attempts (order_id,purpose,ref_id,applicant_id,attempt_no,amount,status,txn_id,created_at,updated_at)
               VALUES ($1,'EXAM_FEE',$2,$2,1,$3,'captured',$4,$5,$5)`,
              [`FEE-${a.id}-1`, a.id, config.exam.feePaise, `SEED-${a.id}`, now()],
            );
          await emitEligible(ctx, tx, row);
        }
      });
    }
    res.json({ seeded: count });
  });

  app.put('/admin/emit-versions', requireRole('admin'), async (req, res) => {
    const versions = z.array(z.number().int().min(1).max(2)).min(1).parse(req.body.versions);
    await ctx.redis.set(EMIT_KEY, versions.join(','));
    res.json({ versions });
  });

  finish(app, config.ports.registration, ctx);
}

export async function startWorker() {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(QUEUES.regKeyRevisions, (e) => onKeyRevised(ctx, e));
  await ctx.broker.consume(QUEUES.refundJobs, (e) => onRefundJob(ctx, e), { prefetch: 5 });
  // Reconciler: any attempt still open after the re-check interval is resolved
  // by status query. This is what rescues a payment whose callback never came.
  every(2000, 'payment-reconciler', async () => {
    const { rows } = await ctx.db.query(
      `SELECT order_id FROM reg.payment_attempts WHERE status IN ('created','pending') AND updated_at < $1 ORDER BY updated_at LIMIT 200`,
      [new Date(nowMs() - config.pendingPaymentRecheckMs)],
    );
    for (const r of rows) await reconcile(ctx, r.order_id).catch((e) => log.warn({ err: String(e), orderId: r.order_id }, 'reconcile failed'));
  });
}
