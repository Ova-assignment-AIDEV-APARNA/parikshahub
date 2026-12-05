import express from 'express';
import { randomUUID } from 'node:crypto';
import { config } from '../platform/config.js';
import { signPayload, departmentSecret } from '../platform/auth.js';
import { log } from '../platform/trace.js';
import { traceMiddleware, callService } from '../platform/runtime.js';
import { encodeSheet, encodeBatch, sha256, rng } from '../domain/sheetFormat.js';
import { simulatedResponses } from '../domain/demo.js';

// Simulators for everything outside the platform: payment gateway, SMS
// vendor, WhatsApp vendor, department endpoints and scanning hubs. Each has
// switches (POST /faults) to inject the failures described in the brief.
// State is in memory: restarting the simulator is "a new day at the vendor".

const faults = {
  gateway: { createTimeoutMs: 0, payResponseTimeoutMs: 0, callbacks: 1, lateCallbackMs: 0, statusPendingCount: 0, dropCallbacks: false },
  sms: { dropRate: 0.02, ratePerSec: config.smsRatePerSec, dlrDelayMs: 300, down: false, seed: 1 },
  wa: { dropRate: 0, ratePerSec: 1000, receiptDelayMs: 3000, down: false },
  dept: { down: {} as Record<string, boolean> },
};
const defaults = JSON.parse(JSON.stringify(faults));

// ------------------------------- gateway ----------------------------------
interface Order { orderId: string; amount: number; ref: string; callbackUrl: string; status: 'created' | 'captured' | 'failed'; txnId?: string; statusQueriesSinceCapture: number }
const orders = new Map<string, Order>();
const refunds = new Map<string, { refundId: string; txnId: string; amount: number }>();

async function sendGatewayCallback(o: Order) {
  const body = JSON.stringify({ orderId: o.orderId, status: o.status === 'captured' ? 'success' : o.status, txnId: o.txnId, amount: o.amount });
  const ts = String(Date.now());
  try {
    await fetch(o.callbackUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gw-timestamp': ts, 'x-gw-signature': signPayload(config.gatewayCallbackSecret, ts, body) },
      body,
    });
  } catch (e) {
    log.warn({ err: String(e), orderId: o.orderId }, 'gateway callback failed');
  }
}

// --------------------------------- sms / wa -------------------------------
interface Msg { clientMsgId: string; to: string; body: string; vendorMsgId: string; delivered: boolean; submissions: number }
const vendors = {
  sms: { msgs: new Map<string, Msg>(), windowSec: 0, inWindow: 0, rejected429: 0, dropped: 0 },
  wa: { msgs: new Map<string, Msg>(), windowSec: 0, inWindow: 0, rejected429: 0, dropped: 0 },
};
let smsRand = rng(1);

function vendorSend(kind: 'sms' | 'wa') {
  return async (req: express.Request, res: express.Response) => {
    const f = kind === 'sms' ? faults.sms : faults.wa;
    const v = vendors[kind];
    if (f.down) return void res.status(503).json({ error: 'vendor down' });
    const sec = Math.floor(Date.now() / 1000);
    if (sec !== v.windowSec) {
      v.windowSec = sec;
      v.inWindow = 0;
    }
    if (++v.inWindow > f.ratePerSec) {
      v.rejected429++;
      return void res.status(429).json({ error: 'rate limited' });
    }
    const { clientMsgId, to, body, callbackUrl } = req.body;
    const existing = v.msgs.get(clientMsgId);
    if (existing) {
      // Vendor-side idempotency on clientMsgId: no second delivery.
      existing.submissions++;
      return void res.json({ vendorMsgId: existing.vendorMsgId, duplicate: true });
    }
    const m: Msg = { clientMsgId, to, body, vendorMsgId: randomUUID(), delivered: false, submissions: 1 };
    v.msgs.set(clientMsgId, m);
    const drop = smsRand() < f.dropRate;
    if (drop) {
      v.dropped++; // silently: 200 OK, never delivered, no receipt
    } else {
      m.delivered = true;
      const delay = kind === 'sms' ? faults.sms.dlrDelayMs : faults.wa.receiptDelayMs;
      setTimeout(() => {
        fetch(callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientMsgId, vendorMsgId: m.vendorMsgId, status: 'delivered' }) }).catch(() => {});
      }, delay).unref();
    }
    res.json({ vendorMsgId: m.vendorMsgId });
  };
}

