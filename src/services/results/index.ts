import { createHash } from 'node:crypto';
import { z } from 'zod';
import { bootstrap, createApp, finish, every, HttpError, type Ctx, type InvariantResult } from '../../platform/runtime.js';
import { emit, enqueue, handleOnce } from '../../platform/outbox.js';
import { makeEvent, eligibleAsV2, type Envelope } from '../../platform/envelope.js';
import { QUEUES } from '../../platform/topology.js';
import { config } from '../../platform/config.js';
import { now, nowMs } from '../../platform/clock.js';
import { requireRole, signPayload, departmentSecret } from '../../platform/auth.js';
import { getObject } from '../../platform/storage.js';
import { withTx, type Tx } from '../../platform/db.js';
import { raiseAlert } from '../../platform/alerts.js';
import { log } from '../../platform/trace.js';
import { buildMerit, meritHash, type MeritRow, type SnapshotRow } from '../../domain/merit.js';
import { demoDepartments } from '../../domain/demo.js';

// Results service: revisions of the result (immutable), publication at an
// announced minute, the lookup read model, candidate-facing explanations,
// and signed notifications to recruiting departments. Owns schema `results`.
//
// The lookup path depends ONLY on Redis: scoring, the results worker and even
// this service's Postgres can be down at peak and lookups keep working.

const S = 'results';
const SERVICE = 'results';
const SCHEDULE_KEY = 'res:schedule'; // [{revision, publishAt}] for scheduled/live revisions

// ------------------------------- staging ----------------------------------
async function loadSnapshot(key: string, sha: string): Promise<SnapshotRow[]> {
  const body = (await getObject(key)).toString();
  if (createHash('sha256').update(body).digest('hex') !== sha) throw new Error(`snapshot ${key} hash mismatch`);
  return body ? body.split('\n').map((l) => JSON.parse(l)) : [];
}

async function computeMerit(tx: Tx | Ctx['db'], snapshot: SnapshotRow[]): Promise<MeritRow[]> {
  const { rows: c } = await tx.query(`SELECT applicant_id, to_char(dob,'YYYY-MM-DD') AS dob FROM results.candidates WHERE applicant_id = ANY($1)`, [snapshot.map((r) => r.applicantId)]);
  const dob = new Map(c.map((r) => [r.applicant_id, r.dob]));
  const missing = snapshot.filter((r) => !dob.has(r.applicantId));
  if (missing.length) throw new Error(`${missing.length} candidates not yet known to results (applicant events lagging); retry`);
  const { rows: depts } = await tx.query(`SELECT id, vacancies FROM results.departments`);
  return buildMerit(snapshot, dob, depts);
}

async function insertRows(tx: Tx, revision: number, rows: MeritRow[]) {
  const CH = 5000;
  for (let i = 0; i < rows.length; i += CH) {
    const p = rows.slice(i, i + CH);
    await tx.query(
      `INSERT INTO results.result_rows (revision, applicant_id, rank, normalised, raw, correct, wrong, blank, shift, serial, key_version, norm_version, image_key, provisional_raw, key_changes, dept_id)
       SELECT $1, * FROM unnest($2::text[], $3::int[], $4::numeric[], $5::numeric[], $6::int[], $7::int[], $8::int[], $9::text[], $10::text[], $11::int[], $12::int[], $13::text[], $14::numeric[], $15::jsonb[], $16::text[])`,
      [revision, p.map((r) => r.applicantId), p.map((r) => r.rank), p.map((r) => r.normalised), p.map((r) => r.raw), p.map((r) => r.correct), p.map((r) => r.wrong), p.map((r) => r.blank),
        p.map((r) => r.shift), p.map((r) => r.serial), p.map((r) => r.keyVersion), p.map((r) => r.normVersion), p.map((r) => r.imageKey), p.map((r) => r.provisionalRaw), p.map((r) => JSON.stringify(r.keyChanges)), p.map((r) => r.deptId)],
    );
  }
}

