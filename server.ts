import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { createAnalyticsRouter, createTelemetryMiddleware } from './server/analytics.ts';
import { createJobAssistantRouter } from './server/routes.ts';
import { pageRateLimiter } from './server/rate-limit.ts';

const PORT = Number(process.env['PORT'] || 3000);
const IS_PROD = process.env['NODE_ENV'] === 'production';
const ROOT_DIR = process.cwd();
const DIST_DIR = path.join(ROOT_DIR, 'dist');

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  // Non-blocking HTTP status & latency monitoring across all routes
  app.use(createTelemetryMiddleware());

  // Strict 16KB body limit for public analytics ingestion before the 5MB webhook parser
  app.use('/api/analytics', express.json({ limit: '16kb' }), createAnalyticsRouter());

  app.use(express.json({ limit: '5mb' }));

  app.use('/api/job-assistant', createJobAssistantRouter());

  // Catch-all 404 for unknown API endpoints so API failures are cleanly logged & never return HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });

    // Private dashboard route served separately without modifying the public portfolio
    app.get(/^\/job-assistant(\/.*)?$/, pageRateLimiter, async (req, res, next) => {
      try {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
        res.setHeader('Cache-Control', 'no-store');
        const template = fs.readFileSync(path.join(ROOT_DIR, 'job-assistant.html'), 'utf8');
        const html = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).setHeader('Content-Type', 'text/html').end(html);
      } catch (err) {
        next(err);
      }
    });

    // Serve Vite asset pipeline and root static files (public portfolio stays untouched)
    app.use(vite.middlewares);

    app.get('/', pageRateLimiter, async (req, res, next) => {
      try {
        const template = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
        const html = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).setHeader('Content-Type', 'text/html').end(html);
      } catch (err) {
        next(err);
      }
    });
  } else {
    app.get(/^\/job-assistant(\/.*)?$/, pageRateLimiter, (_req, res) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(path.join(DIST_DIR, 'job-assistant.html'));
    });

    app.use(express.static(DIST_DIR, { index: false }));

    app.get('/', pageRateLimiter, (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  }

  // Final 404 handler (records real missing URL hits cleanly in telemetry)
  app.use((req, res) => {
    if (req.accepts('json') && !req.accepts('html')) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    res.status(404).type('text/plain').send('404 Not Found');
  });

  // Safe global error handler (never leaks stack traces or internal details)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof (err as { status?: unknown })?.status === 'number' &&
      (err as { status: number }).status >= 400 &&
      (err as { status: number }).status < 600
        ? (err as { status: number }).status
        : 500;
    console.error('Unhandled HTTP error:', status, req.method, (req.originalUrl || '').split('?')[0]);
    if (res.headersSent) return;
    if (req.path.startsWith('/api/')) {
      res.status(status).json({ error: status === 413 ? 'Payload too large.' : 'Internal server error.' });
      return;
    }
    res.status(status).type('text/plain').send(status === 404 ? '404 Not Found' : 'Something went wrong.');
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PRARTS server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
