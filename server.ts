import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { createAnalyticsRouter, createTelemetryMiddleware } from './server/analytics.ts';
import { createJobAssistantRouter } from './server/routes.ts';
import { pageRateLimiter } from './server/rate-limit.ts';
import { closePool } from './src/db/index.ts';

function isValidPdfFile(filePath: string): { valid: boolean; size: number } {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 64) {
      return { valid: false, size: 0 };
    }
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(5);
    fs.readSync(fd, header, 0, 5, 0);
    if (header.toString('ascii') !== '%PDF-') {
      return { valid: false, size: stat.size };
    }
    const tailLen = Math.min(1024, stat.size);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
    if (!tail.includes(Buffer.from('%%EOF', 'ascii'))) {
      return { valid: false, size: stat.size };
    }
    return { valid: true, size: stat.size };
  } catch {
    return { valid: false, size: 0 };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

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

  // Explicit resume PDF download route for consistent MIME, attachment, and cache-free delivery
  app.get('/Pratik_Hajgude_Resume.pdf', pageRateLimiter, (_req, res) => {
    const candidates = IS_PROD
      ? [
          path.join(DIST_DIR, 'Pratik_Hajgude_Resume.pdf'),
          path.join(ROOT_DIR, 'public', 'Pratik_Hajgude_Resume.pdf'),
          path.join(ROOT_DIR, 'Pratik_Hajgude_Resume.pdf'),
        ]
      : [
          path.join(ROOT_DIR, 'public', 'Pratik_Hajgude_Resume.pdf'),
          path.join(ROOT_DIR, 'Pratik_Hajgude_Resume.pdf'),
          path.join(DIST_DIR, 'Pratik_Hajgude_Resume.pdf'),
        ];
    const pdfPath = candidates.find((p) => fs.existsSync(p));
    if (!pdfPath) {
      res.status(404).type('text/plain').send('Resume PDF not found.');
      return;
    }
    const check = isValidPdfFile(pdfPath);
    if (!check.valid) {
      console.error('Resume PDF integrity check failed for:', path.basename(pdfPath), 'size:', check.size);
      res.status(500).type('text/plain').send('Resume PDF is currently unavailable or incomplete.');
      return;
    }
    res.sendFile(
      pdfPath,
      {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="Pratik_Hajgude_Resume.pdf"',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Pragma': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        },
      },
      (err) => {
        if (err && !res.headersSent) {
          res.status(500).type('text/plain').send('Failed to send resume PDF.');
        }
      },
    );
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

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`PRARTS server listening on http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down gracefully...`);
    const forceTimer = setTimeout(() => {
      process.exit(1);
    }, 10000);
    forceTimer.unref();
    server.close(() => {
      void closePool().finally(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      });
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