async function onResultsComputed(ctx: Ctx, e: Envelope) {
  const p = e.payload as { normVersion: number; snapshotKey: string; snapshotSha: string; reason: string; final: boolean };
  if (!p.final) return; // invariant 6: only results scored against final keys can ever be staged
  const snapshot = await loadSnapshot(p.snapshotKey, p.snapshotSha);
  await handleOnce(ctx.db, S, 'computed', e, async (tx) => {
    const merit = await computeMerit(tx, snapshot);
    const hash = meritHash(merit);
    const { rows: [{ r }] } = await tx.query(`SELECT coalesce(max(revision),0)+1 AS r FROM results.revisions`);
    const ins = await tx.query(
      `INSERT INTO results.revisions (revision, norm_version, snapshot_key, snapshot_sha, merit_hash, candidates, reason, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'staged',$8) ON CONFLICT (norm_version) DO NOTHING RETURNING 1`,
      [r, p.normVersion, p.snapshotKey, p.snapshotSha, hash, merit.length, p.reason, now()],
    );
    if (!ins.rowCount) return;
    await insertRows(tx, r, merit);
    await emit(tx, S, makeEvent('result.staged', 1, { revision: r, normVersion: p.normVersion, snapshotKey: p.snapshotKey, snapshotSha: p.snapshotSha, meritHash: hash, reason: p.reason }));
  });
}

// ------------------------------ read model --------------------------------
const rowView = (r: any, name: string, dob: string) => ({
  applicantId: r.applicant_id,
  name,
  dob,
  rank: r.rank,
  normalised: Number(r.normalised),
  raw: Number(r.raw),
  correct: r.correct,
  wrong: r.wrong,
  blank: r.blank,
  shift: r.shift,
  provisionalRaw: r.provisional_raw === null ? null : Number(r.provisional_raw),
  keyChanges: r.key_changes,
  selected: r.dept_id,
  trace: { sheetSerial: r.serial, keyVersion: r.key_version, normalisationVersion: r.norm_version },
});

/** Write one revision into Redis (idempotent). Done BEFORE the publish minute. */
async function warmRevision(ctx: Ctx, revision: number) {
  let after = '';
  for (;;) {
    const { rows } = await ctx.db.query(
      `SELECT r.*, c.name, to_char(c.dob,'YYYY-MM-DD') AS dob_s FROM results.result_rows r JOIN results.candidates c USING (applicant_id)
       WHERE revision=$1 AND applicant_id > $2 ORDER BY applicant_id LIMIT 5000`,
      [revision, after],
    );
    if (!rows.length) break;
    const m = ctx.redis.pipeline();
    for (const r of rows) m.hset(`res:r${revision}`, r.applicant_id, JSON.stringify(rowView(r, r.name, r.dob_s)));
    await m.exec();
    after = rows[rows.length - 1].applicant_id;
  }
  const { rows: changes } = await ctx.db.query(`SELECT * FROM results.candidate_changes WHERE revision=$1`, [revision]);
  const m = ctx.redis.pipeline();
  for (const c of changes) m.hset(`res:changes`, `${c.applicant_id}:${c.revision}`, JSON.stringify({ revision: c.revision, from: c.prev_revision, before: c.before, after: c.after, reason: c.reason }));
  await m.exec();
  const { rows: [rv] } = await ctx.db.query(`SELECT revision, reason, publish_at FROM results.revisions WHERE revision=$1`, [revision]);
  await ctx.redis.hset('res:revisions', String(revision), JSON.stringify(rv));
}

async function writeSchedule(ctx: Ctx) {
  const { rows } = await ctx.db.query(`SELECT revision, publish_at FROM results.revisions WHERE status IN ('scheduled','live','superseded') AND publish_at IS NOT NULL ORDER BY revision`);
  await ctx.redis.set(SCHEDULE_KEY, JSON.stringify(rows.map((r) => ({ revision: r.revision, publishAt: new Date(r.publish_at).getTime() }))));
}

// --------------------------- going live (ticker) --------------------------
/**
 * Visibility does NOT depend on this ticker: lookups compare the clock with
 * publishAt themselves. This only records the state change and starts the
 * notifications (candidates and departments).
 */
