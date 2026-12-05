import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { config } from './platform/config.js';
import { log } from './platform/trace.js';
import { traceMiddleware } from './platform/runtime.js';

// Edge gateway: the single public entry point. Serves the React UI and
// forwards /api/<service>/... to each service, adding a trace ID if absent.
// It holds no state and does no auth itself (services verify tokens).

export async function startGateway() {
  const app = express();
  app.disable('x-powered-by');
  app.use(traceMiddleware);
  const proxy = (target: string) =>
    createProxyMiddleware({
      target,
      changeOrigin: true,
      proxyTimeout: 15_000,
      on: {
        proxyReq: (proxyReq, req) => {
          const id = (req as any).headers['x-trace-id'] ?? (req as any).res?.getHeader?.('x-trace-id');
          if (id) proxyReq.setHeader('x-trace-id', String(id));
        },
        error: (err, _req, res: any) => {
          log.warn({ err: String(err) }, 'upstream error');
          if (res.writeHead && !res.headersSent) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'service unavailable', retry: true }));
          }
        },
      },
    });
  app.use('/api/auth', proxy(`${config.urls.registration}/auth`));
  for (const [name, url] of Object.entries(config.urls)) app.use(`/api/${name}`, proxy(url));
  // Public QR targets
  app.use('/verify/card', proxy(`${config.urls.allocation}/verify/card`));
  app.use('/verify/selection', proxy(`${config.urls.results}/verify/selection`));
  app.get('/healthz', (_q, r) => void r.json({ ok: true }));

  const dist = path.join(process.cwd(), 'web', 'dist');
  if (fs.existsSync(dist)) {
    app.use(express.static(dist, { maxAge: '1h', index: false }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }
  app.listen(config.ports.gateway, () => log.info({ port: config.ports.gateway }, 'gateway listening'));
}
