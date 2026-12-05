import { createHash, createHmac } from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { bootstrap, createApp, finish, HttpError, type Ctx, type InvariantResult } from '../../platform/runtime.js';
import { emit, enqueue, handleOnce } from '../../platform/outbox.js';
import { makeEvent, eligibleAsV2, PermanentError, type Envelope } from '../../platform/envelope.js';
import { QUEUES } from '../../platform/topology.js';
import { config } from '../../platform/config.js';
import { now } from '../../platform/clock.js';
import { requireRole, requireSelfOr } from '../../platform/auth.js';
import { getObject, putObject } from '../../platform/storage.js';
import { withTx, type Tx } from '../../platform/db.js';
import { log } from '../../platform/trace.js';
import { allocate, relocate, assignmentsHash, checkAllocation, CapacityError, type Assignment, type Candidate, type Centre, type ShiftId } from '../../domain/allocation.js';
import { demoCentres } from '../../domain/demo.js';

// Allocation service: centres, seats, allocation runs, admit cards and the
// admit-card / QR read model. Owns schema `alloc`.

const S = 'alloc';
const SERVICE = 'allocation';
const PRIORITY_BULK = 1;
const PRIORITY_URGENT = 9;

// ------------------------------- loading ----------------------------------
async function loadCentres(db: Ctx['db'] | Tx): Promise<Centre[]> {
  const { rows } = await db.query(`SELECT * FROM alloc.centres ORDER BY id`);
  return rows.map((r) => ({ id: r.id, district: r.district, seatsPerShift: r.seats_per_shift, groundFloorSeats: r.ground_floor_seats, scribeSlots: r.scribe_slots, active: r.active }));
}
async function loadCandidates(db: Ctx['db'] | Tx): Promise<Candidate[]> {
  const { rows } = await db.query(`SELECT applicant_id, applied_at, prefs, ground_floor, scribe FROM alloc.candidates ORDER BY applicant_id`);
  return rows.map((r) => ({ id: r.applicant_id, appliedAt: new Date(r.applied_at).toISOString(), prefs: r.prefs, groundFloor: r.ground_floor, scribe: r.scribe }));
}
async function loadAssignments(db: Ctx['db'] | Tx): Promise<Assignment[]> {
  const { rows } = await db.query(`SELECT applicant_id, centre_id, shift, seat_no, outside_preference FROM alloc.assignments`);
  return rows.map((r) => ({ applicantId: r.applicant_id, centreId: r.centre_id, shift: r.shift, seatNo: r.seat_no, outsidePreference: r.outside_preference }));
}
const inputHash = (cands: Candidate[], centres: Centre[]) =>
  createHash('sha256').update(JSON.stringify([cands.map((c) => [c.id, c.appliedAt, c.prefs, c.groundFloor, c.scribe]), centres])).digest('hex');

async function insertAssignments(tx: Tx, runId: number, as: Assignment[]) {
  const CH = 20_000;
  for (let i = 0; i < as.length; i += CH) {
    const p = as.slice(i, i + CH);
    const cols = [p.map((a) => a.applicantId), p.map((a) => a.centreId), p.map((a) => a.shift), p.map((a) => a.seatNo), p.map((a) => a.outsidePreference)];
    await tx.query(
      `INSERT INTO alloc.assignments (applicant_id, centre_id, shift, seat_no, run_id, outside_preference)
       SELECT a, c, s, n, $6, o FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::bool[]) AS t(a, c, s, n, o)`,
      [...cols, runId],
    );
    await tx.query(
      `INSERT INTO alloc.assignment_history (run_id, applicant_id, centre_id, shift, seat_no)
       SELECT $5, a, c, s, n FROM unnest($1::text[], $2::text[], $3::text[], $4::int[]) AS t(a, c, s, n)`,
      [cols[0], cols[1], cols[2], cols[3], runId],
    );
  }
}

// ------------------------------ read model --------------------------------
// Redis holds what candidates and QR scanners read. It is a cache of the
// alloc tables and can be rebuilt from them at any time (POST /admin/read-model/rebuild).
const qrSig = (cardId: string) => createHmac('sha256', config.authSecret).update(`qr:${cardId}`).digest('hex').slice(0, 16);
const mask = (name: string) => name.split(' ').map((w) => w[0] + '*'.repeat(Math.max(1, w.length - 1))).join(' ');

