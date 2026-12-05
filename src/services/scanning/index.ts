import express from 'express';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { bootstrap, createApp, finish, HttpError, type Ctx, type InvariantResult } from '../../platform/runtime.js';
import { emit, enqueue } from '../../platform/outbox.js';
import { makeEvent, type Envelope } from '../../platform/envelope.js';
import { QUEUES } from '../../platform/topology.js';
import { config } from '../../platform/config.js';
import { now } from '../../platform/clock.js';
import { requireRole } from '../../platform/auth.js';
import { getObject, putObject } from '../../platform/storage.js';
import { withTx, type Tx } from '../../platform/db.js';
import { raiseAlert } from '../../platform/alerts.js';
import { decodeBatch, decodeSheet, sha256, CorruptSheetError } from '../../domain/sheetFormat.js';

// Scanning service: resumable batch uploads from district hubs, OMR reading
// (simulated), manual review, attendance, and releasing sheets to scoring.
// Owns schema `scan`.
//
// Sheet lifecycle:
//   raw image (by content hash) -> decoded -> sheet (by serial)
//     review              : machine could not read it; waits for a person
//     awaiting_attendance : readable, but attendance for this candidate has not arrived yet
//     released            : candidate present; sent to scoring (sheet.read)
//     flagged_absent      : candidate marked absent; NOT scored, visible to the controller
//     after_close         : arrived after the shift was closed; alert, not scored

const S = 'scan';
const SERVICE = 'scanning';

// ----------------------------- sheet decisions ----------------------------
/** Decide (again) what should happen to a candidate's sheet, given attendance. Idempotent. */
async function evaluate(tx: Tx, applicantId: string, shift: string) {
  const { rows: [sh] } = await tx.query(`SELECT * FROM scan.sheets WHERE applicant_id=$1 AND shift=$2 FOR UPDATE`, [applicantId, shift]);
  if (!sh || sh.status === 'review' || sh.status === 'after_close') return;
  const { rows: [att] } = await tx.query(`SELECT present FROM scan.attendance WHERE applicant_id=$1 AND shift=$2`, [applicantId, shift]);
  const { rows: closed } = await tx.query(`SELECT 1 FROM scan.shift_closures WHERE shift=$1`, [shift]);
  let next: string;
  if (!att) next = 'awaiting_attendance';
  else next = att.present ? 'released' : 'flagged_absent';
  if (next === sh.status) return;
  if (closed.length && sh.status !== 'released') {
    await tx.query(`UPDATE scan.sheets SET status='after_close', updated_at=$2 WHERE serial=$1`, [sh.serial, now()]);
    return;
  }
  await tx.query(`UPDATE scan.sheets SET status=$2, updated_at=$3 WHERE serial=$1`, [sh.serial, next, now()]);
  if (next === 'released') {
    await emit(tx, S, makeEvent('sheet.read', 1, {
      serial: sh.serial, applicantId, shift, centreId: sh.centre_id, responses: sh.bubbles, imageKey: `sheets/${sh.image_sha}`, imageSha: sh.image_sha, source: sh.source,
    }, { key: applicantId }));
  } else if (sh.status === 'released') {
    // Attendance corrected to absent after the sheet went to scoring: withdraw it.
    await emit(tx, S, makeEvent('sheet.voided', 1, { serial: sh.serial, applicantId, shift, reason: 'candidate marked absent' }, { key: applicantId }));
  }
}

