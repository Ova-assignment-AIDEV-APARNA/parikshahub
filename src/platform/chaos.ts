import { Redis } from 'ioredis';
import { config } from './config.js';
import { log } from './trace.js';

// Fault injection for the scenario runner, through Redis, so it works the same
// under docker compose and as local processes:
//  - PUBLISH chaos {"component":"admitcard-worker","action":"kill"}
//      -> every process of that component exits immediately (like kill -9:
//         no graceful shutdown, unacked messages are redelivered).
//  - SET chaos:down:<component> 1
//      -> a (re)starting process of that component waits until the key is
//         deleted. Together: "stop this component until I say so".
// The container restart policy (or scripts/local-stack.sh's supervisor)
// restarts killed processes.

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
