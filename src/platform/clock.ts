import type { Redis } from 'ioredis';
import { log } from './trace.js';

// Shared clock offset in Redis so tests can move time for every process.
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

export async function setClock(redis: Redis, at: Date | null) {
  if (at === null) await redis.del(CLOCK_KEY);
  else await redis.set(CLOCK_KEY, String(at.getTime() - Date.now()));
  const v = await redis.get(CLOCK_KEY);
  offsetMs = v ? Number(v) : 0;
}

export async function advanceClock(redis: Redis, ms: number) {
  offsetMs = Number(await redis.incrby(CLOCK_KEY, Math.round(ms)));
}