// --------------------------------- workers --------------------------------
/** Split a completed upload into individual images; each new image gets its own OMR job. */
async function onIngestJob(ctx: Ctx, e: Envelope) {
  const { uploadId } = e.payload as { uploadId: string };
  const { rows: [u] } = await ctx.db.query(`SELECT * FROM scan.uploads WHERE id=$1`, [uploadId]);
  if (!u || u.status === 'ingested' || u.status === 'failed') return;
  const n = Math.ceil(Number(u.total_bytes) / u.chunk_size);
  const parts: Buffer[] = [];
  for (let i = 0; i < n; i++) parts.push(await getObject(`uploads/${uploadId}/${i}`));
  const data = Buffer.concat(parts);
  if (sha256(data) !== u.sha256) throw new Error('assembled batch hash mismatch'); // transient (storage) or will DLQ
  let images: Buffer[];
  try {
    images = decodeBatch(data);
  } catch (err) {
    await ctx.db.query(`UPDATE scan.uploads SET status='failed' WHERE id=$1`, [uploadId]);
    await raiseAlert(ctx.redis, { kind: 'batch-unreadable', uploadId, hub: u.hub_id, batch: u.batch_id, detail: String(err) });
    return;
  }
  // Store images first (deterministic keys), then record them + jobs atomically.
  for (const img of images) await putObject(`sheets/${sha256(img)}`, img, 'application/octet-stream');
  await withTx(ctx.db, async (tx) => {
    const jobs: { type: string; payload: unknown }[] = [];
    for (let i = 0; i < images.length; i++) {
      const sha = sha256(images[i]);
      const r = await tx.query(
        `INSERT INTO scan.raw_images (image_sha, upload_id, idx, status, created_at) VALUES ($1,$2,$3,'pending',$4) ON CONFLICT DO NOTHING RETURNING 1`,
        [sha, uploadId, i, now()],
      );
      if (r.rowCount) jobs.push({ type: 'job.omr', payload: { imageSha: sha } });
    }
    await enqueue(tx, S, QUEUES.omrJobs.name, jobs);
    await tx.query(`UPDATE scan.uploads SET status='ingested', sheet_count=$2 WHERE id=$1 AND status='complete'`, [uploadId, images.length]);
  });
}

/** Read one image. A corrupt image is recorded and alerted; it never blocks other jobs. */
async function onOmrJob(ctx: Ctx, e: Envelope) {
  const { imageSha } = e.payload as { imageSha: string };
  const { rows: [img] } = await ctx.db.query(`SELECT * FROM scan.raw_images WHERE image_sha=$1`, [imageSha]);
  if (!img || img.status !== 'pending') return;
  const buf = await getObject(`sheets/${imageSha}`);
  let h;
  try {
    h = decodeSheet(buf);
  } catch (err) {
    if (!(err instanceof CorruptSheetError)) throw err; // unexpected: retry, then DLQ + alert
    const r = await ctx.db.query(`UPDATE scan.raw_images SET status='corrupt', error=$2, decoded_at=$3 WHERE image_sha=$1 AND status='pending'`, [imageSha, err.message, now()]);
    if (r.rowCount) await raiseAlert(ctx.redis, { kind: 'corrupt-sheet-image', imageSha, uploadId: img.upload_id, index: img.idx, detail: err.message, action: 'rescan the sheet, then POST /corrupt/:sha/resolve' });
    return;
  }
  await withTx(ctx.db, async (tx) => {
    await tx.query(`UPDATE scan.raw_images SET status='decoded', decoded_at=$2 WHERE image_sha=$1`, [imageSha, now()]);
    const { rows: [closed] } = await tx.query(`SELECT 1 FROM scan.shift_closures WHERE shift=$1`, [h.shift]);
    const status = closed ? 'after_close' : h.readable ? 'awaiting_attendance' : 'review';
    const ins = await tx.query(
      `INSERT INTO scan.sheets (serial, image_sha, applicant_id, shift, centre_id, bubbles, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT DO NOTHING RETURNING 1`,
      [h.serial, imageSha, h.applicantId, h.shift, h.centreId, h.bubbles, status, now()],
    );
    if (!ins.rowCount) {
      // Same serial (or same candidate+shift) with different image bytes: a person must decide.
      const { rows: [ex] } = await tx.query(`SELECT image_sha, serial, bubbles, applicant_id, shift FROM scan.sheets WHERE serial=$1 OR (applicant_id=$2 AND shift=$3)`, [h.serial, h.applicantId, h.shift]);
      // A re-scan of the same paper: different image bytes, same serial and same marks -> plain duplicate.
      const sameReading = ex && ex.serial === h.serial && ex.applicant_id === h.applicantId && ex.shift === h.shift && (ex.bubbles === h.bubbles || !h.readable);
      if (ex && ex.image_sha !== imageSha && sameReading) {
        await tx.query(`UPDATE scan.raw_images SET status='duplicate', duplicate_of=$2 WHERE image_sha=$1`, [imageSha, ex.serial]);
        return;
      }
      if (ex && ex.image_sha !== imageSha && !sameReading) {
        await tx.query(`INSERT INTO scan.sheet_conflicts (serial, image_sha, reason, detected_at) VALUES ($1,$2,$3,$4)`, [h.serial, imageSha, 'different image for an existing sheet', now()]);
        await raiseAlert(ctx.redis, { kind: 'sheet-conflict', serial: h.serial, applicantId: h.applicantId, shift: h.shift });
      }
      return;
    }
    if (closed) await raiseAlert(ctx.redis, { kind: 'sheet-after-close', serial: h.serial, shift: h.shift });
    if (status === 'awaiting_attendance') await evaluate(tx, h.applicantId, h.shift);
  });
}

