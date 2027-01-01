import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from './env';
import { MAX_GARDEN_BODY, restoreGarden } from './garden';
import { callGemini, callPilotVision, GEMINI_MODELS } from './llm/openrouter';
import { approveNextCheck, carePrompt, onlyFromRecords, readCare } from './llm/care';
import {
  approveDiagnose,
  approveIdentify,
  PILOT_PROMPT_DIAGNOSE,
  PILOT_PROMPT_IDENTIFY,
  readRelevance,
} from './llm/plantOnly';
import { parseDiagnose, parseIdentify } from './llm/router';
import { safeJsonParse } from './llm/safe-json';
import { parseImageUpload } from './routes/_imageUpload';
import { weatherRoute } from './routes/weather';
import { hasSession, isPublicFile, sameText, signIn, signInPage, wantsPage } from './pilotSignIn';

export { Garden } from './garden';
export { PilotLimits } from './pilotLimits';
export type PilotEnv = Env & {
  PILOT_PASSWORD: string;
  GOOGLE_API_KEY?: string;
  PILOT_LIMITS: DurableObjectNamespace;
  GARDEN: DurableObjectNamespace;
  ASSETS: Fetcher;
};
const app = new Hono<{ Bindings: PilotEnv }>();
const error = (message: string) => ({ ok: false, kind: 'error', message });
const noService = () => Response.json(error('service_unconfigured'), { status: 503 });

async function authorize(req: Request, password: string | undefined): Promise<Response | null> {
  const url = new URL(req.url);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    (!local && url.protocol !== 'https:') ||
    !password ||
    !/^[!-~]{20,128}$/.test(password) ||
    (!local && password.startsWith('local-only-'))
  )
    return noService();

  if (isPublicFile(req)) return null;
  // This request brings the password with it.
  if (req.method === 'POST' && url.pathname === '/signin') return null;
  if (sameText(req.headers.get('Authorization') ?? '', 'Basic ' + btoa('garden:' + password))) return null;
  if (await hasSession(req, password)) return null;
  if (wantsPage(req)) return signInPage();
  // Browsers send Sec-Fetch-Mode. Only scripts get a password challenge.
  const headers: HeadersInit = req.headers.has('Sec-Fetch-Mode')
    ? {}
    : { 'WWW-Authenticate': 'Basic realm="PlantCare"' };
  return Response.json(error('unauthorized'), { status: 401, headers });
}

// The web client gives up at 30 seconds.
const TOTAL_MS = 28_000;
// Free OpenRouter models share capacity, so they are often busy (429) or briefly
// down (503). They say so within a second, and the next try often works.
const RETRY_WAITS_MS = [300, 900];
async function askFreeModels(args: Parameters<typeof callPilotVision>[0], googleKey?: string) {
  const deadline = Date.now() + TOTAL_MS;
  if (googleKey && googleKey !== 'disabled')
    for (const model of GEMINI_MODELS) {
      const result = await callGemini({ ...args, apiKey: googleKey }, model);
      if (result.ok || result.reason === 'aborted') return { result, busy: false };
    }
  for (let attempt = 0; ; attempt++) {
    const result = await callPilotVision(args, deadline - Date.now());
    const busy = !result.ok && (result.status === 429 || result.status === 503);
    if (!busy || attempt === RETRY_WAITS_MS.length || deadline - Date.now() < 10_000)
      return { result, busy };
    await new Promise((resolve) => setTimeout(resolve, RETRY_WAITS_MS[attempt]));
  }
}

// Some free models answer 0.92 instead of 92. The shared parsers would round
// that to 1, and the pilot has no paid retry to recover. A bare 1 stays 1%.
function scaleConfidence(content: string): string {
  const parsed = safeJsonParse<Record<string, unknown>>(content);
  const confidence = parsed?.confidence;
  if (typeof confidence !== 'number' || confidence <= 0 || confidence >= 1) return content;
  return JSON.stringify({ ...parsed, confidence: confidence * 100 });
}

app.use('*', async (c, next) => {
  const denied = await authorize(c.req.raw, c.env.PILOT_PASSWORD);
  if (denied) c.res = denied;
  else await next();
  c.header('Cache-Control', 'private, no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Permissions-Policy', 'geolocation=(self)');
  c.header(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' blob: data:",
      "connect-src 'self' https://api.zippopotam.us https://geocoding-api.open-meteo.com",
    ].join('; '),
  );
});

// The service worker answers `/` from its cache, so it cannot show the sign-in
// page. This uncached path runs the check above, then returns to the app.
app.get('/signin', (c) => c.redirect('/'));
app.post(
  '/signin',
  bodyLimit({ maxSize: 4096, onError: (c) => c.json(error('form_too_large'), 413) }),
  (c) => signIn(c, c.env.PILOT_PASSWORD),
);
app.get('/health', (c) => c.json({ ok: true, service: 'plantcare-web' }));

