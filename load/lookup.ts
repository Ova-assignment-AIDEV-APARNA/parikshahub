import autocannon from 'autocannon';
import fs from 'node:fs';
import { Ctx, setClock, advanceClock } from '../scenarios/lib.js';
import { pipelineToStaged, publish, T0 } from '../scenarios/scenarios.js';
import { demoApplicants } from '../src/domain/demo.js';
import { config } from '../src/platform/config.js';

// Scaled-down load test of result lookups (the result-day hot path).
//   npm run load -- [--prepare] [--candidates 5000] [--duration 10] [--target http://localhost:3005]
// --prepare runs the whole pipeline and publishes a result first.
// Steps the number of concurrent connections up until latency or errors
// show where it starts to struggle, then repeats one step with the scoring
// services stopped. Writes load/results.md.

const arg = (n: string, d?: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : d;
};

async function main() {
  const n = Number(arg('candidates', '3000'));
  const seed = 42;
  const duration = Number(arg('duration', '10'));
  const target = arg('target', config.urls.results)!;
  const c = new Ctx(seed, n, true);
  if (process.argv.includes('--prepare')) {
    console.log(`preparing: ${n} candidates through the full pipeline…`);
    const { rev } = await pipelineToStaged(c);
    await setClock(c, T0);
    await publish(c, rev.revision, new Date(T0.getTime() + 60_000));
    await advanceClock(c, 60_000);
  }
  const people = demoApplicants(n, seed).map((a) => ({ id: a.id, dob: a.dob }));
  const probe = await fetch(`${target}/results/${people[0].id}?dob=${people[0].dob}`).then((r) => r.json());
  if (probe.status !== 'published') throw new Error(`no published result to look up (got ${JSON.stringify(probe)}); run with --prepare`);

  const run = (connections: number, label: string) =>
    new Promise<any>((resolve, reject) => {
      let i = 0;
      autocannon(
        {
          url: target,
          connections,
          duration,
          requests: [{ setupRequest: (req: any) => { const p = people[i++ % people.length]; req.path = `/results/${p.id}?dob=${p.dob}`; return req; } }],
        },
        (err, r) => (err ? reject(err) : resolve({ label, connections, rps: Math.round(r.requests.average), p50: r.latency.p50, p99: r.latency.p99, max: r.latency.max, errors: r.errors + r.non2xx + r.timeouts, total: r.requests.total })),
      );
    });

  const rows = [];
  for (const conns of [10, 50, 100, 200, 400]) {
    const r = await run(conns, 'normal');
    console.log(r);
    rows.push(r);
  }
  // Same load with the scoring service and the results worker stopped.
  for (const comp of ['scoring-api', 'scoring-worker', 'results-worker']) await c.post('reg', '/admin/chaos', { component: comp, action: 'down' });
  await new Promise((r) => setTimeout(r, 1500));
  const down = await run(100, 'scoring + results-worker stopped');
  console.log(down);
  rows.push(down);
  for (const comp of ['scoring-api', 'scoring-worker', 'results-worker']) await c.post('reg', '/admin/chaos', { component: comp, action: 'up' });

  const md = [
    `# Result lookup load test`,
    ``,
    `Run: ${new Date().toISOString()} · target ${target} · ${people.length} distinct candidates · ${duration}s per step · ${process.env.LOAD_ENV ?? 'local'}`,
    ``,
    `| scenario | connections | req/s | p50 ms | p99 ms | max ms | errors | requests |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|`,
    ...rows.map((r) => `| ${r.label} | ${r.connections} | ${r.rps} | ${r.p50} | ${r.p99} | ${r.max} | ${r.errors} | ${r.total} |`),
    ``,
  ].join('\n');
  fs.writeFileSync('load/results.md', md);
  console.log(md);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