async function goLive(ctx: Ctx) {
  await withTx(ctx.db, async (tx) => {
    const { rows } = await tx.query(`SELECT * FROM results.revisions WHERE status='scheduled' AND publish_at <= $1 ORDER BY revision FOR UPDATE SKIP LOCKED`, [now()]);
    for (const rev of rows) {
      const { rows: [prev] } = await tx.query(`SELECT revision FROM results.revisions WHERE status='live' FOR UPDATE`);
      await tx.query(`UPDATE results.revisions SET status='superseded' WHERE status='live'`);
      await tx.query(`UPDATE results.revisions SET status='live', published_at=$2 WHERE revision=$1`, [rev.revision, now()]);
      await emit(tx, S, makeEvent('result.published', 1, { revision: rev.revision, previous: prev?.revision ?? null, publishAt: rev.publish_at, meritHash: rev.merit_hash, reason: rev.reason }));
      await enqueue(tx, S, QUEUES.resultFanoutJobs.name, [{ type: 'job.result-fanout', payload: { revision: rev.revision, previous: prev?.revision ?? null, after: '' } }]);
      await queueDeptDeliveries(tx, rev.revision, prev?.revision ?? null, rev.reason);
    }
  });
}

/** Signed, per-department notifications: full list on first publication, changes on corrections. */
async function queueDeptDeliveries(tx: Tx, revision: number, previous: number | null, reason: string) {
  const { rows: depts } = await tx.query(`SELECT id FROM results.departments ORDER BY id`);
  for (const d of depts) {
    const { rows: cur } = await tx.query(`SELECT applicant_id, rank FROM results.result_rows WHERE revision=$1 AND dept_id=$2 ORDER BY rank`, [revision, d.id]);
    let payload: any;
    if (previous === null) {
      payload = { type: 'selection.list', revision, departmentId: d.id, selected: cur.map((r) => ({ applicantId: r.applicant_id, rank: r.rank, selectionId: `${d.id}:${r.applicant_id}` })) };
    } else {
      const { rows: old } = await tx.query(`SELECT applicant_id, rank FROM results.result_rows WHERE revision=$1 AND dept_id=$2`, [previous, d.id]);
      const oldMap = new Map(old.map((r) => [r.applicant_id, r.rank]));
      const curMap = new Map(cur.map((r) => [r.applicant_id, r.rank]));
      const added = cur.filter((r) => !oldMap.has(r.applicant_id)).map((r) => ({ applicantId: r.applicant_id, rank: r.rank }));
      const withdrawn = old.filter((r) => !curMap.has(r.applicant_id)).map((r) => ({ applicantId: r.applicant_id, previousRank: r.rank, selectionId: `${d.id}:${r.applicant_id}` }));
      const rankChanged = cur.filter((r) => oldMap.has(r.applicant_id) && oldMap.get(r.applicant_id) !== r.rank).map((r) => ({ applicantId: r.applicant_id, from: oldMap.get(r.applicant_id), to: r.rank }));
      if (!added.length && !withdrawn.length && !rankChanged.length) continue; // department not affected
      payload = { type: 'selection.changed', revision, previousRevision: previous, departmentId: d.id, reason, added, withdrawn, rankChanged };
    }
    const key = `rev${revision}:${d.id}`;
    await tx.query(
      `INSERT INTO results.dept_deliveries (dept_id, delivery_key, payload, next_attempt_at, created_at) VALUES ($1,$2,$3,$4,$4) ON CONFLICT DO NOTHING`,
      [d.id, key, { deliveryId: key, ...payload }, now()],
    );
  }
}

async function onFanoutJob(ctx: Ctx, e: Envelope) {
  const { revision, previous, after } = e.payload as { revision: number; previous: number | null; after: string };
  await withTx(ctx.db, async (tx) => {
    // Corrections: only candidates whose result changed are notified.
    const { rows } = previous === null
      ? await tx.query(`SELECT applicant_id, rank, normalised FROM results.result_rows WHERE revision=$1 AND applicant_id > $2 ORDER BY applicant_id LIMIT 5000`, [revision, after])
      : await tx.query(`SELECT c.applicant_id, r.rank, r.normalised FROM results.candidate_changes c JOIN results.result_rows r ON r.revision=c.revision AND r.applicant_id=c.applicant_id
                        WHERE c.revision=$1 AND c.applicant_id > $2 ORDER BY c.applicant_id LIMIT 5000`, [revision, after]);
    if (!rows.length) return;
    await emit(tx, S, rows.map((r) => makeEvent('notification.requested', 1, {
      key: `result:r${revision}:${r.applicant_id}`,
      applicantId: r.applicant_id,
      template: previous === null ? 'result.published' : 'result.revised',
      data: { revision, rank: r.rank, normalised: Number(r.normalised) },
    }, { key: r.applicant_id })));
    await enqueue(tx, S, QUEUES.resultFanoutJobs.name, [{ type: 'job.result-fanout', payload: { revision, previous, after: rows[rows.length - 1].applicant_id } }]);
  });
}

