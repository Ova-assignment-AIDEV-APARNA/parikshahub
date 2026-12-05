import { Redis } from 'ioredis';
import { config } from './config.js';
import { log } from './trace.js';

// Fault injection for tests: publish {component, action:'kill'} on 'chaos' to make a
// component exit; set chaos:down:<component> to keep it from starting again.

export async function waitWhileDown(component: string) {
  const r = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
  try {
    let warned = false;
    while (await r.get(`chaos:down:${component}`).catch(() => null)) {
      if (!warned) log.warn({ component }, 'chaos: component held down');
      warned = true;
      await new Promise((res) => setTimeout(res, 500));
    }
  } finally {
    r.disconnect();
  }
}

export function listenForChaos(component: string) {
  const sub = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  sub.on('error', () => {});
  sub.subscribe('chaos').catch(() => {});
  sub.on('message', (_ch, msg) => {
    try {
      const m = JSON.parse(msg);
      if (m.component === component && m.action === 'kill') {
        log.warn({ component }, 'chaos: killed');
        process.exit(137);
      }
    } catch {
      /* ignore */
    }
  });
}
