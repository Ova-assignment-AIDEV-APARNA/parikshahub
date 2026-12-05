import {
  Ctx, sleep, waitFor, quiesce, resetAll, seedPlatform, allocateAndRelease, waitCardsGenerated, assignments, sendAttendance, uploadSheets,
  resolveReviewQueue, publishProvisionalKeys, publishFinalKeys, closeShifts, checkServiceInvariants, checkWorldInvariants, checkPrivacy,
  setClock, advanceClock, candidateToken, CONTROLLER, EXPERT, REVIEWER,
} from './lib.js';
import { config } from '../src/platform/config.js';

// Every scenario from the brief, end to end through the live system.
// Each one ends by checking every invariant (service + world).

export interface Scenario {
  id: number;
  title: string;
  defaultScale: number;
  run: (c: Ctx) => Promise<void>;
}

const chaos = (c: Ctx, component: string, action: 'kill' | 'down' | 'up') => c.post('reg', '/admin/chaos', { component, action });
export const T0 = new Date('2027-01-20T04:00:00Z'); // a fixed "today" for publication scenarios

/** Everything up to a staged (not yet published) result. */
export async function pipelineToStaged(c: Ctx, opts: { unreadable?: number; corrupt?: number; absent?: Set<string>; beforeFinal?: () => Promise<void> } = {}) {
  await resetAll(c);
  await seedPlatform(c, c.scale);
  await allocateAndRelease(c);
  const as = await assignments(c);
  await publishProvisionalKeys(c);
  await sendAttendance(c, as, opts.absent);
  await uploadSheets(c, as.filter((a) => !opts.absent?.has(a.applicantId)), { unreadable: opts.unreadable, corrupt: opts.corrupt });
  await quiesce(c);
  await resolveReviewQueue(c);
  await quiesce(c);
  await closeShifts(c);
  await opts.beforeFinal?.();
  await publishFinalKeys(c);
  const rev = await waitFor('revision staged', async () => {
    const r = await c.get('results', '/revisions');
    return r.length ? r[r.length - 1] : false;
  }, 180_000, 1000);
  return { as, rev };
}

export async function publish(c: Ctx, revision: number, at: Date) {
  return c.post('results', '/publications', { revision, publishAt: at.toISOString() }, CONTROLLER);
}

async function finish(c: Ctx) {
  await quiesce(c);
  await checkServiceInvariants(c);
  await checkWorldInvariants(c);
}

