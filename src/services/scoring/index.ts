import { createHash } from 'node:crypto';
import { z } from 'zod';
import { bootstrap, createApp, finish, every, HttpError, type Ctx, type InvariantResult } from '../../platform/runtime.js';
import { emit, enqueue, handleOnce } from '../../platform/outbox.js';
import { makeEvent, type Envelope } from '../../platform/envelope.js';
import { QUEUES } from '../../platform/topology.js';
import { config } from '../../platform/config.js';
import { now } from '../../platform/clock.js';
import { requireRole } from '../../platform/auth.js';
import { putObject } from '../../platform/storage.js';
import { withTx, type Tx } from '../../platform/db.js';
import { log } from '../../platform/trace.js';
import { raiseAlert } from '../../platform/alerts.js';
import { scoreSheet, explainKeyChange, normalisationParams, normalise, type AnswerKey, type KeyEntry, type Option } from '../../domain/scoring.js';

// Scoring service: answer keys (versioned), raw scores per (sheet, key
// version), and normalisation runs. Owns schema `score`.
//
// The long-running "revised key -> re-score -> re-normalise -> republish"
// process is driven by events and one idempotent process-manager tick:
//   key revised  -> rescore jobs (batches of serials) -> scores rows
//   every 2 s    -> if every shift is closed, has a FINAL key, and every
//                   sheet has a score for it -> compute normalisation once
//                   (fingerprinted), write snapshot, emit results.computed.
// If any step fails it is retried; until it succeeds the previously
// published result stays live, so a failure never shows a half-updated result.

const S = 'score';
const SERVICE = 'scoring';
const METHOD = 'z-score-v1 (population SD, round half away from zero to 2dp)';
const FAULT_KEY = 'score:normalisationFault';
const RECOMPUTE_KEY = 'score:recomputeRequest';

const shiftLock = (tx: Tx, shift: string, exclusive: boolean) =>
  tx.query(exclusive ? `SELECT pg_advisory_xact_lock(hashtext($1))` : `SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`score:shift:${shift}`]);

async function latestKey(tx: Tx | Ctx['db'], shift: string): Promise<{ version: number; final: boolean; entries: AnswerKey } | null> {
  const { rows: [k] } = await tx.query(`SELECT version, final, entries FROM score.answer_keys WHERE shift=$1 ORDER BY version DESC LIMIT 1`, [shift]);
  return k ?? null;
}

async function insertScores(tx: Tx, keyVersion: number, sheets: { serial: string; responses: string }[], key: AnswerKey) {
  if (!sheets.length) return 0;
  const sc = sheets.map((s) => ({ serial: s.serial, ...scoreSheet(s.responses, key) }));
  const r = await tx.query(
    `INSERT INTO score.scores (serial, key_version, raw, correct, wrong, blank, dropped, scored_at)
     SELECT s, $7, r, c, w, b, d, $8 FROM unnest($1::text[], $2::numeric[], $3::int[], $4::int[], $5::int[], $6::int[]) AS t(s, r, c, w, b, d)
     ON CONFLICT DO NOTHING`,
    [sc.map((x) => x.serial), sc.map((x) => x.raw), sc.map((x) => x.correct), sc.map((x) => x.wrong), sc.map((x) => x.blank), sc.map((x) => x.dropped), keyVersion, now()],
  );
  return r.rowCount ?? 0;
}

// ------------------------------- consumers --------------------------------
async function onSheetEvent(ctx: Ctx, e: Envelope) {
  const p = e.payload;
  await handleOnce(ctx.db, S, 'sheets', e, async (tx) => {
    if (e.type === 'sheet.read') {
      await shiftLock(tx, p.shift, false); // serialises with key publication for this shift
      await tx.query(
        `INSERT INTO score.sheets (serial, applicant_id, shift, responses, image_key, image_sha, source, received_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (serial) DO UPDATE SET voided=false`,
        [p.serial, p.applicantId, p.shift, p.responses, p.imageKey, p.imageSha, p.source, now()],
      );
      const key = await latestKey(tx, p.shift);
      if (key) await insertScores(tx, key.version, [{ serial: p.serial, responses: p.responses }], key.entries);
    } else if (e.type === 'sheet.voided') {
      await tx.query(`UPDATE score.sheets SET voided=true WHERE serial=$1`, [p.serial]);
    } else if (e.type === 'scanning.shift_closed') {
      await tx.query(`INSERT INTO score.shift_closures VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [p.shift, p.sheetCount, p.serialsHash, now()]);
    }
  });
}