async function dispatchDepartments(ctx: Ctx) {
  // Oldest pending delivery per department (keeps each department's feed in order).
  const { rows: heads } = await ctx.db.query(
    `SELECT DISTINCT ON (dept_id) id FROM results.dept_deliveries WHERE status='pending' AND next_attempt_at <= $1 ORDER BY dept_id, id`,
    [now()],
  );
  for (const h of heads) {
    // Row lock while sending: two dispatcher replicas never send the same delivery at once.
    await withTx(ctx.db, async (tx) => {
      const { rows: [d] } = await tx.query(
        `SELECT d.*, x.endpoint_url, x.secret FROM results.dept_deliveries d JOIN results.departments x ON x.id=d.dept_id
         WHERE d.id=$1 AND d.status='pending' FOR UPDATE OF d SKIP LOCKED`,
        [h.id],
      );
      if (!d) return;
      const body = JSON.stringify(d.payload);
      const ts = String(Math.floor(nowMs() / 1000));
      let ok = false;
      let err = '';
      try {
        const r = await fetch(d.endpoint_url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-ph-timestamp': ts, 'x-ph-signature': signPayload(d.secret, ts, body), 'x-ph-delivery': d.delivery_key },
          body,
          signal: AbortSignal.timeout(5000),
        });
        ok = r.ok;
        err = ok ? '' : `HTTP ${r.status}`;
      } catch (e) {
        err = String(e);
      }
      if (ok) {
        await tx.query(`UPDATE results.dept_deliveries SET status='delivered', delivered_at=$2, attempts=attempts+1 WHERE id=$1`, [d.id, now()]);
      } else {
        const attempts = d.attempts + 1;
        const backoffMs = Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 20)); // 2s, 4s ... capped at 15 min; never gives up
        await tx.query(`UPDATE results.dept_deliveries SET attempts=$2, next_attempt_at=$3, last_error=$4 WHERE id=$1`, [d.id, attempts, new Date(nowMs() + backoffMs), err]);
        if ([5, 20, 100].includes(attempts)) await raiseAlert(ctx.redis, { kind: 'department-unreachable', dept: d.dept_id, delivery: d.delivery_key, attempts, err });
      }
    });
  }
}

// ------------------------------ merit rebuild -----------------------------
/** Scenario 18: rebuild result rows from the event history + immutable snapshots, verify against published hashes. */
async function rebuildMerit(ctx: Ctx) {
  const { rows: staged } = await ctx.db.query(`SELECT envelope FROM results.outbox WHERE routing_key='result.staged.v1' ORDER BY seq`);
  const { rows: published } = await ctx.db.query(`SELECT envelope FROM results.outbox WHERE routing_key='result.published.v1' ORDER BY seq`);
  const publishedHash = new Map(published.map((p) => [p.envelope.payload.revision, p.envelope.payload.meritHash]));
  const report = [];
  for (const { envelope } of staged) {
    const p = envelope.payload;
    const snapshot = await loadSnapshot(p.snapshotKey, p.snapshotSha);
    const merit = await computeMerit(ctx.db, snapshot);
    const hash = meritHash(merit);
    await withTx(ctx.db, async (tx) => {
      await tx.query(`DELETE FROM results.result_rows WHERE revision=$1`, [p.revision]);
      await insertRows(tx, p.revision, merit);
    });
    report.push({ revision: p.revision, rebuiltHash: hash, stagedHash: p.meritHash, publishedHash: publishedHash.get(p.revision) ?? null, matches: hash === p.meritHash && (!publishedHash.has(p.revision) || hash === publishedHash.get(p.revision)) });
  }
  return report;
}

