import { Hono } from 'hono';
import type { HonoEnv } from './env';
import { weatherRoute } from './routes/weather';

const app = new Hono<HonoEnv>();

app.get('/', (c) =>
  c.json({ ok: true, service: 'plantcare-api', version: '0.0.0' }),
);

app.get('/health', (c) => c.json({ ok: true, ts: Date.now() }));

// No released client uses this Worker's AI routes, and they lack the plant check and the
// approved wording that `pilot.ts` applies. They stay off until they share those controls.
for (const action of ['identify', 'diagnose', 'consult', 'review'])
  app.all('/api/' + action, (c) => c.json({ ok: false, kind: 'error', message: 'service_unavailable' }, 503));

app.route('/api/weather', weatherRoute);

// Endpoints land in:
//   E1 — POST /api/identify   off, see above
//   E1 — POST /api/diagnose   off, see above
//   E1 — POST /api/consult   off, see above
//   E1 — POST /api/review   off, see above
//   E6 — GET  /api/weather    ✓

export default app;
