import { Ctx } from './lib.js';
import { SCENARIOS } from './scenarios.js';

// npm run scenario -- --scenario <ids|all> --seed 42 [--scale N] [--json]

function arg(name: string, d?: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
}

export async function runScenarios(ids: number[], seed: number, scale?: number, verbose = true) {
  const out = [];
  for (const id of ids) {
    const s = SCENARIOS.find((x) => x.id === id);
    if (!s) throw new Error(`no scenario ${id}`);
    const c = new Ctx(seed, scale ?? s.defaultScale, verbose);
    const t0 = Date.now();
    if (verbose) console.log(`\n> Scenario ${s.id}: ${s.title} (seed ${seed}, scale ${c.scale})`);
    let error: string | undefined;
    try {
      await s.run(c);
    } catch (e: any) {
      error = String(e?.stack ?? e);
      c.check('scenario completed without error', false, error);
    }
    const ok = c.checks.length > 0 && c.checks.every((x) => x.ok);
    const ms = Date.now() - t0;
    if (verbose) console.log(`${ok ? 'PASS' : 'FAIL'} scenario ${s.id} in ${(ms / 1000).toFixed(1)}s (${c.checks.filter((x) => x.ok).length}/${c.checks.length} checks)`);
    out.push({ id, title: s.title, ok, ms, checks: c.checks, notes: c.log });
  }
  return out;
}

if (process.argv[1]?.includes('runner')) {
  const which = arg('scenario', 'all')!;
  const ids = which === 'all' ? SCENARIOS.map((s) => s.id) : which.split(',').map(Number);
  const seed = Number(arg('seed', '42'));
  const scale = arg('scale') ? Number(arg('scale')) : undefined;
  runScenarios(ids, seed, scale, true).then((res) => {
    console.log('\nSummary');
    for (const r of res) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  #${r.id}  ${(r.ms / 1000).toFixed(1)}s  ${r.title}`);
    if (process.argv.includes('--json')) console.log(JSON.stringify(res, null, 2));
    process.exit(res.every((r) => r.ok) ? 0 : 1);
  });
}