// ------------------------------- invariants -------------------------------
async function invariants(ctx: Ctx): Promise<InvariantResult[]> {
  const { rows: revs } = await ctx.db.query(`SELECT * FROM results.revisions ORDER BY revision`);
  const bad: unknown[] = [];
  for (const r of revs) {
    const { rows } = await ctx.db.query(`SELECT applicant_id, rank, normalised, dept_id FROM results.result_rows WHERE revision=$1`, [r.revision]);
    const h = meritHash(rows.map((x) => ({ applicantId: x.applicant_id, rank: x.rank, normalised: x.normalised, deptId: x.dept_id })));
    if (h !== r.merit_hash) bad.push({ revision: r.revision, stored: r.merit_hash, actual: h });
  }
  const { rows: live } = await ctx.db.query(`SELECT count(*)::int AS n FROM results.revisions WHERE status='live'`);
  const { rows: untraceable } = await ctx.db.query(`SELECT count(*)::int AS n FROM results.result_rows WHERE serial IS NULL OR image_key IS NULL OR key_version IS NULL OR norm_version IS NULL`);
  const { rows: unexplained } = await ctx.db.query(`
    SELECT r.revision FROM results.revisions r WHERE r.status IN ('live','superseded') AND r.revision > 1
    AND EXISTS (SELECT 1 FROM results.result_rows a JOIN results.result_rows b ON b.applicant_id=a.applicant_id AND b.revision=r.revision-1
                WHERE a.revision=r.revision AND (a.rank<>b.rank OR a.normalised<>b.normalised OR a.dept_id IS DISTINCT FROM b.dept_id)
                AND NOT EXISTS (SELECT 1 FROM results.candidate_changes c WHERE c.revision=r.revision AND c.applicant_id=a.applicant_id))`);
  const { rows: liveRows } = await ctx.db.query(`SELECT revision FROM results.revisions WHERE status IN ('scheduled','live')`);
  const rmMissing: number[] = [];
  for (const r of liveRows) if (!(await ctx.redis.hlen(`res:r${r.revision}`))) rmMissing.push(r.revision);
  return [
    { id: 'INV5.every-mark-traceable', ok: untraceable[0].n === 0, detail: untraceable[0].n },
    { id: 'INV7.revisions-immutable(hash)', ok: bad.length === 0, detail: bad },
    { id: 'INV7.at-most-one-live-revision', ok: live[0].n <= 1, detail: live[0].n },
    { id: 'INV7.every-change-explained', ok: unexplained.length === 0, detail: unexplained },
    { id: 'INV12.read-model-warm', ok: rmMissing.length === 0, detail: rmMissing },
  ];
}

// --------------------------------- API ------------------------------------
let scheduleCache: { revision: number; publishAt: number }[] = [];