export const SCENARIOS: Scenario[] = [
  {
    id: 1,
    title: 'Payment: gateway times out, success callback arrives twice, one an hour late',
    defaultScale: 200,
    async run(c) {
      await resetAll(c);
      await c.post('alloc', '/admin/seed-centres', { applicants: 100, seed: c.seed });
      const a = await c.post('reg', '/applicants', { name: 'Asha Rao', dob: '2000-02-03', phone: '+919000000001', districtPrefs: ['DIST01', 'DIST02', 'DIST03'] });
      const tok = a.token;
      await c.post('sim', '/faults', { gateway: { payResponseTimeoutMs: 1500, callbacks: 2, lateCallbackMs: 4000, statusPendingCount: 1 } });
      const p1 = await c.post('reg', `/applicants/${a.id}/payments`, {}, tok);
      const pay = await c.api('sim', `/gw/orders/${p1.orderId}/pay`, { method: 'POST', body: {} });
      c.check('customer sees a gateway timeout', pay.status === 504, pay.status);
      // The candidate, seeing a timeout, tries again: no second order may be opened.
      const p2 = await c.api('reg', `/applicants/${a.id}/payments`, { method: 'POST', body: {}, token: tok });
      c.check('retry reuses the unresolved order (no second charge possible)', p2.status === 409 || p2.json?.orderId === p1.orderId, p2);
      await waitFor('applicant eligible', async () => (await c.get('reg', `/applicants/${a.id}`)).status === 'eligible', 30_000);
      await advanceClock(c, 60 * 60_000); // an hour passes before the late callback
      await sleep(4500);
      const me = await c.get('reg', `/applicants/${a.id}`);
      const captured = me.payments.filter((p: any) => p.status === 'captured');
      c.check('exactly one captured fee payment', captured.length === 1, me.payments);
      const again = await c.api('reg', `/applicants/${a.id}/payments`, { method: 'POST', body: {}, token: tok });
      c.check('paying again is refused', again.status === 409, again);
      const ledger = await c.get('sim', '/gw/ledger');
      c.check('gateway captured the fee exactly once', ledger.captures.filter((x: any) => x.ref === a.id).length === 1, ledger.captures);
      await waitFor('candidate reaches allocation', async () => (await c.api('alloc', `/admin/candidates/${a.id}`)).status === 200, 20_000);
      await finish(c);
    },
  },
  {
    id: 2,
    title: 'Allocation: no centre overfilled, accessibility met, re-run identical',
    defaultScale: 20_000,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      const r1 = await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      c.note(`allocated ${r1.candidates} in ${r1.computeMs} ms, ${r1.outsidePreference} outside preference`);
      const r2 = await c.post('alloc', '/allocation/runs', { mode: 'verify' }, CONTROLLER);
      c.check('re-running the allocation on the same data gives an identical result', r2.identical === true && r2.outputHash === r1.outputHash, r2);
      const r3 = await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      c.check('committing again changes nothing', r3.unchanged === true, r3);
      await finish(c);
    },
  },
  {
    id: 3,
    title: 'A centre cancels three days before: only its candidates move, cards reissued, old invalid, notified once',
    defaultScale: 3000,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await allocateAndRelease(c);
      await waitCardsGenerated(c);
      const before = await assignments(c);
      const counts = new Map<string, number>();
      for (const a of before) counts.set(a.centreId, (counts.get(a.centreId) ?? 0) + 1);
      const [centre, n] = [...counts].sort((x, y) => y[1] - x[1])[0];
      const res = await c.post('alloc', `/centres/${centre}/cancel`, { reason: 'building unsafe (3 days before exam)' }, CONTROLLER);
      c.note(`cancelled ${centre} with ${n} candidates; ${res.keptShift} kept their shift`);
      c.check('every candidate of the cancelled centre moved', res.moved === n, res);
      const after = await assignments(c);
      const am = new Map(after.map((a) => [a.applicantId, a]));
      const disturbed = before.filter((b) => b.centreId !== centre && JSON.stringify(am.get(b.applicantId)) !== JSON.stringify(b));
      c.check('nobody else moved', disturbed.length === 0, disturbed.slice(0, 5));
      await waitCardsGenerated(c);
      const moved = before.filter((b) => b.centreId === centre);
      const sample = moved.slice(0, 20);
      for (const m of sample) {
        const s = await c.get('alloc', `/admin/qr-sig/AC-${m.applicantId}-v1`);
        const old = await c.get('alloc', `/verify/card/AC-${m.applicantId}-v1?s=${s.s}`, null);
        const s2 = await c.get('alloc', `/admin/qr-sig/AC-${m.applicantId}-v2`);
        const neu = await c.get('alloc', `/verify/card/AC-${m.applicantId}-v2?s=${s2.s}`, null);
        if (old.valid || !neu.valid) c.check(`QR shows old card invalid and new valid (${m.applicantId})`, false, { old, neu });
      }
      c.check('QR: old cards invalid, new cards valid (sample)', true);
      await waitFor('reissue notifications delivered', async () => {
        const d: Record<string, any> = await c.get('sim', '/vendors/deliveries');
        return moved.every((m) => d[`admitcard:${m.applicantId}:v2`]);
      }, 120_000, 1000);
      const d: Record<string, any> = await c.get('sim', '/vendors/deliveries');
      const keys = Object.keys(d).filter((k) => k.startsWith('admitcard:'));
      c.check('one reissue notification per moved candidate, none for others', keys.length === n, { keys: keys.length, n });
      await finish(c);
    },
  },
  {
    id: 4,
    title: 'Admit cards for everyone in the background; a worker is killed halfway; no gaps, no duplicates',
    defaultScale: 3000,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await allocateAndRelease(c);
      await waitFor('generation under way', async () => {
        const s: any[] = await c.get('alloc', '/admit-cards-summary');
        const g = s.find((x) => x.status === 'generated')?.n ?? 0;
        return g > c.scale * 0.2;
      }, 120_000, 200);
      await chaos(c, 'admitcard-worker', 'kill');
      c.note('admit-card worker killed');
      await sleep(3000);
      const summary = await waitCardsGenerated(c, 600_000);
      const gen = summary.find((x: any) => x.status === 'generated')?.n;
      c.check('every seated candidate has exactly one generated card', gen === c.scale && summary.length === 1, summary);
      const id = (await assignments(c))[7].applicantId;
      const pdf = await fetch(`${config.urls.allocation}/admit-cards/${id}/pdf`, { headers: { authorization: `Bearer ${candidateToken(id)}` } });
      c.check('a candidate can download their PDF', pdf.ok && (pdf.headers.get('content-type') ?? '').includes('pdf'), pdf.status);
      await finish(c);
    },
  },
  {
    id: 5,
    title: 'Photo updated after the card was generated: only that card regenerates, ahead of the bulk run',
    defaultScale: 4000,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      const as = await assignments(c).catch(() => []);
      await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      const first = (await assignments(c))[0].applicantId;
      await c.post('alloc', '/admit-cards/release', {}, CONTROLLER);
      await waitFor('first card generated', async () => (await c.get('alloc', `/admit-cards/${first}`)).status === 'generated', 120_000, 100);
      const tok = candidateToken(first);
      await c.api('reg', `/applicants/${first}/photo`, { method: 'PUT', body: { imageBase64: Buffer.from('new-photo-bytes').toString('base64') }, token: tok });
      const v2 = await waitFor('reissued card generated', async () => {
        const s = await c.get('alloc', `/admit-cards/${first}`);
        return s.version === 2 && s.status === 'generated' && s;
      }, 120_000, 100);
      const progress = v2.progress;
      c.check('urgent card finished while the bulk run was still going', progress.generated < progress.total, progress);
      await waitCardsGenerated(c, 600_000);
      const sum: any[] = await c.get('alloc', '/admit-cards-summary');
      c.check('only this candidate got a new card', (sum.find((x) => x.status === 'invalid')?.n ?? 0) === 1, sum);
      void as;
      await finish(c);
    },
  },
  {
    id: 6,
    title: 'Thousands check their admit card while generation runs: they see where theirs is, nothing falls over',
    defaultScale: 3000,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await allocateAndRelease(c);
      const ids = (await assignments(c)).map((a) => a.applicantId);
      let ok = 0, fail = 0, pending = 0, withPos = 0;
      const t0 = Date.now();
      const N = 3000;
      await Promise.all(Array.from({ length: 50 }, async (_, w) => {
        for (let i = w; i < N; i += 50) {
          const id = ids[i % ids.length];
          const r = await fetch(`${config.urls.allocation}/admit-cards/${id}`, { headers: { authorization: `Bearer ${candidateToken(id)}` } });
          if (!r.ok) { fail++; continue; }
          ok++;
          const j = await r.json();
          if (j.status === 'pending') { pending++; if (j.approxPosition > 0) withPos++; }
        }
      }));
      c.note(`${N} status checks in ${Date.now() - t0} ms; ${pending} saw 'pending'`);
      c.check('every status request succeeded', fail === 0 && ok === N, { ok, fail });
      c.check('candidates whose card is still queued see their position', pending > 0 && withPos === pending, { pending, withPos });
      await waitCardsGenerated(c, 600_000);
      await finish(c);
    },
  },
  {
    id: 7,
    title: 'A hub upload breaks halfway then resumes; another hub uploads the same batch twice',
    defaultScale: 600,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      const as = await assignments(c);
      await publishProvisionalKeys(c);
      await sendAttendance(c, as);
      const half = Math.floor(as.length / 2);
      const broken = await c.post('sim', '/hub/send', { hubId: 'HUB01', batchId: 'night-1', seed: c.seed, candidates: as.slice(0, half), chunkSize: 16 * 1024, breakAfterChunks: 3 });
      c.check('first upload broke halfway', broken.status === 'broken', broken);
      const resumed = await c.post('sim', '/hub/resume', { hubId: 'HUB01', batchId: 'night-1' });
      c.check('resume sends only the missing chunks', resumed.status === 'complete' && resumed.sent === broken.totalChunks - 3, resumed);
      const b2 = await c.post('sim', '/hub/send', { hubId: 'HUB02', batchId: 'night-1', seed: c.seed, candidates: as.slice(half) });
      const b2again = await c.post('sim', '/hub/resume', { hubId: 'HUB02', batchId: 'night-1' });
      c.check('the same batch uploaded twice is recognised as a duplicate', b2.status === 'complete' && b2again.duplicate === true, b2again);
      // The same sheets again under a new batch id (hub re-scanned the box): images dedupe by content.
      await c.post('sim', '/hub/send', { hubId: 'HUB02', batchId: 'night-1-rescan', seed: c.seed, candidates: as.slice(half, half + 50) });
      await quiesce(c);
      const stats = await c.get('scan', '/stats');
      const total = stats.sheets.reduce((s: number, x: any) => s + x.n, 0);
      c.check('every sheet stored exactly once', total === as.length, stats);
      const st = await c.get('score', '/status');
      const scored = Object.values(st.shifts as Record<string, any>).reduce((s: number, x: any) => s + x.scored_latest, 0);
      c.check('every sheet scored exactly once (against the current key)', scored === as.length, st.shifts);
      await finish(c);
    },
  },
  {
    id: 8,
    title: 'Sheets machines cannot read go to people; scoring does not wait for them unless it must',
    defaultScale: 1000,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      const as = await assignments(c);
      await publishProvisionalKeys(c);
      await sendAttendance(c, as);
      const unreadable = Math.min(3000, Math.floor(as.length * 0.3));
      await uploadSheets(c, as, { batchSize: as.length, unreadable });
      await quiesce(c);
      const q = await c.get('scan', '/review-queue');
      c.check(`${unreadable} unreadable sheets are in the review queue`, q.total === unreadable, q.total);
      const st = await c.get('score', '/status');
      const scored = Object.values(st.shifts as Record<string, any>).reduce((s: number, x: any) => s + x.scored_latest, 0);
      c.check('all readable sheets were scored without waiting for review', scored === as.length - unreadable, { scored, expected: as.length - unreadable });
      const close = await c.api('scan', '/shifts/S1/close', { method: 'POST', body: {}, token: CONTROLLER });
      c.check('a shift cannot be closed (so cannot be normalised) while its sheets wait for review', close.status === 409, close.json);
      await resolveReviewQueue(c);
      await quiesce(c);
      await closeShifts(c);
      const st2 = await c.get('score', '/status');
      const scored2 = Object.values(st2.shifts as Record<string, any>).reduce((s: number, x: any) => s + x.scored_latest, 0);
      c.check('after review every sheet is scored', scored2 === as.length, scored2);
      await finish(c);
    },
  },
  {
    id: 9,
    title: 'Objections filed and paid for (with duplicate callbacks); upheld ones refunded exactly once',
    defaultScale: 1500,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      const as = await assignments(c);
      await publishProvisionalKeys(c);
      await c.post('sim', '/faults', { gateway: { callbacks: 2, lateCallbackMs: 1500 } });
      const { trueKey } = await import('../src/domain/demo.js');
      const objectors = as.slice(0, Math.min(12_000, Math.floor(as.length * 0.4)));
      let filed = 0;
      const expectedUpheld = new Set<string>();
      await Promise.all(Array.from({ length: 20 }, async (_, w) => {
        for (let i = w; i < objectors.length; i += 20) {
          const o = objectors[i];
          const q = [5, 17, 50][i % 3]; // Q5, Q17 will be corrected; Q50 will not
          const claimed = trueKey(o.shift, c.seed)[q - 1];
          const tok = candidateToken(o.applicantId);
          const r = await c.post('reg', `/applicants/${o.applicantId}/objections`, { shift: o.shift, question: q, claimed }, tok);
          await c.api('sim', `/gw/orders/${r.orderId}/pay`, { method: 'POST', body: {} });
          if (q !== 50) expectedUpheld.add(r.objectionId);
          filed++;
        }
      }));
      c.note(`${filed} objections filed and paid`);
      await sleep(2000);
      await chaos(c, 'registration-worker', 'kill'); // refund worker dies while refunds are queued
      await publishFinalKeys(c);
      await sleep(2000);
      await waitFor('refunds done', async () => {
        const r = await c.get('reg', '/admin/invariants');
        return r.results.find((x: any) => x.id === 'info.pending-refunds').detail === 0 && (await c.get('sim', '/gw/ledger')).refunds.length >= expectedUpheld.size;
      }, 180_000, 1000);
      const ledger = await c.get('sim', '/gw/ledger');
      const objRefunds = ledger.refunds.filter((r: any) => r.idempotencyKey.startsWith('OBJ-'));
      c.check('every upheld objection refunded exactly once, rejected ones not at all', objRefunds.length === expectedUpheld.size && objRefunds.every((r: any) => expectedUpheld.has(r.idempotencyKey.slice(4))), { refunds: objRefunds.length, expected: expectedUpheld.size });
      await finish(c);
    },
  },
  {
    id: 10,
    title: 'Revised key changes 3 answers and drops 1: everything re-scored, normalisation recomputed, candidates see why',
    defaultScale: 900,
    async run(c) {
      const { as, rev } = await pipelineToStaged(c);
      const st = await c.get('score', '/status');
      for (const [s, x] of Object.entries(st.shifts as Record<string, any>)) c.check(`${s}: every sheet re-scored against the final key v${x.key.version}`, x.key.final && x.scored_latest === x.sheets, x);
      c.check('normalisation computed once, from final keys', st.normalisations.length === 1, st.normalisations);
      await setClock(c, T0);
      await publish(c, rev.revision, new Date(T0.getTime() + 2 * 60_000));
      await advanceClock(c, 2 * 60_000);
      const looked = await Promise.all(as.slice(0, 40).map((a) => c.get('results', `/results/${a.applicantId}`, candidateToken(a.applicantId))));
      const wrongSum = looked.filter((r) => {
        const delta = r.keyChanges.reduce((s: number, k: any) => s + k.after - k.before, 0);
        return r.provisionalRaw === null || Math.abs(r.provisionalRaw + delta - r.raw) > 1e-9;
      });
      c.check('each candidate sees provisional vs final marks and the per-question reasons, and they add up', wrongSum.length === 0, wrongSum.slice(0, 2));
      c.check('the dropped question appears in explanations of those it affected', looked.some((r) => r.keyChanges.some((k: any) => k.question === 100 && /dropped/.test(k.why))), null);
      const r = looked[0];
      c.check('mark is traceable to sheet, key version and normalisation version', !!(r.trace.sheetSerial && r.trace.keyVersion === 2 && r.trace.normalisationVersion), r.trace);
      await checkPrivacy(c, as[0].applicantId, as[1].applicantId);
      await finish(c);
    },
  },
  {
    id: 11,
    title: 'A scoring worker crashes halfway through re-scoring',
    defaultScale: 1500,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      const as = await assignments(c);
      await publishProvisionalKeys(c);
      await sendAttendance(c, as);
      await uploadSheets(c, as, { batchSize: 500 });
      await quiesce(c);
      await closeShifts(c);
      await chaos(c, 'scoring-worker', 'down'); // crash, and stay down while the re-score is queued
      await publishFinalKeys(c);
      await chaos(c, 'scoring-worker', 'up');
      await sleep(1500);
      await chaos(c, 'scoring-worker', 'kill'); // and crash again mid-way
      await waitFor('normalisation computed', async () => (await c.get('score', '/status')).normalisations.length === 1, 180_000, 1000);
      const st = await c.get('score', '/status');
      for (const [s, x] of Object.entries(st.shifts as Record<string, any>)) c.check(`${s}: re-score completed despite crashes`, x.scored_latest === x.sheets, x);
      await finish(c);
    },
  },
  {
    id: 12,
    title: 'Results go live at the announced minute for everyone; lookups survive scoring being stopped',
    defaultScale: 900,
    async run(c) {
      const { as, rev } = await pipelineToStaged(c);
      await setClock(c, T0);
      const at = new Date(T0.getTime() + 5 * 60_000);
      await publish(c, rev.revision, at);
      const sample = as.slice(0, 200);
      const look = async () => Promise.all(sample.map(async (a) => (await c.get('results', `/results/${a.applicantId}`, candidateToken(a.applicantId))).status));
      await advanceClock(c, 5 * 60_000 - 3_000); // 3 seconds before the minute
      const early = await look();
      c.check('nobody sees a result before the announced minute', early.every((s) => s === 'not_published'), early.filter((s) => s !== 'not_published').length);
      await advanceClock(c, 3_000);
      const onTime = await look();
      c.check('at the minute, everyone sees it', onTime.every((s) => s === 'published'), onTime.filter((s) => s !== 'published').length);
      for (const comp of ['scoring-api', 'scoring-worker', 'results-worker', 'dept-dispatcher']) await chaos(c, comp, 'down');
      await sleep(1500);
      const scoringDown = await fetch(`${config.urls.scoring}/health`).then(() => false, () => true);
      let fail = 0;
      await Promise.all(Array.from({ length: 40 }, async (_, w) => {
        for (let i = w; i < 2000; i += 40) {
          const a = as[i % as.length];
          const dob = (await c.get('results', `/results/${a.applicantId}`, candidateToken(a.applicantId))).status;
          if (dob !== 'published') fail++;
        }
      }));
      c.check(`2000 lookups with scoring stopped (scoring reachable: ${!scoringDown}) all succeed`, fail === 0, fail);
      for (const comp of ['scoring-api', 'scoring-worker', 'results-worker', 'dept-dispatcher']) await chaos(c, comp, 'up');
      await waitFor('scoring back', async () => (await fetch(`${config.urls.scoring}/health`)).ok, 60_000, 500);
      await finish(c);
    },
  },
  {
    id: 13,
    title: 'Result SMS to everyone via a vendor limited to 100/s that silently drops 2%; the missed are reached another way, no duplicates',
    defaultScale: 1500,
    async run(c) {
      const { as, rev } = await pipelineToStaged(c);
      await c.post('sim', '/faults', { sms: { dropRate: 0.02, seed: c.seed } });
      await setClock(c, T0);
      await publish(c, rev.revision, new Date(T0.getTime() + 60_000));
      await advanceClock(c, 60_000);
      const t0 = Date.now();
      await waitFor('everyone notified', async () => {
        const d: Record<string, { sms: number; wa: number }> = await c.get('sim', '/vendors/deliveries');
        return as.every((a) => d[`result:r${rev.revision}:${a.applicantId}`]);
      }, 600_000, 2000);
      const stats = await c.get('sim', '/vendors/stats');
      c.note(`all ${as.length} reached in ${Date.now() - t0} ms; sms dropped ${stats.sms.dropped}, whatsapp fallback ${stats.wa.accepted}`);
      c.check('every dropped SMS was followed by WhatsApp', stats.wa.accepted >= stats.sms.dropped && stats.sms.dropped > 0, stats);
      c.check('WhatsApp used only for SMS that were not confirmed (allowing a few slow receipts)', stats.wa.accepted <= stats.sms.dropped * 1.25 + 5, stats);
      c.check('SMS sending stayed within the vendor limit (no 429s)', stats.sms.rejected429 === 0, stats.sms);
      await finish(c);
    },
  },
  {
    id: 14,
    title: "After publication one shift's normalisation is wrong: corrected revision, ranks change, every affected department told (one is down for a day)",
    defaultScale: 900,
    async run(c) {
      const { rev } = await pipelineToStaged(c, { beforeFinal: async () => void (await c.post('score', '/admin/normalisation-fault', { shift: 'S2', meanOffset: 6 })) });
      await setClock(c, T0);
      await publish(c, rev.revision, new Date(T0.getTime() + 60_000));
      await advanceClock(c, 60_000);
      await waitFor('first lists delivered', async () => (await c.get('results', '/departments/deliveries')).filter((d: any) => d.status === 'delivered').length === 40, 60_000, 500);
      // The error is found and corrected.
      await c.post('score', '/admin/normalisation-fault', {});
      await c.post('score', '/normalisations/recompute', { reason: 'Shift S2 normalisation used a wrong shift mean; corrected' }, CONTROLLER);
      await waitFor('revision 2 staged', async () => (await c.get('results', '/revisions')).find((r: any) => r.revision === 2), 120_000, 1000);
      // Find a department whose selections the correction changes, and take its server down for a day.
      const m1 = await c.get('results', '/merit?revision=1&limit=10000');
      const m2 = await c.get('results', '/merit?revision=2&limit=10000');
      const sel = (m: any) => new Map<string, number>(m.rows.filter((r: any) => r.dept_id).map((r: any) => [`${r.dept_id}:${r.applicant_id}`, r.rank]));
      const s1 = sel(m1), s2 = sel(m2);
      const affected = [...new Set([...s1.keys(), ...s2.keys()].filter((k) => s1.get(k) !== s2.get(k)).map((k) => k.split(':')[0]))].sort();
      c.check('the correction changes some selections', affected.length > 0, affected);
      const down = affected[0];
      await c.post('sim', '/faults', { dept: { down: { [down]: true } } });
      const pub = await publish(c, 2, new Date(T0.getTime() + 3 * 60_000));
      c.note(`revision 2: ${pub.changedCandidates} candidates changed; departments affected: ${affected.join(',')}; ${down} is down`);
      await advanceClock(c, 2 * 60_000);
      await sleep(3000);
      const pending = (await c.get('results', '/departments/deliveries')).filter((d: any) => d.status === 'pending');
      c.check('the down department is still owed its notification', pending.some((d: any) => d.dept_id === down), pending);
      for (let h = 0; h < 24; h++) { await advanceClock(c, 60 * 60_000); await sleep(1200); } // a day passes; retries continue
      await c.post('sim', '/faults', { dept: { down: { [down]: false } } });
      await advanceClock(c, 20 * 60_000);
      await waitFor('all department notifications delivered', async () => (await c.get('results', '/departments/deliveries')).every((d: any) => d.status === 'delivered'), 60_000, 1000);
      const rec = await c.get('sim', `/dept/${down}/received`);
      c.check(`${down} got the correction after coming back`, rec.events.some((e: any) => e.revision === 2), rec.events.map((e: any) => e.deliveryId));
      const changed = (await c.get('results', '/departments/deliveries')).filter((d: any) => d.delivery_key.startsWith('rev2:'));
      c.check('exactly the affected departments got a correction', JSON.stringify(changed.map((d: any) => d.dept_id).sort()) === JSON.stringify(affected), { got: changed.map((d: any) => d.dept_id), affected });
      const merit = await c.get('results', '/merit?revision=2&limit=10000');
      const someone = merit.rows.find((r: any) => r.applicant_id) ;
      const res = await c.get('results', `/results/${someone.applicant_id}`, candidateToken(someone.applicant_id));
      c.check('candidates see revision 2 and its reason', res.revision === 2 && /S2/.test(res.revisionInfo.reason), res.revisionInfo);
      await finish(c);
    },
  },
  {
    id: 15,
    title: 'Attendance arrives hours late and out of order; a sheet for an absent candidate is flagged, not scored',
    defaultScale: 300,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      const as = await assignments(c);
      await publishProvisionalKeys(c);
      const x = as[0]; // will be absent (newer record) — but a sheet arrives for them
      const y = as[1]; // present, then corrected to absent after scoring
      await uploadSheets(c, as);
      await quiesce(c);
      const st0 = await c.get('score', '/status');
      c.check('no sheet is scored before attendance is known', Object.values(st0.shifts as Record<string, any>).every((s: any) => s.sheets === 0), st0.shifts);
      await advanceClock(c, 4 * 3600_000); // hours later, the centre comes online
      const rest = as.filter((a) => a !== x);
      await sendAttendance(c, rest);
      await c.post('scan', '/attendance', { centreId: x.centreId, shift: x.shift, seq: 2, records: [{ applicantId: x.applicantId, present: false }] });
      await c.post('scan', '/attendance', { centreId: x.centreId, shift: x.shift, seq: 1, records: [{ applicantId: x.applicantId, present: true }] }); // older, arrives last
      await c.post('scan', '/attendance', { centreId: y.centreId, shift: y.shift, seq: 5, records: [{ applicantId: y.applicantId, present: false }] });
      await quiesce(c);
      const stats = await c.get('scan', '/stats');
      const flagged = stats.sheets.filter((s: any) => s.status === 'flagged_absent').reduce((a: number, s: any) => a + s.n, 0);
      c.check('sheets of absent candidates are flagged', flagged === 2, stats.sheets);
      const st = await c.get('score', '/status');
      const live = Object.values(st.shifts as Record<string, any>).reduce((a: number, s: any) => a + s.sheets - s.voided, 0);
      c.check('absent candidates are not scored', live === as.length - 2, st.shifts);
      await finish(c);
    },
  },
  {
    id: 16,
    title: 'A corrupt sheet image does not block anything behind it, and someone is told',
    defaultScale: 300,
    async run(c) {
      await resetAll(c);
      await seedPlatform(c, c.scale);
      await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
      const as = await assignments(c);
      await publishProvisionalKeys(c);
      await sendAttendance(c, as);
      await uploadSheets(c, as, { batchSize: as.length, corrupt: 1 });
      await quiesce(c);
      const st = await c.get('score', '/status');
      const scored = Object.values(st.shifts as Record<string, any>).reduce((a: number, s: any) => a + s.scored_latest, 0);
      c.check('every other sheet was scored', scored === as.length - 1, scored);
      const alerts = await c.get('scan', '/admin/alerts');
      c.check('an alert was raised for the corrupt image', alerts.some((a: any) => a.kind === 'corrupt-sheet-image'), alerts.slice(0, 3));
      const close = await c.api('scan', '/shifts/S1/close', { method: 'POST', body: {}, token: CONTROLLER });
      c.check('shifts cannot be closed while a corrupt image is unresolved', close.status === 409, close.json);
      const corrupt = await c.get('scan', '/corrupt', CONTROLLER);
      await c.post('scan', `/corrupt/${corrupt[0].image_sha}/resolve`, { reason: 'rescanned' }, CONTROLLER);
      await finish(c);
    },
  },
  {
    id: 17,
    title: 'An event changes shape: old and new versions run side by side and nothing breaks',
    defaultScale: 100,
    async run(c) {
      await resetAll(c);
      await c.post('alloc', '/admin/seed-centres', { applicants: 100, seed: c.seed });
      const reg = async (versions: number[], i: number) => {
        await c.api('reg', '/admin/emit-versions', { method: 'PUT', body: { versions } });
        return c.post('reg', '/applicants', { name: `Version Test ${i}`, dob: '1999-09-09', phone: `+91910000000${i}`, districtPrefs: ['DIST04', 'DIST05', 'DIST06'], feeWaiver: true });
      };
      const a = await reg([1, 2], 1); // transition: producer emits both
      const b = await reg([1], 2); // old producer: v1 only
      for (const x of [a, b]) {
        await waitFor(`allocation (v2 consumer) has ${x.id}`, async () => (await c.api('alloc', `/admin/candidates/${x.id}`)).status === 200, 20_000);
        await waitFor(`notification (v1-only consumer) has ${x.id}`, async () => (await c.api('notif', `/admin/recipients/${x.id}`)).status === 200, 20_000);
      }
      const ca = await c.get('alloc', `/admin/candidates/${a.id}`);
      c.check('v2 consumer read the new shape correctly', ca.prefs.join() === 'DIST04,DIST05,DIST06' && ca.name === 'Version Test 1', ca);
      const q = await c.get('reg', '/admin/queues');
      c.check('no messages dead-lettered', Object.values(q as Record<string, any>).every((v: any) => v.dlq === 0), q);
      await finish(c);
    },
  },
  {
    id: 18,
    title: 'The merit list is deleted and rebuilt from history; it matches the published one exactly',
    defaultScale: 900,
    async run(c) {
      const { rev } = await pipelineToStaged(c);
      await setClock(c, T0);
      await publish(c, rev.revision, new Date(T0.getTime() + 60_000));
      await advanceClock(c, 60_000);
      await waitFor('published', async () => (await c.get('results', '/revisions'))[0].status === 'live', 30_000);
      const before = await c.get('results', '/merit?limit=10000');
      await c.api('results', '/admin/merit', { method: 'DELETE' });
      const gone = await c.get('results', '/merit?limit=10');
      c.check('merit list deleted', gone.rows.length === 0, gone.rows.length);
      const report = await c.post('results', '/admin/merit/rebuild', {});
      c.check('rebuilt merit list hash equals the published hash', report.every((r: any) => r.matches), report);
      const after = await c.get('results', '/merit?limit=10000');
      c.check('rebuilt rows identical', JSON.stringify(after.rows) === JSON.stringify(before.rows), { before: before.rows.length, after: after.rows.length });
      await finish(c);
    },
  },
];

export { REVIEWER, EXPERT };
