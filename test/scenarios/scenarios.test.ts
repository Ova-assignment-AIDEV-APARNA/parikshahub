import { describe, it, expect } from 'vitest';
import { SCENARIOS } from '../../scenarios/scenarios.js';
import { runScenarios } from '../../scenarios/runner.js';
import { config } from '../../src/platform/config.js';

// Every scenario is an automated test: the same code the scenario runner runs,
// against the live system (skipped if the platform is not running).
const live = await fetch(`${config.urls.registration}/health`).then((r) => r.ok, () => false);
const seed = Number(process.env.SEED ?? 42);
const only = process.env.SCENARIOS?.split(',').map(Number);

describe.skipIf(!live)('scenarios (live system)', () => {
  for (const s of SCENARIOS.filter((x) => !only || only.includes(x.id))) {
    it(`#${s.id} ${s.title}`, async () => {
      const [r] = await runScenarios([s.id], seed, undefined, false);
      const failed = r.checks.filter((c) => !c.ok);
      expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    }, 900_000);
  }
});