async function refreshCardReadModel(ctx: Ctx, applicantId: string) {
  const { rows } = await ctx.db.query(
    `SELECT c.*, k.name, ct.name AS centre_name, ct.district FROM alloc.admit_cards c
     JOIN alloc.candidates k ON k.applicant_id = c.applicant_id JOIN alloc.centres ct ON ct.id = c.centre_id
     WHERE c.applicant_id=$1 ORDER BY version`,
    [applicantId],
  );
  const m = ctx.redis.multi();
  for (const c of rows) {
    m.set(
      `card:${c.card_id}`,
      JSON.stringify({ cardId: c.card_id, valid: c.status === 'generated', status: c.status, version: c.version, name: mask(c.name), centre: c.centre_name, district: c.district, shift: c.shift, reason: c.invalid_reason }),
    );
  }
  const cur = rows.find((c) => c.status !== 'invalid');
  if (cur)
    m.set(
      `ac:${applicantId}`,
      JSON.stringify({ cardId: cur.card_id, status: cur.status, version: cur.version, centreId: cur.centre_id, centre: cur.centre_name, shift: cur.shift, seatNo: cur.seat_no, releaseSeq: cur.release_seq, generatedAt: cur.generated_at }),
    );
  else m.del(`ac:${applicantId}`);
  await m.exec();
}

// ------------------------------ admit cards -------------------------------
/** Supersede the candidate's live card (if any) with a new pending version. Returns new card id. */
async function supersedeCard(tx: Tx, applicantId: string, reason: string, priority: number) {
  const { rows: [cur] } = await tx.query(`SELECT * FROM alloc.admit_cards WHERE applicant_id=$1 ORDER BY version DESC LIMIT 1 FOR UPDATE`, [applicantId]);
  if (!cur) return null; // cards not released yet: nothing to reissue
  const { rows: [a] } = await tx.query(`SELECT * FROM alloc.assignments WHERE applicant_id=$1`, [applicantId]);
  const { rows: [cand] } = await tx.query(`SELECT photo_version FROM alloc.candidates WHERE applicant_id=$1`, [applicantId]);
  await tx.query(`UPDATE alloc.admit_cards SET status='invalid', invalidated_at=$2, invalid_reason=$3 WHERE applicant_id=$1 AND status<>'invalid'`, [applicantId, now(), reason]);
  const version = cur.version + 1;
  const cardId = `AC-${applicantId}-v${version}`;
  const { rows: [{ seq }] } = await tx.query(`SELECT nextval('alloc.release_seq') AS seq`);
  await tx.query(
    `INSERT INTO alloc.admit_cards (card_id, applicant_id, version, centre_id, shift, seat_no, photo_version, release_seq, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)`,
    [cardId, applicantId, version, a.centre_id, a.shift, a.seat_no, cand.photo_version, seq, now()],
  );
  await enqueue(tx, S, QUEUES.admitCardJobs.name, [{ type: 'job.admitcard', payload: { cardId }, key: applicantId }], priority);
  await emit(tx, S, makeEvent('admitcard.invalidated', 1, { applicantId, cardId: cur.card_id, reason, replacedBy: cardId }, { key: applicantId }));
  return cardId;
}

