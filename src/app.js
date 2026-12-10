import path from 'node:path';
import express from 'express';
import { BASE_DIR } from './config.js';
import { HttpError } from './errors.js';
import { buildApiRouter } from './routes.js';
import { newUuid } from './utils.js';

export function createApp(db, { log = console, readiness = { ready: true } } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // While migrations run at start-up the app already listens (hosting requires listen() within seconds).
  app.use((req, res, next) => {
    if (readiness.ready) return next();
    if (readiness.error) return res.status(503).json({ status: 'error', detail: 'MIS failed to start; see server log' });
    return res.status(503).set('Retry-After', '5').json({ status: 'starting', detail: 'The MIS is starting up, try again in a few seconds' });
  });

  app.use((req, res, next) => {
    req.correlationId = req.get('X-Correlation-Id') || newUuid();
    res.set({
      'X-Correlation-Id': req.correlationId,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  app.get('/health', async (_req, res) => {
    try {
      await db.get('SELECT 1 AS ok');
      res.json({ status: 'ok', db: db.dialect });
    } catch (e) {
      res.status(503).json({ status: 'error', error: e.message });
    }
  });

  app.use('/api/v1/mis', buildApiRouter(db));
  app.use('/api', (_req, res) => res.status(404).json({ detail: 'Not found' }));

  const pub = path.join(BASE_DIR, 'public');
  app.use(express.static(pub, { index: 'index.html', maxAge: '5m' }));
  app.get('*', (_req, res) => res.sendFile(path.join(pub, 'index.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ detail: err.detail });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ detail: 'Invalid JSON body' });
    if (err.type === 'entity.too.large') return res.status(413).json({ detail: 'Request body too large' });
    const code = String(err.code || '');
    if (code.includes('CONSTRAINT') || code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ detail: 'Conflict with existing data (duplicate or invalid reference)', correlation_id: req.correlationId });
    }
    log.error(`[${req.correlationId}] ${req.method} ${req.originalUrl}:`, err);
    return res.status(500).json({ detail: 'Internal server error', correlation_id: req.correlationId });
  });
  return app;
}
