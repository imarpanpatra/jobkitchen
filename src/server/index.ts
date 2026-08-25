/**
 * One Cloud Run service serving both the API and the built SPA.
 *
 * The track's reference stack lists a "Cloud Run frontend" and a "Cloud Run
 * API" as two services. This is one, deliberately: a second always-on service
 * doubles the idle footprint and adds a CORS surface, for a static bundle that
 * Express can serve from memory. The show scores a round on cost-to-scale, and
 * the cheapest request is the one that never crossed a network boundary.
 */

import express from 'express';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { api, internal } from './routes/api.js';

const app = express();

// Cloud Run terminates TLS at the edge; trust its forwarded headers so
// req.protocol and rate-limit keys reflect the real client.
app.set('trust proxy', true);
app.disable('x-powered-by');

// The evaluation datasets are the largest bodies this service sees. 8 MB is
// generous for tens of thousands of rows and small enough to refuse a mistake.
app.use(express.json({ limit: process.env.MAX_BODY ?? '8mb' }));

app.use('/api', api);
app.use('/internal', internal);

// Static assets, then the SPA fallback. The API is mounted first so a route
// typo returns 404 JSON rather than silently serving index.html.
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../web');

app.use(
  express.static(webRoot, {
    index: false,
    setHeaders(res, filePath) {
      // Hashed bundles are immutable; index.html must never be.
      if (/\.[0-9a-f]{8,}\.(js|css|woff2?)$/.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }),
);

app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/internal')) {
    res.status(404).json({ error: 'not_found', message: `no route for ${req.method} ${req.path}` });
    return;
  }
  res.sendFile(path.join(webRoot, 'index.html'));
});

const port = Number(process.env.PORT ?? 8080);

app.listen(port, () => {
  console.log(
    JSON.stringify({
      severity: 'NOTICE',
      message: `jobkitchen listening on ${port}`,
      project: process.env.GOOGLE_CLOUD_PROJECT ?? null,
      region: process.env.GOOGLE_CLOUD_LOCATION ?? 'us-central1',
    }),
  );
});
