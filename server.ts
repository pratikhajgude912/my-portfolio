import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createJobAssistantRouter } from './server/routes.ts';
import { refreshSchedulerTimer } from './server/scheduler.ts';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const ROOT_DIR = process.cwd();
const DIST_DIR = path.join(ROOT_DIR, 'dist');

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));

  app.use('/api/job-assistant', createJobAssistantRouter());

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });

    // Private dashboard route served separately without modifying the public portfolio
    app.get(/^\/job-assistant(\/.*)?$/, async (req, res, next) => {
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

    app.get('/', async (req, res, next) => {
      try {
        const template = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
        const html = await vite.transformIndexHtml(req.originalUrl, template);
        res.status(200).setHeader('Content-Type', 'text/html').end(html);
      } catch (err) {
        next(err);
      }
    });
  } else {
    app.get(/^\/job-assistant(\/.*)?$/, (_req, res) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(path.join(DIST_DIR, 'job-assistant.html'));
    });

    app.use(express.static(DIST_DIR, { index: false }));
    app.use(express.static(ROOT_DIR, { index: false }));

    app.get('/', (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  }

  refreshSchedulerTimer();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PRARTS server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