// ------------------------------- invariants -------------------------------
async function invariants(ctx: Ctx): Promise<InvariantResult[]> {
  const one = async (sql: string) => (await ctx.db.query(sql)).rows[0];
  const r = await one(`SELECT
    (SELECT count(*)::int FROM scan.uploads WHERE status='complete') AS uploads_not_ingested,
    (SELECT count(*)::int FROM scan.raw_images WHERE status='pending') AS images_pending,
    (SELECT count(*)::int FROM scan.raw_images ri WHERE status='decoded' AND NOT EXISTS (SELECT 1 FROM scan.sheets s WHERE s.image_sha=ri.image_sha)
        AND NOT EXISTS (SELECT 1 FROM scan.sheet_conflicts c WHERE c.image_sha=ri.image_sha)) AS decoded_but_lost,
    (SELECT count(*)::int FROM scan.raw_images WHERE status='corrupt') AS corrupt_unresolved,
    (SELECT count(*)::int FROM scan.sheets s JOIN scan.attendance a USING (applicant_id, shift) WHERE NOT a.present AND s.status='released') AS absent_but_released`);
  return [
    { id: 'INV4.no-image-lost', ok: r.decoded_but_lost === 0, detail: r },
    { id: 'INV15.absent-not-scored', ok: r.absent_but_released === 0, detail: r.absent_but_released },
    { id: 'info.scanning-backlog', ok: true, detail: { uploadsNotIngested: r.uploads_not_ingested, imagesPending: r.images_pending, corrupt: r.corrupt_unresolved } },
  ];
}

