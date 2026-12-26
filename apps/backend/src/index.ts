import { Hono, type MiddlewareHandler } from 'hono';
import type { HonoEnv } from './env';
import { identifyRoute } from './routes/identify';
import { diagnoseRoute } from './routes/diagnose';
import { consultRoute } from './routes/consult';
import { reviewRoute } from './routes/review';
import { weatherRoute } from './routes/weather';

const app = new Hono<HonoEnv>();

app.get('/', (c) =>
  c.json({ ok: true, service: 'plantcare-api', version: '0.0.0' }),
);

app.get('/health', (c) => c.json({ ok: true, ts: Date.now() }));

// Consult and review return sentences written by a model, which can't be checked against
// a list. No released client uses them, so they answer 503 before any model call.
const textRoutesOff: MiddlewareHandler<HonoEnv> = async (c, next) => {
  if (c.env.NATIVE_TEXT_AI !== 'enabled')
    return c.json({ ok: false, kind: 'error', message: 'service_unavailable' }, 503);
  await next();
};
app.use('/api/consult', textRoutesOff);
app.use('/api/review', textRoutesOff);

app.route('/api/identify', identifyRoute);
app.route('/api/diagnose', diagnoseRoute);
app.route('/api/consult', consultRoute);
app.route('/api/review', reviewRoute);
app.route('/api/weather', weatherRoute);

// Endpoints land in:
//   E1 — POST /api/identify   ✓
//   E1 — POST /api/diagnose   ✓
//   E1 — POST /api/consult    ✓
//   E1 — POST /api/review     ✓
//   E6 — GET  /api/weather    ✓

export default app;