export async function startApi() {
  const ctx = await bootstrap(SERVICE, S);
  const app = createApp(ctx, {
    invariants: () => invariants(ctx),
    reset: async () => {
      const keys = await ctx.redis.keys('res:*');
      for (let i = 0; i < keys.length; i += 500) await ctx.redis.del(...keys.slice(i, i + 500));
      scheduleCache = [];
    },
  });
  // Keep the schedule in memory, refreshed from Redis; lookups never touch Postgres.
  const refresh = async () => {
    try {
      const s = await ctx.redis.get(SCHEDULE_KEY);
      scheduleCache = s ? JSON.parse(s) : [];
    } catch {
      /* keep last known schedule */
    }
  };
  await refresh();
  setInterval(refresh, 500).unref();

  app.post('/admin/seed-departments', requireRole('admin'), async (req, res) => {
    const depts = demoDepartments(Number(req.body.applicants ?? 1000));
    for (const d of depts)
      await ctx.db.query(`INSERT INTO results.departments VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET vacancies=EXCLUDED.vacancies`, [d.id, d.name, d.vacancies, `${config.urls.simulators}/dept/${d.id}/hook`, departmentSecret(d.id)]);
    res.json({ departments: depts.length, vacancies: depts.reduce((s, d) => s + d.vacancies, 0) });
  });

  app.get('/revisions', requireRole('controller'), async (_req, res) => void res.json((await ctx.db.query(`SELECT revision, norm_version, reason, status, publish_at, published_at, merit_hash, candidates FROM results.revisions ORDER BY revision`)).rows));

  /** Schedule a staged revision for an exact publication minute. */
  app.post('/publications', requireRole('controller'), async (req, res) => {
    const b = z.object({ revision: z.number().int(), publishAt: z.string() }).parse(req.body);
    const at = new Date(b.publishAt);
    if (at.getSeconds() || at.getMilliseconds()) throw new HttpError(400, 'publishAt must be an exact minute');
    const out = await withTx(ctx.db, async (tx) => {
      const { rows: [r] } = await tx.query(`SELECT * FROM results.revisions WHERE revision=$1 FOR UPDATE`, [b.revision]);
      if (!r) throw new HttpError(404, 'no such revision');
      if (r.status !== 'staged') throw new HttpError(409, `revision is ${r.status}`);
      const { rows: [prev] } = await tx.query(`SELECT revision FROM results.revisions WHERE status IN ('live','scheduled') ORDER BY revision DESC LIMIT 1`);
      if (prev && prev.revision > r.revision) throw new HttpError(409, 'a newer revision is already scheduled or live');
      if (!prev && at.getTime() <= nowMs()) throw new HttpError(400, 'first publication must be scheduled for a future minute');
      if (prev) {
        // A correction: record, per candidate, exactly what changed and why (invariant 7).
        await tx.query(
          `INSERT INTO results.candidate_changes (revision, applicant_id, prev_revision, before, after, reason)
           SELECT $1, a.applicant_id, $2,
             CASE WHEN b.applicant_id IS NULL THEN NULL ELSE jsonb_build_object('rank', b.rank, 'normalised', b.normalised, 'raw', b.raw, 'selected', b.dept_id) END,
             jsonb_build_object('rank', a.rank, 'normalised', a.normalised, 'raw', a.raw, 'selected', a.dept_id), $3
           FROM results.result_rows a LEFT JOIN results.result_rows b ON b.revision=$2 AND b.applicant_id=a.applicant_id
           WHERE a.revision=$1 AND (b.applicant_id IS NULL OR a.rank<>b.rank OR a.normalised<>b.normalised OR a.raw<>b.raw OR a.dept_id IS DISTINCT FROM b.dept_id)
           ON CONFLICT DO NOTHING`,
          [r.revision, prev.revision, r.reason],
        );
      }
      await tx.query(`UPDATE results.revisions SET status='scheduled', publish_at=$2 WHERE revision=$1`, [r.revision, at]);
      const { rows: [{ n }] } = await tx.query(`SELECT count(*)::int AS n FROM results.candidate_changes WHERE revision=$1`, [r.revision]);
      return { revision: r.revision, publishAt: at, changedCandidates: n };
    });
    await warmRevision(ctx, b.revision); // read model ready before the minute
    await writeSchedule(ctx);
    await refresh();
    res.json(out);
  });

  /** Result lookup. Auth: candidate token, or roll number + date of birth (no dependency on the login service). */
  app.get('/results/:id', async (req, res) => {
    const id = String(req.params.id);
    const tokenOk = req.auth && (req.auth.role === 'admin' || (req.auth.role === 'candidate' && req.auth.sub === id));
    const t = nowMs();
    const visible = scheduleCache.filter((s) => s.publishAt <= t);
    if (!visible.length) {
      const next = scheduleCache[0];
      return void res.status(200).set('cache-control', 'no-store').json({ status: 'not_published', publishAt: next ? new Date(next.publishAt) : null });
    }
    const cur = visible[visible.length - 1];
    const raw = await ctx.redis.hget(`res:r${cur.revision}`, id);
    if (!raw) return void res.status(404).json({ error: 'no result for this roll number' });
    const row = JSON.parse(raw);
    if (!tokenOk && req.query.dob !== row.dob) return void res.status(404).json({ error: 'no result for this roll number' }); // same answer: no enumeration
    // Revision history visible to the candidate: every correction that changed their result.
    const history = [];
    for (const v of visible.slice(1)) {
      const c = await ctx.redis.hget('res:changes', `${id}:${v.revision}`);
      if (c) history.push(JSON.parse(c));
    }
    const revInfo = await ctx.redis.hget('res:revisions', String(cur.revision));
    res.set('cache-control', 'private, max-age=30').json({ status: 'published', revision: cur.revision, revisionInfo: revInfo ? JSON.parse(revInfo) : null, ...row, dob: undefined, corrections: history });
  });

  /** Public QR check for a selection letter. */
  app.get('/verify/selection/:deptId/:applicantId', async (req, res) => {
    const t = nowMs();
    const visible = scheduleCache.filter((s) => s.publishAt <= t);
    if (!visible.length) throw new HttpError(404, 'unknown selection');
    const cur = visible[visible.length - 1];
    const raw = await ctx.redis.hget(`res:r${cur.revision}`, String(req.params.applicantId));
    const row = raw ? JSON.parse(raw) : null;
    const valid = row?.selected === req.params.deptId;
    res.json({ selectionId: `${req.params.deptId}:${req.params.applicantId}`, valid, status: valid ? 'valid' : 'withdrawn-or-unknown', asOfRevision: cur.revision });
  });

  app.get('/departments/:id/selections', requireRole('department', 'controller'), async (req, res) => {
    if (req.auth!.role === 'department' && req.auth!.sub !== req.params.id) throw new HttpError(403, 'forbidden');
    const { rows: [live] } = await ctx.db.query(`SELECT revision FROM results.revisions WHERE status='live'`);
    if (!live) return void res.json({ revision: null, selected: [] });
    const { rows } = await ctx.db.query(`SELECT applicant_id, rank FROM results.result_rows WHERE revision=$1 AND dept_id=$2 ORDER BY rank`, [live.revision, req.params.id]);
    res.json({ revision: live.revision, selected: rows });
  });

  /** Pull feed: a department that was down can catch up from its last seen id. */
  app.get('/departments/:id/feed', requireRole('department', 'controller'), async (req, res) => {
    if (req.auth!.role === 'department' && req.auth!.sub !== req.params.id) throw new HttpError(403, 'forbidden');
    const { rows } = await ctx.db.query(`SELECT id, delivery_key, payload, status, created_at FROM results.dept_deliveries WHERE dept_id=$1 AND id > $2 ORDER BY id`, [req.params.id, Number(req.query.after ?? 0)]);
    res.json(rows);
  });

  app.get('/departments/deliveries', requireRole('controller'), async (_req, res) =>
    void res.json((await ctx.db.query(`SELECT dept_id, delivery_key, status, attempts, last_error, next_attempt_at FROM results.dept_deliveries ORDER BY id`)).rows));

  app.post('/admin/read-model/rebuild', requireRole('admin'), async (_req, res) => {
    const keys = await ctx.redis.keys('res:*');
    for (let i = 0; i < keys.length; i += 500) await ctx.redis.del(...keys.slice(i, i + 500));
    const { rows } = await ctx.db.query(`SELECT revision FROM results.revisions WHERE status IN ('scheduled','live','superseded') ORDER BY revision`);
    for (const r of rows) await warmRevision(ctx, r.revision);
    await writeSchedule(ctx);
    await refresh();
    res.json({ revisions: rows.map((r) => r.revision) });
  });

  app.delete('/admin/merit', requireRole('admin'), async (_req, res) => {
    await ctx.db.query(`DELETE FROM results.result_rows`);
    res.json({ deleted: true });
  });
  app.post('/admin/merit/rebuild', requireRole('admin'), async (_req, res) => void res.json(await rebuildMerit(ctx)));

  app.get('/merit', requireRole('controller'), async (req, res) => {
    const rev = Number(req.query.revision ?? 0) || (await ctx.db.query(`SELECT max(revision) AS r FROM results.revisions`)).rows[0].r;
    const { rows } = await ctx.db.query(`SELECT applicant_id, rank, normalised, wrong, dept_id FROM results.result_rows WHERE revision=$1 ORDER BY rank LIMIT $2`, [rev, Math.min(10000, Number(req.query.limit ?? 100))]);
    res.json({ revision: rev, rows });
  });

  finish(app, config.ports.results, ctx);
}

async function onApplicant(ctx: Ctx, e: Envelope) {
  const a = eligibleAsV2(e);
  await handleOnce(ctx.db, S, 'applicants', e, async (tx) => {
    await tx.query(`INSERT INTO results.candidates VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [a.applicantId, a.person.fullName, a.person.dob]);
  });
}

export async function startWorker() {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(QUEUES.resultsApplicants, (e) => onApplicant(ctx, e), { prefetch: 100 });
  await ctx.broker.consume(QUEUES.resultsComputed, (e) => onResultsComputed(ctx, e), { prefetch: 1 });
  await ctx.broker.consume(QUEUES.resultFanoutJobs, (e) => onFanoutJob(ctx, e), { prefetch: 2 });
  every(500, 'go-live', () => goLive(ctx));
}

export async function startDispatcher() {
  const ctx = await bootstrap(SERVICE, S);
  every(1000, 'dept-dispatch', () => dispatchDepartments(ctx));
  log.info('department dispatcher running');
}