// --------------------------------- API ------------------------------------
export async function startApi() {
  const ctx = await bootstrap(SERVICE, S);
  const app = createApp(ctx, { invariants: () => invariants(ctx) });
  const hub = requireRole('hub', 'controller');

  // 1. Start (or resume) an upload. Idempotent on (hub, batch).
  app.post('/uploads', hub, async (req, res) => {
    const b = z.object({ hubId: z.string(), batchId: z.string(), totalBytes: z.number().int().positive(), chunkSize: z.number().int().min(1024).max(8 << 20), sha256: z.string().length(64) }).parse(req.body);
    const id = randomUUID();
    await ctx.db.query(
      `INSERT INTO scan.uploads (id, hub_id, batch_id, total_bytes, chunk_size, sha256, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,'receiving',$7) ON CONFLICT (hub_id, batch_id) DO NOTHING`,
      [id, b.hubId, b.batchId, b.totalBytes, b.chunkSize, b.sha256, now()],
    );
    const { rows: [u] } = await ctx.db.query(`SELECT * FROM scan.uploads WHERE hub_id=$1 AND batch_id=$2`, [b.hubId, b.batchId]);
    if (u.sha256 !== b.sha256) throw new HttpError(409, 'this batch id was already used for different content; use a new batch id');
    const { rows: chunks } = await ctx.db.query(`SELECT idx FROM scan.upload_chunks WHERE upload_id=$1 ORDER BY idx`, [u.id]);
    res.status(u.id === id ? 201 : 200).json({ uploadId: u.id, status: u.status, duplicate: u.id !== id, receivedChunks: chunks.map((c) => c.idx), totalChunks: Math.ceil(Number(u.total_bytes) / u.chunk_size) });
  });

  // 2. Send a chunk. Idempotent: re-sending a chunk is harmless.
  app.put('/uploads/:id/chunks/:idx', hub, express.raw({ type: '*/*', limit: '16mb' }), async (req, res) => {
    const idx = Number(req.params.idx);
    const body = req.body as Buffer;
    const { rows: [u] } = await ctx.db.query(`SELECT * FROM scan.uploads WHERE id=$1`, [req.params.id]);
    if (!u) throw new HttpError(404, 'no such upload');
    const n = Math.ceil(Number(u.total_bytes) / u.chunk_size);
    if (!(idx >= 0 && idx < n)) throw new HttpError(400, 'chunk index out of range');
    const sha = sha256(body);
    if (req.header('x-chunk-sha256') && req.header('x-chunk-sha256') !== sha) throw new HttpError(400, 'chunk damaged in transit (hash mismatch); resend');
    if (u.status !== 'receiving') return void res.json({ ok: true, alreadyComplete: true });
    await putObject(`uploads/${u.id}/${idx}`, body);
    await ctx.db.query(`INSERT INTO scan.upload_chunks (upload_id, idx, sha256, size) VALUES ($1,$2,$3,$4) ON CONFLICT (upload_id, idx) DO UPDATE SET sha256=EXCLUDED.sha256, size=EXCLUDED.size`, [u.id, idx, sha, body.length]);
    res.json({ ok: true });
  });

  app.get('/uploads/:id', hub, async (req, res) => {
    const { rows: [u] } = await ctx.db.query(`SELECT * FROM scan.uploads WHERE id=$1`, [req.params.id]);
    if (!u) throw new HttpError(404, 'no such upload');
    const { rows: chunks } = await ctx.db.query(`SELECT idx FROM scan.upload_chunks WHERE upload_id=$1 ORDER BY idx`, [u.id]);
    res.json({ uploadId: u.id, status: u.status, receivedChunks: chunks.map((c) => c.idx), totalChunks: Math.ceil(Number(u.total_bytes) / u.chunk_size), sheetCount: u.sheet_count });
  });

  // 3. Complete: every chunk present -> queue for ingestion (exactly once, via status transition).
  app.post('/uploads/:id/complete', hub, async (req, res) => {
    const out = await withTx(ctx.db, async (tx) => {
      const { rows: [u] } = await tx.query(`SELECT * FROM scan.uploads WHERE id=$1 FOR UPDATE`, [req.params.id]);
      if (!u) throw new HttpError(404, 'no such upload');
      if (u.status !== 'receiving') return { uploadId: u.id, status: u.status };
      const n = Math.ceil(Number(u.total_bytes) / u.chunk_size);
      const { rows: chunks } = await tx.query(`SELECT idx, size FROM scan.upload_chunks WHERE upload_id=$1`, [u.id]);
      const have = new Set(chunks.map((c) => c.idx));
      const missing = Array.from({ length: n }, (_, i) => i).filter((i) => !have.has(i));
      if (missing.length) throw new HttpError(409, `missing chunks: ${missing.slice(0, 20).join(',')}`);
      if (chunks.reduce((s, c) => s + c.size, 0) !== Number(u.total_bytes)) throw new HttpError(409, 'size mismatch');
      await tx.query(`UPDATE scan.uploads SET status='complete', completed_at=$2 WHERE id=$1`, [u.id, now()]);
      await enqueue(tx, S, QUEUES.ingestJobs.name, [{ type: 'job.ingest', payload: { uploadId: u.id } }]);
      return { uploadId: u.id, status: 'complete' };
    });
    res.json(out);
  });

  // Attendance from centres: may arrive late and out of order. Higher seq wins per candidate.
  app.post('/attendance', requireRole('centre', 'hub', 'controller'), async (req, res) => {
    const b = z.object({ centreId: z.string(), shift: z.enum(config.exam.shifts), seq: z.number().int().nonnegative(), records: z.array(z.object({ applicantId: z.string(), present: z.boolean() })).max(5000) }).parse(req.body);
    let applied = 0;
    await withTx(ctx.db, async (tx) => {
      for (const r of b.records) {
        const x = await tx.query(
          `INSERT INTO scan.attendance (applicant_id, shift, centre_id, present, seq, received_at) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (applicant_id, shift) DO UPDATE SET present=EXCLUDED.present, seq=EXCLUDED.seq, received_at=EXCLUDED.received_at, centre_id=EXCLUDED.centre_id
           WHERE scan.attendance.seq < EXCLUDED.seq RETURNING 1`,
          [r.applicantId, b.shift, b.centreId, r.present, b.seq, now()],
        );
        if (x.rowCount) {
          applied++;
          await evaluate(tx, r.applicantId, b.shift);
        }
      }
    });
    res.json({ received: b.records.length, applied, ignoredAsOlder: b.records.length - applied });
  });

  app.get('/review-queue', requireRole('reviewer', 'controller'), async (req, res) => {
    const { rows } = await ctx.db.query(`SELECT serial, applicant_id, shift, bubbles, image_sha FROM scan.sheets WHERE status='review' ORDER BY created_at LIMIT $1`, [Math.min(500, Number(req.query.limit ?? 50))]);
    const { rows: [{ n }] } = await ctx.db.query(`SELECT count(*)::int AS n FROM scan.sheets WHERE status='review'`);
    res.json({ total: n, items: rows });
  });

  app.post('/review/:serial', requireRole('reviewer'), async (req, res) => {
    const responses = z.string().regex(/^[ABCD-]{150}$/).parse(req.body.responses);
    await withTx(ctx.db, async (tx) => {
      const { rows: [s] } = await tx.query(`SELECT * FROM scan.sheets WHERE serial=$1 FOR UPDATE`, [req.params.serial]);
      if (!s) throw new HttpError(404, 'no such sheet');
      if (s.status !== 'review') throw new HttpError(409, `sheet is ${s.status}`);
      await tx.query(`UPDATE scan.sheets SET bubbles=$2, source='manual', reviewed_by=$3, status='awaiting_attendance', updated_at=$4 WHERE serial=$1`, [s.serial, responses, req.auth!.sub, now()]);
      await evaluate(tx, s.applicant_id, s.shift);
    });
    res.json({ ok: true });
  });

  app.get('/corrupt', requireRole('controller'), async (_req, res) => void res.json((await ctx.db.query(`SELECT * FROM scan.raw_images WHERE status='corrupt'`)).rows));
  app.post('/corrupt/:sha/resolve', requireRole('controller'), async (req, res) => {
    await ctx.db.query(`UPDATE scan.raw_images SET status='resolved', error=coalesce(error,'') || ' | resolved: ' || $2 WHERE image_sha=$1 AND status='corrupt'`, [req.params.sha, String(req.body.reason ?? 'rescanned')]);
    res.json({ ok: true });
  });

  /** Close a shift: from now on its sheet set is fixed and scoring may normalise it. */
  app.post('/shifts/:shift/close', requireRole('controller'), async (req, res) => {
    const shift = z.enum(config.exam.shifts).parse(req.params.shift);
    const out = await withTx(ctx.db, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('scan:close'))`);
      const { rows: [done] } = await tx.query(`SELECT * FROM scan.shift_closures WHERE shift=$1`, [shift]);
      if (done) return { shift, alreadyClosed: true, sheetCount: done.sheet_count };
      const { rows: [b] } = await tx.query(
        `SELECT (SELECT count(*)::int FROM scan.uploads WHERE status IN ('receiving','complete')) AS uploads_open,
                (SELECT count(*)::int FROM scan.raw_images WHERE status IN ('pending','corrupt')) AS images_open,
                (SELECT count(*)::int FROM scan.sheets WHERE shift=$1 AND status IN ('review','awaiting_attendance')) AS sheets_open`,
        [shift],
      );
      if (!req.body.force && (b.uploads_open || b.images_open || b.sheets_open)) throw new HttpError(409, `cannot close ${shift} yet: ${JSON.stringify(b)}`);
      const { rows } = await tx.query(`SELECT serial FROM scan.sheets WHERE shift=$1 AND status='released' ORDER BY serial`, [shift]);
      const hash = createHash('sha256').update(rows.map((r) => r.serial).join('\n')).digest('hex');
      await tx.query(`INSERT INTO scan.shift_closures VALUES ($1,$2,$3,$4)`, [shift, now(), rows.length, hash]);
      await emit(tx, S, makeEvent('scanning.shift_closed', 1, { shift, sheetCount: rows.length, serialsHash: hash }));
      return { shift, sheetCount: rows.length, serialsHash: hash, blocking: b };
    });
    res.json(out);
  });

  app.get('/stats', requireRole('controller', 'hub'), async (_req, res) => {
    const { rows: sheets } = await ctx.db.query(`SELECT shift, status, count(*)::int AS n FROM scan.sheets GROUP BY 1,2 ORDER BY 1,2`);
    const { rows: images } = await ctx.db.query(`SELECT status, count(*)::int AS n FROM scan.raw_images GROUP BY 1`);
    const { rows: uploads } = await ctx.db.query(`SELECT status, count(*)::int AS n FROM scan.uploads GROUP BY 1`);
    const { rows: closures } = await ctx.db.query(`SELECT * FROM scan.shift_closures`);
    res.json({ sheets, images, uploads, closures });
  });

  finish(app, config.ports.scanning, ctx);
}

export async function startIngestWorker() {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(QUEUES.ingestJobs, (e) => onIngestJob(ctx, e), { prefetch: 2 });
}

export async function startOmrWorker() {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(QUEUES.omrJobs, (e) => onOmrJob(ctx, e), { prefetch: 20 });
}

