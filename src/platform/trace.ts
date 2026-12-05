import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import pino from 'pino';

// One trace ID follows a request through HTTP calls, outbox rows, broker
// messages and job handlers. Every log line carries it (see `log`).
const als = new AsyncLocalStorage<{ traceId: string }>();

export const currentTraceId = () => als.getStore()?.traceId;
export const newTraceId = () => randomUUID();
export function withTrace<T>(traceId: string | undefined, fn: () => T): T {
  return als.run({ traceId: traceId || newTraceId() }, fn);
}

export const component = process.env.COMPONENT ?? process.argv[2] ?? 'unknown';

export const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { component },
  mixin: () => ({ traceId: currentTraceId() }),
});