app.use('/api/*', async (c, next) => {
  const isVision = c.req.path === '/api/identify' || c.req.path === '/api/diagnose';
  const isGarden = /^\/api\/garden(\/|$)/.test(c.req.path);
  if (!isVision && !isGarden && c.req.path !== '/api/weather') return c.notFound();
  // The garden checks its own methods.
  if (!isGarden && c.req.method !== (isVision ? 'POST' : 'GET')) return c.json(error('invalid_method'), 405);
  const origin = c.req.header('Origin');
  if (
    (origin !== undefined && origin !== new URL(c.req.url).origin) ||
    c.req.header('Sec-Fetch-Site') === 'cross-site'
  )
    return c.json(error('forbidden'), 403);

  const ns = c.env.PILOT_LIMITS;
  if (!ns) return noService();
  const stub = ns.get(ns.idFromName('garden'));
  const reserved = await stub.fetch('https://counter/' + (isVision ? 'vision' : isGarden ? 'garden' : 'weather'));
  if (reserved.status === 429) {
    const retry = Number(reserved.headers.get('Retry-After')) || 60;
    c.header('Retry-After', String(retry));
    return c.json({ ok: false, kind: 'rate_limited', retry_after_seconds: retry }, 429);
  }
  if (reserved.status !== 204) return noService();
  await next();
});

app.route('/api/weather', weatherRoute);
// For the owner's own use from a terminal. See PILOT.md. A signed-in page can't ask for this.
app.post('/api/garden/restore', bodyLimit({ maxSize: 1024, onError: (c) => c.json(error('too_large'), 413) }), async (c) => {
  if (c.req.header('Sec-Fetch-Mode')) return c.json(error('forbidden'), 403);
  const ns = c.env.GARDEN;
  if (!ns) return noService();
  const body = (await c.req.json().catch(() => null)) as { to?: unknown } | null;
  const res = await restoreGarden(() => ns.get(ns.idFromName('garden')), body?.to);
  return new Response(res.body, res);
});
app.all(
  '/api/garden/*',
  bodyLimit({ maxSize: MAX_GARDEN_BODY, onError: (c) => c.json(error('too_large'), 413) }),
  async (c) => {
    const ns = c.env.GARDEN;
    if (!ns) return noService();
    // No browser credentials go along. The body is passed on unread, to stay within the free plan's processing time.
    const res = await ns.get(ns.idFromName('garden')).fetch(
      new Request(c.req.url, { method: c.req.method, body: c.req.raw.body }),
    );
    return new Response(res.body, res);
  },
);
// Bound the whole multipart envelope even when Content-Length is absent.
// The shared parser separately rejects images above 8 MiB.
app.post(
  '/api/:action',
  bodyLimit({
    maxSize: 9 * 1024 * 1024,
    onError: (c) => c.json(error('upload_too_large'), 413),
  }),
  async (c) => {
    const apiKey = c.env.OPENROUTER_API_KEY;
    if (!apiKey || apiKey === 'disabled') return noService();
    const identify = c.req.param('action') === 'identify';
    const parsed = await parseImageUpload(c, identify ? undefined : 'care');
    if (!parsed.ok) return parsed.response;
    const { extra } = parsed.upload;
    const care = extra === undefined ? undefined : readCare(extra);
    if (care === null) return c.json(error('invalid_care'), 400);
    // Deliberately go straight to the free transport and shared parsers.
    // The native escalation router is never part of this request path.
    const { result, busy } = await askFreeModels(
      {
        kind: 'vision',
        apiKey,
        imageDataUrl: parsed.upload.imageDataUrl,
        signal: c.req.raw.signal,
        systemPrompt: identify ? PILOT_PROMPT_IDENTIFY : PILOT_PROMPT_DIAGNOSE + (care ? carePrompt(care) : ''),
      },
      c.env.GOOGLE_API_KEY,
    );
    if (!result.ok) {
      if (result.reason === 'timeout') return c.json(error('upstream_timeout'), 504);
      if (busy) return c.json(error('provider_busy'), 503);
      return c.json(error('upstream_unavailable'), 502);
    }
    const isPlant = readRelevance(result.content);
    if (isPlant === null) return c.json(error('invalid_response'), 502);
    if (result.model && /^[\w./:-]{1,160}$/.test(result.model)) c.header('X-Vision-Model', result.model);
    if (!isPlant) return c.json({ ok: false, kind: 'rejected_off_topic', message: 'not_a_plant' });
    const content = scaleConfidence(result.content);
    const parsedAnswer = identify ? parseIdentify(content) : parseDiagnose(content);
    if (!parsedAnswer) return c.json(error('invalid_response'), 502);
    let data = 'species_slug' in parsedAnswer ? approveIdentify(parsedAnswer) : approveDiagnose(parsedAnswer);
    if (care && 'disease_slug' in data && onlyFromRecords(data.disease_slug, content))
      data = approveDiagnose({ ...data, disease_slug: 'unknown' });
    const nextCheck =
      care && 'disease_slug' in data
        ? approveNextCheck(data.disease_slug, data.confidence, content)
        : undefined;
    return c.json({
      ok: true,
      kind: 'success',
      data: { ...data, ...(nextCheck !== undefined && { next_soil_check_days: nextCheck }), source: 'free', latency_ms: result.latency_ms },
    });
  },
);

app.get('*', async (c) => {
  // No browser credentials cross the assets boundary.
  const request = new Request(c.req.raw);
  request.headers.delete('Authorization');
  request.headers.delete('Cookie');
  const res = await c.env.ASSETS.fetch(request);
  return new Response(res.body, res);
});
app.onError(() => noService());

export default app;
