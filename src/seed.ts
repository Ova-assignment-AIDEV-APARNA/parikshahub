import { config } from './platform/config.js';
import { log } from './platform/trace.js';

// Demo data: `node dist/src/main.js seed` (run once by docker compose).
//   SEED_APPLICANTS (default 5000) applicants, SEED (default 1).
//   SEED_STAGE=registered  -> applicants, centres, departments only
//   SEED_STAGE=published   -> (default) the whole exam: allocation, admit cards,
//                             sheets, keys (provisional + revised), and a result
//                             published at the next minute.
// Idempotent: if a result revision already exists it does nothing.
export async function seed() {
  const n = Number(process.env.SEED_APPLICANTS ?? 5000);
  const stage = process.env.SEED_STAGE ?? 'published';
  const lib = await import('../scenarios/lib.js');
  const c = new lib.Ctx(Number(process.env.SEED ?? 1), n, true);
  for (const u of [config.urls.registration, config.urls.allocation, config.urls.scanning, config.urls.scoring, config.urls.results, config.urls.notification])
    await lib.waitFor(`${u} healthy`, async () => (await fetch(`${u}/health`)).ok, 180_000, 1000);

  const revs = await c.get('results', '/revisions');
  if (Array.isArray(revs) && revs.length) return log.info('demo data already present; nothing to do');

  log.info({ n }, 'seeding centres, departments, applicants');
  await lib.seedPlatform(c, n);
  if (stage === 'registered') return log.info('seed complete (registered)');

  log.info('allocating seats and releasing admit cards');
  await c.post('alloc', '/allocation/runs', { mode: 'commit' }, lib.CONTROLLER);
  await c.post('alloc', '/admit-cards/release', {}, lib.CONTROLLER);
  const as = await lib.assignments(c);
  log.info('exam day: provisional keys, attendance, scanned sheets');
  await lib.publishProvisionalKeys(c);
  const absent = new Set(as.filter((_, i) => i % 50 === 7).map((a) => a.applicantId));
  await lib.sendAttendance(c, as, absent);
  await lib.uploadSheets(c, as.filter((a) => !absent.has(a.applicantId)), { batchSize: 500, unreadable: 5 });
  await lib.resolveReviewQueue(c);
  await lib.quiesce(c);
  await lib.closeShifts(c);
  log.info('revised keys');
  await lib.publishFinalKeys(c);
  const rev = await lib.waitFor('revision staged', async () => {
    const r = await c.get('results', '/revisions');
    return r.length ? r[0] : false;
  }, 600_000, 2000);
  const at = new Date(Math.ceil((Date.now() + 90_000) / 60_000) * 60_000);
  await c.post('results', '/publications', { revision: rev.revision, publishAt: at.toISOString() }, lib.CONTROLLER);
  log.info({ publishAt: at }, 'seed complete: result scheduled');
}
