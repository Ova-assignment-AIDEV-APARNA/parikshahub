import { log } from './platform/trace.js';

// One image, one entrypoint: `node dist/src/main.js <component>`.
// Each component is a separately deployable, separately scalable process.
const components: Record<string, () => Promise<unknown>> = {
  'registration-api': async () => (await import('./services/registration/index.js')).startApi(),
  'registration-worker': async () => (await import('./services/registration/index.js')).startWorker(),
  'allocation-api': async () => (await import('./services/allocation/index.js')).startApi(),
  'allocation-worker': async () => (await import('./services/allocation/index.js')).startWorker(),
  'admitcard-worker': async () => (await import('./services/allocation/index.js')).startAdmitCardWorker(),
  'scanning-api': async () => (await import('./services/scanning/index.js')).startApi(),
  'ingest-worker': async () => (await import('./services/scanning/index.js')).startIngestWorker(),
  'omr-worker': async () => (await import('./services/scanning/index.js')).startOmrWorker(),
  'scoring-api': async () => (await import('./services/scoring/index.js')).startApi(),
  'scoring-worker': async () => (await import('./services/scoring/index.js')).startWorker(),
  'results-api': async () => (await import('./services/results/index.js')).startApi(),
  'results-worker': async () => (await import('./services/results/index.js')).startWorker(),
  'dept-dispatcher': async () => (await import('./services/results/index.js')).startDispatcher(),
  'notification-api': async () => (await import('./services/notification/index.js')).startApi(),
  'notification-worker': async () => (await import('./services/notification/index.js')).startWorker(),
  'sms-worker': async () => (await import('./services/notification/index.js')).startChannelWorker('sms'),
  'whatsapp-worker': async () => (await import('./services/notification/index.js')).startChannelWorker('whatsapp'),
  simulators: async () => (await import('./simulators/index.js')).startSimulators(),
  gateway: async () => (await import('./gateway.js')).startGateway(),
  seed: async () => (await import('./seed.js')).seed(),
};

const name = process.argv[2];
const start = components[name];
if (!start) {
  console.error(`usage: main.js <${Object.keys(components).join('|')}>`);
  process.exit(2);
}
process.env.COMPONENT = name;
const { waitWhileDown, listenForChaos } = await import('./platform/chaos.js');
if (!['seed', 'gateway', 'simulators'].includes(name)) {
  await waitWhileDown(name);
  listenForChaos(name);
}
start().catch((e) => {
  log.fatal({ err: String(e?.stack ?? e) }, 'component failed to start');
  process.exit(1);
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(0));