async function renderPdf(card: any, cand: any, centre: any): Promise<Buffer> {
  const verifyUrl = `${config.publicBaseUrl}/verify/card/${card.card_id}?s=${qrSig(card.card_id)}`;
  const qr = await QRCode.toBuffer(verifyUrl, { width: 160, margin: 1 });
  let photo: Buffer | undefined;
  if (cand.photo_key) photo = await getObject(cand.photo_key).catch(() => undefined);
  const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Admit card ${card.card_id}`, CreationDate: new Date(0) } });
  const chunks: Buffer[] = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise<void>((r) => doc.on('end', () => r()));
  doc.fontSize(18).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(14).text('ADMIT CARD — Written Examination 2026', { align: 'center' }).moveDown();
  doc.fontSize(11);
  const lines = [
    ['Roll number', card.applicant_id],
    ['Name', cand.name],
    ['Date of birth', cand.dob],
    ['Centre', `${centre.name} (${centre.id}), ${centre.district}`],
    ['Shift', card.shift],
    ['Seat', `${card.seat_no}${card.seat_no <= centre.ground_floor_seats ? ' (ground floor)' : ''}`],
    ['Card', `${card.card_id} (version ${card.version})`],
  ];
  for (const [k, v] of lines) doc.text(`${k}: ${v}`);
  if (photo) {
    try {
      doc.image(photo, 420, 120, { width: 110 });
    } catch {
      doc.rect(420, 120, 110, 130).stroke().text('photo', 455, 180);
    }
  } else doc.rect(420, 120, 110, 130).stroke().text(`photo v${card.photo_version}`, 440, 180);
  doc.image(qr, 50, 300, { width: 140 });
  doc.fontSize(9).text('Scan to verify. A replaced card shows as INVALID.', 50, 450);
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

async function onAdmitCardJob(ctx: Ctx, e: Envelope) {
  const { cardId } = e.payload as { cardId: string };
  const { rows: [card] } = await ctx.db.query(`SELECT * FROM alloc.admit_cards WHERE card_id=$1`, [cardId]);
  if (!card) throw new PermanentError(`unknown card ${cardId}`);
  if (card.status !== 'pending') return void (await refreshCardReadModel(ctx, card.applicant_id)); // already done or superseded
  const { rows: [cand] } = await ctx.db.query(`SELECT * FROM alloc.candidates WHERE applicant_id=$1`, [card.applicant_id]);
  const { rows: [centre] } = await ctx.db.query(`SELECT * FROM alloc.centres WHERE id=$1`, [card.centre_id]);
  const pdf = await renderPdf(card, cand, centre);
  const key = `admit-cards/${card.applicant_id}/${card.card_id}.pdf`; // deterministic: re-upload overwrites
  await putObject(key, pdf, 'application/pdf');
  await withTx(ctx.db, async (tx) => {
    const r = await tx.query(`UPDATE alloc.admit_cards SET status='generated', object_key=$2, generated_at=$3 WHERE card_id=$1 AND status='pending'`, [cardId, key, now()]);
    if (!r.rowCount) return; // superseded meanwhile, or a concurrent duplicate finished first
    await emit(tx, S, makeEvent('admitcard.issued', 1, { applicantId: card.applicant_id, cardId, version: card.version, centreId: card.centre_id, shift: card.shift }, { key: card.applicant_id }));
    if (card.version > 1)
      await emit(
        tx,
        S,
        makeEvent('notification.requested', 1, {
          key: `admitcard:${card.applicant_id}:v${card.version}`,
          applicantId: card.applicant_id,
          template: 'admitcard.reissued',
          data: { centre: centre.name, shift: card.shift, version: card.version },
        }, { key: card.applicant_id }),
      );
  });
  await ctx.redis.hincrby('ac:stats', 'generated', 1);
  await refreshCardReadModel(ctx, card.applicant_id);
}

// ------------------------------- consumers --------------------------------
async function onApplicantEvent(ctx: Ctx, e: Envelope) {
  if (e.type === 'applicant.eligible') {
    const a = eligibleAsV2(e); // accepts v1 and v2
    await handleOnce(ctx.db, S, 'applicants', e, async (tx) => {
      await tx.query(
        `INSERT INTO alloc.candidates (applicant_id, name, dob, phone, prefs, applied_at, ground_floor, scribe, photo_key, photo_version, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (applicant_id) DO UPDATE SET photo_version = GREATEST(alloc.candidates.photo_version, EXCLUDED.photo_version)`,
        [a.applicantId, a.person.fullName, a.person.dob, a.person.phone, [...a.preferences].sort((x, y) => x.rank - y.rank).map((p) => p.district), a.appliedAt,
          a.needs.includes('GROUND_FLOOR'), a.needs.includes('SCRIBE'), a.photo.key, a.photo.version, now()],
      );
    });
  } else if (e.type === 'applicant.photo_updated') {
    const p = e.payload as { applicantId: string; photoKey: string; photoVersion: number };
    await handleOnce(ctx.db, S, 'photos', e, async (tx) => {
      const r = await tx.query(
        `UPDATE alloc.candidates SET photo_key=$2, photo_version=$3, updated_at=$4 WHERE applicant_id=$1 AND photo_version < $3 RETURNING 1`,
        [p.applicantId, p.photoKey, p.photoVersion, now()],
      );
      if (!r.rowCount) {
        const { rows } = await tx.query(`SELECT 1 FROM alloc.candidates WHERE applicant_id=$1`, [p.applicantId]);
        if (!rows.length) throw new Error('candidate not known yet (eligible event late); retry');
        return; // older or duplicate photo event
      }
      // Scenario 5: only this candidate's card is regenerated, at urgent priority.
      await supersedeCard(tx, p.applicantId, 'photo updated', PRIORITY_URGENT);
    });
    await refreshCardReadModel(ctx, p.applicantId);
  }
}

// ------------------------------- invariants -------------------------------
async function invariants(ctx: Ctx): Promise<InvariantResult[]> {
  const [centres, cands, as] = await Promise.all([loadCentres(ctx.db), loadCandidates(ctx.db), loadAssignments(ctx.db)]);
  const out: InvariantResult[] = [];
  const { rows: runs } = await ctx.db.query(`SELECT * FROM alloc.runs ORDER BY id`);
  const candMap = new Map(cands.map((c) => [c.id, c]));
  const errors = runs.length ? checkAllocation(as, centres, candMap) : [];
  out.push({ id: 'INV2+3.allocation-valid', ok: errors.length === 0, detail: { errors: errors.slice(0, 20), assigned: as.length, candidates: cands.length } });
  const lastFull = runs.filter((r) => r.kind === 'full').at(-1);
  if (lastFull && !runs.some((r) => r.kind === 'relocation')) {
    // Re-running on the same data must give the same result.
    let again = '';
    try {
      again = assignmentsHash(allocate(cands, centres));
    } catch (e) {
      again = String(e);
    }
    out.push({ id: 'INV3.rerun-identical', ok: again === lastFull.output_hash && assignmentsHash(as) === lastFull.output_hash, detail: { stored: lastFull.output_hash, recomputed: again } });
  }
  const { rows: liveDup } = await ctx.db.query(`SELECT applicant_id FROM alloc.admit_cards WHERE status<>'invalid' GROUP BY 1 HAVING count(*)>1`);
  const { rows: staleValid } = await ctx.db.query(`
    SELECT c.card_id FROM alloc.admit_cards c JOIN alloc.assignments a USING (applicant_id)
    WHERE c.status='generated' AND (c.centre_id<>a.centre_id OR c.shift<>a.shift OR c.seat_no<>a.seat_no)`);
  const { rows: invalid } = await ctx.db.query(`SELECT card_id FROM alloc.admit_cards WHERE status='invalid' ORDER BY invalidated_at DESC LIMIT 200`);
  const rmWrong: string[] = [];
  for (const c of invalid) {
    const v = await ctx.redis.get(`card:${c.card_id}`);
    if (v && JSON.parse(v).valid) rmWrong.push(c.card_id);
  }
  out.push({ id: 'INV8.one-live-card', ok: liveDup.length === 0, detail: liveDup.slice(0, 10) });
  out.push({ id: 'INV8.card-matches-seat', ok: staleValid.length === 0, detail: staleValid.slice(0, 10) });
  out.push({ id: 'INV8.invalid-card-invalid-in-qr', ok: rmWrong.length === 0, detail: rmWrong.slice(0, 10) });
  return out;
}

// --------------------------------- API ------------------------------------
export async function startApi() {
  const ctx = await bootstrap(SERVICE, S);
  const app = createApp(ctx, {
    invariants: () => invariants(ctx),
    reset: async () => {
      const keys = [...(await ctx.redis.keys('ac:*')), ...(await ctx.redis.keys('card:*'))];
      for (let i = 0; i < keys.length; i += 1000) await ctx.redis.del(...keys.slice(i, i + 1000));
    },
  });

  app.post('/admin/seed-centres', requireRole('admin'), async (req, res) => {
    const centres = demoCentres(Number(req.body.applicants ?? 1000), Number(req.body.seed ?? 1), req.body.count);
    await withTx(ctx.db, async (tx) => {
      for (const c of centres) {
        const r = await tx.query(
          `INSERT INTO alloc.centres (id, district, name, seats_per_shift, ground_floor_seats, scribe_slots) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING 1`,
          [c.id, c.district, `Centre ${c.id}`, c.seatsPerShift, c.groundFloorSeats, c.scribeSlots],
        );
        if (r.rowCount)
          await tx.query(
            `INSERT INTO alloc.seats (centre_id, shift, seat_no, ground_floor)
             SELECT $1, s, n, n <= $3 FROM unnest(ARRAY['S1','S2','S3']) s, generate_series(1, $2) n`,
            [c.id, c.seatsPerShift, c.groundFloorSeats],
          );
      }
    });
    res.json({ centres: centres.length, seatsPerShiftTotal: centres.reduce((s, c) => s + c.seatsPerShift, 0) });
  });

  app.get('/centres', requireRole('controller'), async (_req, res) => {
    const { rows } = await ctx.db.query(`
      SELECT c.*, (SELECT count(*)::int FROM alloc.assignments a WHERE a.centre_id=c.id) AS assigned FROM alloc.centres c ORDER BY id`);
    res.json(rows);
  });

  /** Full allocation. mode=verify recomputes and compares without writing. */
  app.post('/allocation/runs', requireRole('controller'), async (req, res) => {
    const mode = req.body.mode === 'verify' ? 'verify' : 'commit';
    const result = await withTx(ctx.db, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('alloc:run'))`);
      const [cands, centres] = await Promise.all([loadCandidates(tx), loadCentres(tx)]);
      const t0 = Date.now();
      let as: Assignment[];
      try {
        as = allocate(cands, centres);
      } catch (e) {
        if (e instanceof CapacityError) throw new HttpError(422, `${e.message}: ${e.unplaced.slice(0, 5).join(', ')}…`);
        throw e;
      }
      const ms = Date.now() - t0;
      const outHash = assignmentsHash(as);
      const inHash = inputHash(cands, centres);
      const current = assignmentsHash(await loadAssignments(tx));
      if (mode === 'verify') return { mode, identical: outHash === current, outputHash: outHash, currentHash: current, candidates: cands.length, computeMs: ms };
      const { rows: released } = await tx.query(`SELECT 1 FROM alloc.release_state`);
      if (released.length && outHash !== current) throw new HttpError(409, 'admit cards are released; allocation is frozen (use centre cancellation to move people)');
      if (outHash === current) return { mode, unchanged: true, outputHash: outHash, candidates: cands.length, computeMs: ms };
      const { rows: [run] } = await tx.query(
        `INSERT INTO alloc.runs (kind, input_hash, output_hash, candidates, created_at) VALUES ('full',$1,$2,$3,$4) RETURNING id`,
        [inHash, outHash, cands.length, now()],
      );
      await tx.query(`DELETE FROM alloc.assignments`);
      await insertAssignments(tx, run.id, as);
      await emit(tx, S, makeEvent('allocation.completed', 1, { runId: run.id, kind: 'full', outputHash: outHash, candidates: cands.length }));
      return { mode, runId: run.id, outputHash: outHash, candidates: cands.length, outsidePreference: as.filter((a) => a.outsidePreference).length, computeMs: ms };
    });
    res.json(result);
  });

  /** Release admit cards: one pending card + one bulk job per seated candidate. */
  app.post('/admit-cards/release', requireRole('controller'), async (_req, res) => {
    await withTx(ctx.db, (tx) => tx.query(`INSERT INTO alloc.release_state VALUES (1, $1) ON CONFLICT DO NOTHING`, [now()]));
    let total = 0;
    for (;;) {
      const n = await withTx(ctx.db, async (tx) => {
        const { rows } = await tx.query(
          `SELECT a.*, c.photo_version FROM alloc.assignments a JOIN alloc.candidates c USING (applicant_id)
           WHERE NOT EXISTS (SELECT 1 FROM alloc.admit_cards k WHERE k.applicant_id=a.applicant_id)
           ORDER BY a.applicant_id LIMIT 5000`,
        );
        if (!rows.length) return null;
        const { rows: seqs } = await tx.query(`SELECT nextval('alloc.release_seq') AS s FROM generate_series(1,$1)`, [rows.length]);
        await tx.query(
          `INSERT INTO alloc.admit_cards (card_id, applicant_id, version, centre_id, shift, seat_no, photo_version, release_seq, status, created_at)
           SELECT 'AC-' || a || '-v1', a, 1, c, s, n, p, q, 'pending', $7 FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::int[], $6::bigint[]) AS t(a, c, s, n, p, q)`,
          [rows.map((r) => r.applicant_id), rows.map((r) => r.centre_id), rows.map((r) => r.shift), rows.map((r) => r.seat_no), rows.map((r) => r.photo_version), seqs.map((s) => s.s), now()],
        );
        await enqueue(tx, S, QUEUES.admitCardJobs.name, rows.map((r) => ({ type: 'job.admitcard', payload: { cardId: `AC-${r.applicant_id}-v1` }, key: r.applicant_id })), PRIORITY_BULK);
        return rows.map((r, i) => ({ ...r, releaseSeq: Number(seqs[i].s) }));
      });
      if (!n) break;
      // Read model: candidates can see "queued, position N" immediately.
      const m = ctx.redis.pipeline();
      for (const r of n)
        m.set(`ac:${r.applicant_id}`, JSON.stringify({ cardId: `AC-${r.applicant_id}-v1`, status: 'pending', version: 1, centreId: r.centre_id, shift: r.shift, seatNo: r.seat_no, releaseSeq: r.releaseSeq }), 'NX');
      await m.exec();
      total += n.length;
      await ctx.redis.hincrby('ac:stats', 'total', n.length);
    }
    const { rows: [{ n: all }] } = await ctx.db.query(`SELECT count(*)::int AS n FROM alloc.admit_cards WHERE status<>'invalid'`);
    await ctx.redis.hset('ac:stats', 'total', all);
    res.json({ released: total, totalLiveCards: all });
  });

  /** Scenario 3: a centre cancels. Only its candidates move. */
  app.post('/centres/:id/cancel', requireRole('controller'), async (req, res) => {
    const centreId = String(req.params.id);
    const moved = await withTx(ctx.db, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('alloc:run'))`);
      const { rows: [c] } = await tx.query(`SELECT * FROM alloc.centres WHERE id=$1 FOR UPDATE`, [centreId]);
      if (!c) throw new HttpError(404, 'no such centre');
      if (!c.active) return { alreadyCancelled: true, moved: 0 };
      const [centres, cands, as] = await Promise.all([loadCentres(tx), loadCandidates(tx), loadAssignments(tx)]);
      let moves: Assignment[];
      try {
        moves = relocate(as, centres, centreId, new Map(cands.map((x) => [x.id, x])));
      } catch (e) {
        if (e instanceof CapacityError) throw new HttpError(422, `cannot relocate: ${e.message}`);
        throw e;
      }
      await tx.query(`UPDATE alloc.centres SET active=false, cancelled_at=$2, cancel_reason=$3 WHERE id=$1`, [centreId, now(), req.body.reason ?? 'cancelled']);
      const after = as.filter((a) => a.centreId !== centreId).concat(moves);
      const { rows: [run] } = await tx.query(
        `INSERT INTO alloc.runs (kind, input_hash, output_hash, candidates, moved, centre_id, reason, created_at) VALUES ('relocation',$1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [inputHash(cands, centres), assignmentsHash(after), cands.length, moves.length, centreId, req.body.reason ?? null, now()],
      );
      // Free the old seats first, then take the new ones (UNIQUE seat constraint).
      await tx.query(`DELETE FROM alloc.assignments WHERE centre_id=$1`, [centreId]);
      await insertAssignments(tx, run.id, moves);
      for (const m of moves) {
        await supersedeCard(tx, m.applicantId, `centre ${centreId} cancelled`, PRIORITY_URGENT);
      }
      await emit(tx, S, [
        makeEvent('centre.cancelled', 1, { centreId, runId: run.id, moved: moves.length }),
        ...moves.map((m) => makeEvent('seat.reassigned', 1, { applicantId: m.applicantId, centreId: m.centreId, shift: m.shift, seatNo: m.seatNo, runId: run.id }, { key: m.applicantId })),
      ]);
      return { runId: run.id, moved: moves.length, keptShift: moves.filter((m) => as.find((a) => a.applicantId === m.applicantId)!.shift === m.shift).length, applicants: moves.map((m) => m.applicantId) };
    });
    for (const id of (moved as any).applicants ?? []) await refreshCardReadModel(ctx, id);
    res.json({ ...moved, applicants: undefined });
  });

  /** Where is my admit card? Served from Redis; survives DB slowness. */
  app.get('/admit-cards/:id', requireSelfOr('id', 'controller'), async (req, res) => {
    const id = String(req.params.id);
    const [raw, stats] = await Promise.all([ctx.redis.get(`ac:${id}`), ctx.redis.hgetall('ac:stats')]);
    const generated = Number(stats.generated ?? 0);
    const total = Number(stats.total ?? 0);
    if (!raw) return void res.json({ applicantId: id, status: 'not_released', progress: { generated, total } });
    const c = JSON.parse(raw);
    res.json({
      applicantId: id,
      ...c,
      // Approximate place in the bulk queue: cards are generated roughly in release order.
      approxPosition: c.status === 'pending' ? Math.max(1, c.releaseSeq - generated) : 0,
      progress: { generated, total },
      download: c.status === 'generated' ? `/admit-cards/${id}/pdf` : null,
    });
  });

  app.get('/admit-cards/:id/pdf', requireSelfOr('id', 'controller'), async (req, res) => {
    const raw = await ctx.redis.get(`ac:${req.params.id}`);
    const c = raw ? JSON.parse(raw) : null;
    if (!c || c.status !== 'generated') throw new HttpError(404, 'admit card not ready');
    const pdf = await getObject(`admit-cards/${req.params.id}/${c.cardId}.pdf`);
    res.type('application/pdf').send(pdf);
  });

  /** Public QR check. Signature in the QR stops people enumerating card ids. */
  app.get('/verify/card/:cardId', async (req, res) => {
    const cardId = String(req.params.cardId);
    if (req.query.s !== qrSig(cardId)) throw new HttpError(404, 'unknown card');
    const raw = await ctx.redis.get(`card:${cardId}`);
    if (!raw) throw new HttpError(404, 'unknown card');
    res.json(JSON.parse(raw));
  });

  app.post('/admin/read-model/rebuild', requireRole('admin'), async (_req, res) => {
    const { rows } = await ctx.db.query(`SELECT DISTINCT applicant_id FROM alloc.admit_cards`);
    for (const r of rows) await refreshCardReadModel(ctx, r.applicant_id);
    const { rows: [s] } = await ctx.db.query(`SELECT count(*) FILTER (WHERE status='generated')::int AS g, count(*) FILTER (WHERE status<>'invalid')::int AS t FROM alloc.admit_cards`);
    await ctx.redis.hset('ac:stats', { generated: s.g, total: s.t });
    res.json({ rebuilt: rows.length });
  });

  app.get('/admin/candidates/:id', requireRole('admin'), async (req, res) => {
    const { rows: [c] } = await ctx.db.query(`SELECT * FROM alloc.candidates WHERE applicant_id=$1`, [req.params.id]);
    if (!c) throw new HttpError(404, 'unknown');
    res.json(c);
  });
  app.get('/admin/qr-sig/:cardId', requireRole('admin'), (req, res) => void res.json({ s: qrSig(String(req.params.cardId)) }));

  // Other services get seats through this documented API (not the DB).
  app.get('/assignments', requireRole('controller', 'hub'), async (req, res) => {
    const limit = Math.min(50_000, Number(req.query.limit ?? 1000));
    const { rows } = await ctx.db.query(
      `SELECT applicant_id AS "applicantId", centre_id AS "centreId", shift, seat_no AS "seatNo" FROM alloc.assignments
       WHERE ($1::text IS NULL OR centre_id=$1) AND ($2::text IS NULL OR shift=$2) ORDER BY applicant_id LIMIT $3`,
      [req.query.centreId ?? null, req.query.shift ?? null, limit],
    );
    res.json(rows);
  });

  app.get('/admit-cards-summary', requireRole('controller'), async (_req, res) => {
    const { rows } = await ctx.db.query(`SELECT status, count(*)::int AS n FROM alloc.admit_cards GROUP BY 1`);
    res.json(rows);
  });

  finish(app, config.ports.allocation, ctx);
}

export async function startWorker() {
  const ctx = await bootstrap(SERVICE, S);
  await ctx.broker.consume(QUEUES.allocApplicants, (e) => onApplicantEvent(ctx, e), { prefetch: 50 });
}

export async function startAdmitCardWorker() {
  const ctx = await bootstrap(SERVICE, S, { relay: true });
  // prefetch is small so an urgent job queued now is picked up next, not after a big local buffer.
  await ctx.broker.consume(QUEUES.admitCardJobs, (e) => onAdmitCardJob(ctx, e), { prefetch: Number(process.env.ADMITCARD_PREFETCH ?? 4) });
  log.info('admit-card worker ready');
}

export type { ShiftId };