// ------------------------------- departments ------------------------------
const deptReceived = new Map<string, { ids: Map<string, number>; events: any[]; rejected: number }>();

// ---------------------------------- hubs ----------------------------------
interface Batch { hubId: string; batchId: string; data: Buffer; chunkSize: number; uploadId?: string }
const batches = new Map<string, Batch>();

async function hubUpload(b: Batch, opts: { breakAfterChunks?: number }) {
  const S = config.urls.scanning;
  const tok = { token: process.env.HUB_TOKEN };
  const chunks = Math.ceil(b.data.length / b.chunkSize);
  const init = await callService(`${S}/uploads`, {
    ...tok,
    body: { hubId: b.hubId, batchId: b.batchId, totalBytes: b.data.length, chunkSize: b.chunkSize, sha256: sha256(b.data) },
  });
  if (!init.ok) throw new Error(`upload init failed ${init.status} ${JSON.stringify(init.json)}`);
  b.uploadId = init.json.uploadId;
  if (init.json.status === 'complete' || init.json.status === 'ingested') return { uploadId: b.uploadId, status: init.json.status, sent: 0, duplicate: true };
  const have = new Set<number>(init.json.receivedChunks ?? []);
  let sent = 0;
  for (let i = 0; i < chunks; i++) {
    if (have.has(i)) continue;
    if (opts.breakAfterChunks !== undefined && sent >= opts.breakAfterChunks) return { uploadId: b.uploadId, status: 'broken', sent, totalChunks: chunks };
    const part = b.data.subarray(i * b.chunkSize, (i + 1) * b.chunkSize);
    const r = await fetch(`${S}/uploads/${b.uploadId}/chunks/${i}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha256(part), authorization: `Bearer ${process.env.HUB_TOKEN}` },
      body: new Uint8Array(part),
    });
    if (!r.ok) throw new Error(`chunk ${i} failed: ${r.status}`);
    sent++;
  }
  const done = await callService(`${S}/uploads/${b.uploadId}/complete`, { ...tok, method: 'POST', body: {} });
  if (!done.ok) throw new Error(`complete failed ${done.status} ${JSON.stringify(done.json)}`);
  return { uploadId: b.uploadId, status: done.json.status, sent, totalChunks: chunks };
}

export async function startSimulators() {
  const { issueToken } = await import('../platform/auth.js');
  process.env.HUB_TOKEN ??= issueToken('HUB01', 'hub', 3600 * 24 * 30);
  const app = express();
  app.use(traceMiddleware);
  app.use(express.json({ limit: '50mb', verify: (req: any, _res, buf) => (req.rawBody = buf.toString()) }));

  app.get('/health', (_q, r) => void r.json({ ok: true }));
  app.get('/faults', (_q, r) => void r.json(faults));
  app.post('/faults', (req, res) => {
    for (const k of Object.keys(req.body) as (keyof typeof faults)[]) Object.assign(faults[k], req.body[k]);
    if (req.body.sms?.seed !== undefined) smsRand = rng(Number(req.body.sms.seed));
    res.json(faults);
  });
  app.post('/reset', (_q, res) => {
    Object.assign(faults, JSON.parse(JSON.stringify(defaults)));
    faults.dept.down = {};
    smsRand = rng(1);
    orders.clear();
    refunds.clear();
    for (const v of Object.values(vendors)) Object.assign(v, { msgs: new Map(), windowSec: 0, inWindow: 0, rejected429: 0, dropped: 0 });
    deptReceived.clear();
    batches.clear();
    res.json({ ok: true });
  });

  // ---- payment gateway ----
  app.post('/gw/orders', async (req, res) => {
    if (faults.gateway.createTimeoutMs) await new Promise((r) => setTimeout(r, faults.gateway.createTimeoutMs));
    const { orderId, amount, ref, callbackUrl } = req.body;
    if (!orders.has(orderId)) orders.set(orderId, { orderId, amount, ref, callbackUrl, status: 'created', statusQueriesSinceCapture: 0 });
    res.status(201).json({ orderId });
  });
  // The customer pays. The gateway captures AT MOST ONCE per order id.
  app.post('/gw/orders/:id/pay', async (req, res) => {
    const o = orders.get(req.params.id);
    if (!o) return void res.status(404).json({ error: 'no such order' });
    if (o.status === 'created') {
      o.status = 'captured';
      o.txnId = `TXN-${o.orderId}`;
      o.statusQueriesSinceCapture = 0;
      const g = faults.gateway;
      if (!g.dropCallbacks) {
        // First callback(s) promptly, last one late if configured.
        for (let i = 0; i < g.callbacks; i++) {
          const late = i === g.callbacks - 1 && g.lateCallbackMs > 0;
          setTimeout(() => sendGatewayCallback(o), late ? g.lateCallbackMs : 50 + i * 50).unref();
        }
      }
    }
    if (faults.gateway.payResponseTimeoutMs) {
      // The customer's browser times out; the money is already captured.
      await new Promise((r) => setTimeout(r, faults.gateway.payResponseTimeoutMs));
      return void res.status(504).json({ error: 'gateway timeout' });
    }
    res.json({ orderId: o.orderId, status: o.status, txnId: o.txnId });
  });
  app.post('/gw/orders/:id/fail', (req, res) => {
    const o = orders.get(req.params.id);
    if (o && o.status === 'created') o.status = 'failed';
    res.json({ status: o?.status });
  });
  app.get('/gw/orders/:id', (req, res) => {
    const o = orders.get(req.params.id);
    if (!o) return void res.status(404).json({ error: 'no such order' });
    // Fault: status API lags the callback ("the two do not always agree").
    if (o.status === 'captured' && o.statusQueriesSinceCapture++ < faults.gateway.statusPendingCount) return void res.json({ orderId: o.orderId, status: 'pending' });
    res.json({ orderId: o.orderId, status: o.status, txnId: o.txnId, amount: o.amount });
  });
  app.post('/gw/refunds', (req, res) => {
    const { idempotencyKey, txnId, amount } = req.body;
    const cap = [...orders.values()].find((o) => o.txnId === txnId);
    if (!cap) return void res.status(404).json({ error: 'unknown txn' });
    if (!refunds.has(idempotencyKey)) refunds.set(idempotencyKey, { refundId: `RF-${idempotencyKey}`, txnId, amount });
    res.json(refunds.get(idempotencyKey));
  });
  // The bank's view of money: what was actually captured and refunded.
  app.get('/gw/ledger', (_q, res) => {
    res.json({
      captures: [...orders.values()].filter((o) => o.status === 'captured').map((o) => ({ orderId: o.orderId, ref: o.ref, txnId: o.txnId, amount: o.amount })),
      refunds: [...refunds.entries()].map(([k, v]) => ({ idempotencyKey: k, ...v })),
    });
  });

  // ---- SMS + WhatsApp vendors ----
  app.post('/sms/send', vendorSend('sms'));
  app.post('/wa/send', vendorSend('wa'));
  app.get('/vendors/stats', (_q, res) => {
    const out: any = {};
    for (const [k, v] of Object.entries(vendors)) {
      const msgs = [...v.msgs.values()];
      out[k] = {
        accepted: msgs.length,
        delivered: msgs.filter((m) => m.delivered).length,
        dropped: v.dropped,
        rejected429: v.rejected429,
        resubmissions: msgs.reduce((s, m) => s + m.submissions - 1, 0),
      };
    }
    res.json(out);
  });
  // Deliveries per recipient per notification key (key = clientMsgId minus ":<channel>").
  app.get('/vendors/deliveries', (_q, res) => {
    const out: Record<string, { sms: number; wa: number }> = {};
    for (const [k, v] of Object.entries(vendors) as ['sms' | 'wa', (typeof vendors)['sms']][])
      for (const m of v.msgs.values()) {
        if (!m.delivered) continue;
        const key = m.clientMsgId.replace(/:(sms|whatsapp)$/, '');
        out[key] ??= { sms: 0, wa: 0 };
        out[key][k]++;
      }
    res.json(out);
  });

  // ---- department endpoints ----
  app.post('/dept/:id/hook', (req, res) => {
    const id = String(req.params.id);
    const rec = deptReceived.get(id) ?? { ids: new Map<string, number>(), events: [] as any[], rejected: 0 };
    deptReceived.set(id, rec);
    if (faults.dept.down[id]) return void res.status(503).json({ error: 'department server down' });
    const ts = req.header('x-ph-timestamp') ?? '';
    const body: string = (req as any).rawBody ?? '';
    if (signPayload(departmentSecret(id), ts, body) !== req.header('x-ph-signature')) {
      rec.rejected++;
      return void res.status(401).json({ error: 'bad signature' });
    }
    const ev = JSON.parse(body);
    rec.ids.set(ev.deliveryId, (rec.ids.get(ev.deliveryId) ?? 0) + 1);
    rec.events.push(ev);
    res.json({ ok: true });
  });
  app.get('/dept/:id/received', (req, res) => {
    const rec = deptReceived.get(String(req.params.id));
    res.json({ count: rec?.events.length ?? 0, unique: rec?.ids.size ?? 0, rejected: rec?.rejected ?? 0, events: rec?.events ?? [] });
  });

  // ---- scanning hubs ----
  // Generate a batch of answer sheets for the given candidates and upload it.
  app.post('/hub/send', async (req, res) => {
    const { hubId = 'HUB01', batchId, candidates = [], seed = 1, unreadable = 0, corrupt = 0, chunkSize = 64 * 1024, breakAfterChunks, serialPrefix = '' } = req.body;
    const k = `${hubId}|${batchId}`;
    let b = batches.get(k);
    if (!b) {
      const r = rng(Number(seed) * 13 + candidates.length);
      const sheets = candidates.map((c: any, i: number) => {
        let bubbles = simulatedResponses(c.applicantId, c.shift, Number(seed));
        if (i < unreadable) bubbles = bubbles.slice(0, 10) + '?' + bubbles.slice(11);
        const buf = encodeSheet({ serial: c.serial ?? `${serialPrefix}SR-${c.applicantId}-${c.shift}`, applicantId: c.applicantId, shift: c.shift, centreId: c.centreId, bubbles }, 1024, Math.floor(r() * 255));
        if (i >= unreadable && i < unreadable + corrupt) buf[buf.length - 40] ^= 0xff; // flip a byte
        return buf;
      });
      b = { hubId, batchId, data: encodeBatch(sheets), chunkSize };
      batches.set(k, b);
    }
    try {
      res.json(await hubUpload(b, { breakAfterChunks }));
    } catch (e: any) {
      res.status(502).json({ error: String(e.message) });
    }
  });
  // Resume (or re-send) a previously generated batch: only missing chunks go over the wire.
  app.post('/hub/resume', async (req, res) => {
    const b = batches.get(`${req.body.hubId ?? 'HUB01'}|${req.body.batchId}`);
    if (!b) return void res.status(404).json({ error: 'unknown batch' });
    try {
      res.json(await hubUpload(b, {}));
    } catch (e: any) {
      res.status(502).json({ error: String(e.message) });
    }
  });

  app.listen(config.ports.simulators, () => log.info({ port: config.ports.simulators }, 'simulators listening'));
}
