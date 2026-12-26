import { Hono } from 'hono';
import type { HonoEnv } from './env';
import { identifyRoute } from './routes/identify';
import { diagnoseRoute } from './routes/diagnose';
import { weatherRoute } from './routes/weather';

const app = new Hono<HonoEnv>();

app.get('/', (c) =>
  c.json({ ok: true, service: 'plantcare-api', version: '0.0.0' }),
);

app.get('/health', (c) => c.json({ ok: true, ts: Date.now() }));

// Consult and review return sentences written by a model, which can't be checked against
// a list. They stay off until they have the same server-side control as photo answers.
for (const path of ['/api/consult', '/api/review'])
  app.all(path, (c) => c.json({ ok: false, kind: 'error', message: 'service_unavailable' }, 503));

app.route('/api/identify', identifyRoute);
app.route('/api/diagnose', diagnoseRoute);
app.route('/api/weather', weatherRoute);

// Endpoints land in:
//   E1 — POST /api/identify   ✓
//   E1 — POST /api/diagnose   ✓
//   E1 — POST /api/consult    off, see above
//   E1 — POST /api/review     off, see above
//   E6 — GET  /api/weather    ✓

export default app;