async function onRescoreJob(ctx: Ctx, e: Envelope) {
  const { shift, keyVersion, serials } = e.payload as { shift: string; keyVersion: number; serials: string[] };
  await withTx(ctx.db, async (tx) => {
    const { rows: [k] } = await tx.query(`SELECT entries FROM score.answer_keys WHERE shift=$1 AND version=$2`, [shift, keyVersion]);
    if (!k) throw new Error(`key ${shift} v${keyVersion} not found`);
    // Only sheets not yet scored for this version: a redelivered batch does nothing.
    const { rows } = await tx.query(
      `SELECT s.serial, s.responses FROM score.sheets s WHERE s.serial = ANY($1)
       AND NOT EXISTS (SELECT 1 FROM score.scores x WHERE x.serial=s.serial AND x.key_version=$2)`,
      [serials, keyVersion],
    );
    await insertScores(tx, keyVersion, rows, k.entries);
  });
  if (process.env.CRASH_AFTER_RESCORE_JOBS) {
    const n = await ctx.redis.incr('score:test:rescoreJobs');
    if (n === Number(process.env.CRASH_AFTER_RESCORE_JOBS)) {
      log.warn('test fault: crashing scoring worker mid re-score');
      process.exit(137);
    }
  }
}

// --------------------------- the process manager --------------------------
export async function maybeFinalise(ctx: Ctx): Promise<{ state: string; detail?: unknown }> {
  return withTx(ctx.db, async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('score:finalise'))`);
    const blockers: string[] = [];
    const keyVersions: Record<string, number> = {};
    const closures: Record<string, string> = {};
    const counts: Record<string, number> = {};
    for (const shift of config.exam.shifts) {
      const { rows: [c] } = await tx.query(`SELECT * FROM score.shift_closures WHERE shift=$1`, [shift]);
      const k = await latestKey(tx, shift);
      if (!c) blockers.push(`${shift}: scanning not closed`);
      if (!k?.final) blockers.push(`${shift}: no final key`);
      if (!c || !k?.final) continue;
      keyVersions[shift] = k.version;
      closures[shift] = c.serials_hash;
      const { rows: [n] } = await tx.query(
        `SELECT count(*)::int AS all_sheets, count(*) FILTER (WHERE NOT s.voided)::int AS sheets,
                count(x.serial) FILTER (WHERE NOT s.voided)::int AS scored FROM score.sheets s
         LEFT JOIN score.scores x ON x.serial=s.serial AND x.key_version=$2 WHERE s.shift=$1`,
        [shift, k.version],
      );
      counts[shift] = n.sheets;
      if (n.all_sheets < c.sheet_count) blockers.push(`${shift}: ${n.all_sheets}/${c.sheet_count} sheets received`);
      if (n.scored < n.sheets) blockers.push(`${shift}: ${n.scored}/${n.sheets} scored against final key v${k.version}`);
    }
    if (blockers.length) return { state: 'waiting', detail: blockers };

    const faultRaw = await ctx.redis.get(FAULT_KEY);
    const fault = faultRaw ? JSON.parse(faultRaw) : null;
    const recompute = await ctx.redis.get(RECOMPUTE_KEY);
    const fingerprint = createHash('sha256').update(JSON.stringify({ keyVersions, closures, counts, method: METHOD, fault, recompute })).digest('hex');
    const { rows: [exists] } = await tx.query(`SELECT version FROM score.normalisations WHERE fingerprint=$1`, [fingerprint]);
    if (exists) return { state: 'up-to-date', detail: { normVersion: exists.version } };

    // Everything is scored against the final keys: compute.
    const { rows } = await tx.query(
      `SELECT s.serial, s.applicant_id, s.shift, s.responses, s.image_key, x.key_version, x.raw, x.correct, x.wrong, x.blank, x.dropped
       FROM score.sheets s JOIN score.scores x ON x.serial=s.serial
       WHERE NOT s.voided AND (s.shift, x.key_version) IN (SELECT * FROM unnest($1::text[], $2::int[]))
       ORDER BY s.applicant_id`,
      [Object.keys(keyVersions), Object.values(keyVersions)],
    );
    const byShift: Record<string, number[]> = {};
    for (const r of rows) (byShift[r.shift] ??= []).push(r.raw);
    const params = normalisationParams(byShift);
    if (fault?.shift && params.perShift[fault.shift]) params.perShift[fault.shift].mean += Number(fault.meanOffset ?? 5); // injected bug (scenario 14)
    const { rows: provisional } = await tx.query(`SELECT shift, entries FROM score.answer_keys WHERE version=1`);
    const firstKey = Object.fromEntries(provisional.map((p) => [p.shift, p.entries as AnswerKey]));
    const { rows: finals } = await tx.query(`SELECT shift, entries FROM score.answer_keys WHERE (shift, version) IN (SELECT * FROM unnest($1::text[], $2::int[]))`, [Object.keys(keyVersions), Object.values(keyVersions)]);
    const finalKey = Object.fromEntries(finals.map((p) => [p.shift, p.entries as AnswerKey]));

    const reason = recompute ? JSON.parse(recompute).reason : 'scores complete against final keys';
    const { rows: [nv] } = await tx.query(
      `INSERT INTO score.normalisations (fingerprint, key_versions, params, method, reason, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING version`,
      [fingerprint, keyVersions, params, METHOD, reason, now()],
    );
    const lines = rows.map((r) => {
      const prov = firstKey[r.shift] ? scoreSheet(r.responses, firstKey[r.shift]) : null;
      return JSON.stringify({
        applicantId: r.applicant_id,
        serial: r.serial,
        shift: r.shift,
        imageKey: r.image_key,
        keyVersion: r.key_version,
        normVersion: nv.version,
        raw: r.raw,
        correct: r.correct,
        wrong: r.wrong,
        blank: r.blank,
        dropped: r.dropped,
        normalised: normalise(r.raw, r.shift, params),
        provisionalRaw: prov?.raw ?? null,
        keyChanges: firstKey[r.shift] ? explainKeyChange(r.responses, firstKey[r.shift], finalKey[r.shift]) : [],
      });
    });
    const body = lines.join('\n');
    const sha = createHash('sha256').update(body).digest('hex');
    const snapshotKey = `snapshots/normalisation-v${nv.version}.jsonl`;
    await putObject(snapshotKey, body, 'application/x-ndjson');
    await tx.query(`UPDATE score.normalisations SET snapshot_key=$2, snapshot_sha=$3, candidates=$4 WHERE version=$1`, [nv.version, snapshotKey, sha, rows.length]);
    await emit(tx, S, makeEvent('results.computed', 1, { normVersion: nv.version, keyVersions, params, method: METHOD, snapshotKey, snapshotSha: sha, candidates: rows.length, reason, final: true }));
    log.info({ normVersion: nv.version, candidates: rows.length }, 'normalisation computed');
    return { state: 'computed', detail: { normVersion: nv.version, candidates: rows.length } };
  });
}

// ------------------------------- invariants -------------------------------
async function invariants(ctx: Ctx): Promise<InvariantResult[]> {
  const { rows: [r] } = await ctx.db.query(`SELECT
    (SELECT count(*)::int FROM (SELECT serial, key_version FROM score.scores GROUP BY 1,2 HAVING count(*)>1) d) AS double_scored,
    (SELECT count(*)::int FROM score.normalisations n WHERE EXISTS (
       SELECT 1 FROM jsonb_each_text(n.key_versions) kv JOIN score.answer_keys k ON k.shift=kv.key AND k.version=kv.value::int WHERE NOT k.final)) AS normalised_with_non_final_key`);
  return [
    { id: 'INV4.scored-at-most-once-per-key', ok: r.double_scored === 0, detail: r.double_scored },
    { id: 'INV6.normalised-only-with-final-keys', ok: r.normalised_with_non_final_key === 0, detail: r.normalised_with_non_final_key },
  ];
}

// --------------------------------- API ------------------------------------
const KeyBody = z.object({
  // Either a 150-letter string, or explicit entries for multi-answer / dropped questions.
  answers: z.string().regex(/^[ABCD]{150}$/).optional(),
  entries: z.array(z.object({ accept: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1), dropped: z.boolean().default(false) })).length(150).optional(),
  changes: z.array(z.object({ question: z.number().int().min(1).max(150), accept: z.array(z.enum(['A', 'B', 'C', 'D'])).optional(), dropped: z.boolean().optional() })).optional(),
  final: z.boolean().default(false),
  reason: z.string().min(3),
});

export async function startApi() {
  const ctx = await bootstrap(SERVICE, S);
  const app = createApp(ctx, { invariants: () => invariants(ctx), reset: async () => void (await ctx.redis.del(FAULT_KEY, RECOMPUTE_KEY, 'score:test:rescoreJobs')) });

  /** Publish a key version: a full key, or `changes` applied to the latest version. */
  app.post('/keys/:shift', requireRole('expert'), async (req, res) => {
    const shift = z.enum(config.exam.shifts).parse(req.params.shift);
    const b = KeyBody.parse(req.body);
    const out = await withTx(ctx.db, async (tx) => {
      await shiftLock(tx, shift, true);
      const prev = await latestKey(tx, shift);
      if (prev?.final) throw new HttpError(409, `the key for ${shift} is final (v${prev.version}); corrections after publication go through a result revision`);
      let entries: KeyEntry[];
      if (b.entries) entries = b.entries;
      else if (b.answers) entries = [...b.answers].map((a) => ({ accept: [a as Option], dropped: false }));
      else if (b.changes && prev) {
        entries = prev.entries.map((e) => ({ ...e, accept: [...e.accept] }));
        for (const c of b.changes) entries[c.question - 1] = { accept: c.accept ?? entries[c.question - 1].accept, dropped: c.dropped ?? false };
      } else throw new HttpError(400, 'give answers, entries, or changes to an existing key');
      const version = (prev?.version ?? 0) + 1;
      await tx.query(`INSERT INTO score.answer_keys VALUES ($1,$2,$3,$4,$5,$6,$7)`, [shift, version, b.final, JSON.stringify(entries), b.reason, req.auth!.sub, now()]);
      if (prev) await emit(tx, S, makeEvent('key.revised', 1, { shift, version, final: b.final, previous: prev.entries, entries, reason: b.reason }));
      else await emit(tx, S, makeEvent('key.published', 1, { shift, version, final: b.final, entries }));
      // Re-score every sheet of the shift against the new version, in batches.
      const { rows } = await tx.query(`SELECT serial FROM score.sheets WHERE shift=$1 ORDER BY serial`, [shift]);
      const jobs = [];
      for (let i = 0; i < rows.length; i += 1000) jobs.push({ type: 'job.rescore', payload: { shift, keyVersion: version, serials: rows.slice(i, i + 1000).map((r) => r.serial) } });
      await enqueue(tx, S, QUEUES.rescoreJobs.name, jobs);
      return { shift, version, final: b.final, rescoreJobs: jobs.length, sheets: rows.length };
    });
    res.status(201).json(out);
  });

  // Published keys are public (candidates need the provisional key to object).
  app.get('/keys/:shift', async (req, res) => {
    const { rows } = await ctx.db.query(`SELECT version, final, entries, reason, created_at FROM score.answer_keys WHERE shift=$1 ORDER BY version`, [req.params.shift]);
    res.json(rows);
  });

  app.get('/status', requireRole('controller', 'expert'), async (_req, res) => {
    const out: any = { shifts: {} };
    for (const shift of config.exam.shifts) {
      const k = await latestKey(ctx.db, shift);
      const { rows: [n] } = await ctx.db.query(
        `SELECT count(*)::int AS sheets, count(*) FILTER (WHERE s.voided)::int AS voided, count(x.serial)::int AS scored_latest FROM score.sheets s
         LEFT JOIN score.scores x ON x.serial=s.serial AND x.key_version=$2 WHERE s.shift=$1`,
        [shift, k?.version ?? 0],
      );
      const { rows: [c] } = await ctx.db.query(`SELECT * FROM score.shift_closures WHERE shift=$1`, [shift]);
      out.shifts[shift] = { key: k ? { version: k.version, final: k.final } : null, ...n, closed: !!c, expected: c?.sheet_count ?? null };
    }
    out.normalisations = (await ctx.db.query(`SELECT version, key_versions, reason, candidates, created_at FROM score.normalisations ORDER BY version`)).rows;
    res.json(out);
  });

  app.post('/normalisations/check', requireRole('controller'), async (_req, res) => void res.json(await maybeFinalise(ctx)));

  // Scenario 14: inject / clear a bug in one shift's normalisation, and request a recompute.
  app.post('/admin/normalisation-fault', requireRole('admin'), async (req, res) => {
    if (req.body.shift) await ctx.redis.set(FAULT_KEY, JSON.stringify({ shift: req.body.shift, meanOffset: req.body.meanOffset ?? 5 }));
    else await ctx.redis.del(FAULT_KEY);
    res.json({ fault: await ctx.redis.get(FAULT_KEY) });
  });
  app.post('/normalisations/recompute', requireRole('controller'), async (req, res) => {
    const reason = z.string().min(5).parse(req.body.reason);
    await ctx.redis.set(RECOMPUTE_KEY, JSON.stringify({ reason, at: now() }));
    res.json(await maybeFinalise(ctx));
  });

  finish(app, config.ports.scoring, ctx);
}

export async function startWorker() {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(QUEUES.scoringSheets, (e) => onSheetEvent(ctx, e), { prefetch: 50 });
  await ctx.broker.consume(QUEUES.rescoreJobs, (e) => onRescoreJob(ctx, e), { prefetch: 2 });
  every(2000, 'finalise', async () => {
    const r = await maybeFinalise(ctx);
    if (r.state === 'computed') log.info(r, 'finalise');
  });
  // Watchdog: alert if the shifts are closed and keys final but scoring has not converged for long.
  let waitingSince = 0;
  every(30_000, 'finalise-watchdog', async () => {
    const r = await maybeFinalise(ctx);
    if (r.state === 'waiting' && (r.detail as string[]).every((d) => d.includes('scored') || d.includes('received'))) {
      waitingSince ||= Date.now();
      if (Date.now() - waitingSince > 10 * 60_000) await raiseAlert(ctx.redis, { kind: 'rescore-stalled', detail: r.detail });
    } else waitingSince = 0;
  });
}
