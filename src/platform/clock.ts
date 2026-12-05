import type { Redis } from 'ioredis';
import { log } from './trace.js';

// Time is data the system can be told. Every component reads `now()`; an
// operator or the scenario runner can set an offset in Redis
// (POST /admin/clock on any service), which every process picks up within
// ~200 ms. Publication minutes, payment re-check timers, SMS receipt
// timeouts and department retry back-off are all measured with this clock.
let offsetMs = 0;
let timer: NodeJS.Timeout | undefined;

export const CLOCK_KEY = 'platform:clock:offsetMs';

export const now = () => new Date(Date.now() + offsetMs);
export const nowMs = () => Date.now() + offsetMs;

export async function startClockSync(redis: Redis) {
  const sync = async () => {
    try {
      const v = await redis.get(CLOCK_KEY);
      offsetMs = v ? Number(v) : 0;
    } catch (e) {
      log.warn({ err: String(e) }, 'clock sync failed, keeping last offset');
    }
  };
  await sync();
  timer ??= setInterval(sync, 200);
  timer.unref();
}

/** Set the platform clock so that now() == `at` (all processes). */
export async function setClock(redis: Redis, at: Date | null) {
  if (at === null) await redis.del(CLOCK_KEY);
  else await redis.set(CLOCK_KEY, String(at.getTime() - Date.now()));
  const v = await redis.get(CLOCK_KEY);
  offsetMs = v ? Number(v) : 0;
}

/** Advance the platform clock by `ms`. */
export async function advanceClock(redis: Redis, ms: number) {
  offsetMs = Number(await redis.incrby(CLOCK_KEY, Math.round(ms)));
}

/** Test hook for pure unit tests. */
export const __setOffsetForTests = (ms: number) => (offsetMs = ms);
