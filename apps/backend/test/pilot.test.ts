import { fetchMock } from 'cloudflare:test';
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import app, { PilotLimits, type PilotEnv } from '../src/pilot';

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fetchMock.assertNoPendingInterceptors();
});

const origin = 'https://private.test';
const password = 'x'.repeat(24);
const auth = { Authorization: 'Basic ' + btoa('garden:' + password) };
const imageHeaders = { ...auth, 'X-Device-Id': 'web-pilot', Origin: origin };

function fixtures() {
  const counters = new Map<string, unknown>();
  const tx = {
    get: async (key: string) => counters.get(key),
    put: async (key: string, value: unknown) => counters.set(key, value),
  };
  const limits = new PilotLimits({
    storage: { transaction: (fn: (arg: typeof tx) => Promise<unknown>) => fn(tx) },
  } as unknown as DurableObjectState);
  const reserve = vi.fn((url: string) => limits.fetch(new Request(url)));
  const asset = vi.fn(
    async (req: Request) =>
      new Response('shell', {
        headers: {
          'Cache-Control': 'public',
          'X-Auth-Present': String(req.headers.has('Authorization')),
        },
      }),
  );
  const env = {
    PILOT_PASSWORD: password,
    OPENROUTER_API_KEY: 'test-only',
    PILOT_LIMITS: { idFromName: () => 'garden', get: () => ({ fetch: reserve }) },
    ASSETS: { fetch: asset },
  } as unknown as PilotEnv;
  function request(path: string, headers: Record<string, string> = auth) {
    const init: RequestInit = { headers };
    if (path === '/api/identify' || path === '/api/diagnose' || path === '/api/consult') {
      const body = new FormData();
      body.append(
        'image',
        new File([Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6, 7, 8, 9])], 'fixture.jpg', {
          type: 'image/jpeg',
        }),
      );
      init.body = body;
      init.method = 'POST';
    }
    return app.fetch(new Request(origin + path, init), env);
  }
  return { request, env, reserve, asset };
}

describe('Private web pilot', () => {
  it('rejects unconfigured and invalid credentials before assets, quota or upstream calls', async () => {
    const { request, env, reserve, asset } = fixtures();
    const upstream = vi.spyOn(globalThis, 'fetch');
    for (const path of [
      '/',
      '/sw.js',
      '/health',
      '/api/identify',
      '/api/diagnose',
      '/api/weather?lat=0&lon=0',
    ]) {
      const res = await request(path, {});
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toContain('Basic');
      expect(res.headers.get('Cache-Control')).toContain('no-store');
    }
    expect((await request('/', { Authorization: auth.Authorization.slice(0, -1) + 'Z' })).status).toBe(
      401,
    );
    env.PILOT_PASSWORD = 'local-only-' + crypto.randomUUID();
    expect((await request('/')).status).toBe(503);
    env.PILOT_PASSWORD = '';
    expect((await request('/')).status).toBe(503);
    expect(reserve).not.toHaveBeenCalled();
    expect(asset).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('serves authorized assets and health, strips credentials and sends browser policy', async () => {
    const { request } = fixtures();
    const res = await request('/');
    expect(await res.text()).toBe('shell');
    expect(res.headers.get('X-Auth-Present')).toBe('false');
    expect(res.headers.get('Cache-Control')).toContain('private');
    expect(res.headers.get('Content-Security-Policy')).toContain(
      "connect-src 'self' https://api.zippopotam.us https://geocoding-api.open-meteo.com",
    );
    expect(await (await request('/health')).json()).toMatchObject({ ok: true });
  });

  it('challenges on the sign-in path, then returns to the app', async () => {
    const { request, asset } = fixtures();
    const denied = await request('/signin', {});
    expect(denied.status).toBe(401);
    expect(denied.headers.get('WWW-Authenticate')).toContain('Basic');
    const res = await request('/signin');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/');
    expect(asset).not.toHaveBeenCalled();
  });

  it.each([
    [0.92, 92],
    [1, 1],
    [87, 87],
  ])('reads a model confidence of %s as %s percent', async (given, expected) => {
    const { request } = fixtures();
    const content = JSON.stringify({ is_plant: true, species_slug: 'pothos', confidence: given });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices: [{ message: { content } }] }));
    const res = await request('/api/identify', imageHeaders);
    expect(await res.json()).toMatchObject({ data: { confidence: expected } });
  });

  it('excludes cross-origin calls and native-only endpoints', async () => {
    const { request, reserve } = fixtures();
    expect(
      (await request('/api/diagnose', { ...imageHeaders, Origin: 'https://outside.test' })).status,
    ).toBe(403);
    expect((await request('/api/consult', imageHeaders)).status).toBe(404);
    expect((await request('/api/review')).status).toBe(404);
    expect(reserve).not.toHaveBeenCalled();
  });

  it.each([
    ['identify', { species_slug: 'pothos', species_label: 'Pothos', confidence: 87 }],
    [
      'diagnose',
      {
        disease_slug: 'unknown',
        disease_label: 'Unknown',
        confidence: 0,
        severity: 'low',
        fix_steps: [],
      },
    ],
  ] as const)('uses one free-only call on %s, even for uncertain results', async (action, result) => {
    const { request } = fixtures();
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        model: 'fixture/vision:free',
        choices: [{ message: { content: JSON.stringify({ is_plant: true, ...result }) } }],
      }),
    );
    const res = await request('/api/' + action, imageHeaders);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, data: { ...result, source: 'free' } });
    expect(res.headers.get('X-Vision-Model')).toBe('fixture/vision:free');
    expect(upstream).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(upstream.mock.calls[0][1]?.body));
    expect(body.model).toBeUndefined();
    // OpenRouter rejects more than three.
    expect(body.models.length).toBeLessThanOrEqual(3);
    for (const model of body.models) expect(model).toMatch(/:free$/);
    expect(body).toMatchObject({
      reasoning: { enabled: false },
      provider: {
        allow_fallbacks: false,
        max_price: { prompt: 0, completion: 0, image: 0, request: 0 },
      },
    });
  });

  it('accepts an authorized request through the real Worker fetch API with a mocked provider', async () => {
    const { request } = fixtures();
    fetchMock
      .get('https://openrouter.ai')
      .intercept({ path: '/api/v1/chat/completions', method: 'POST' })
      .reply(200, {
        model: 'fixture/vision:free',
        choices: [
          {
            message: {
              content: JSON.stringify({
                is_plant: true,
                disease_slug: 'healthy',
                confidence: 92,
                severity: 'low',
                fix_steps: [],
              }),
            },
          },
        ],
      });
    const res = await request('/api/diagnose', imageHeaders);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { disease_slug: 'healthy', fix_steps: [] } });
  });

  it('bounds chunked multipart bodies before parsing or sending image data', async () => {
    const { env } = fixtures();
    const upstream = vi.spyOn(globalThis, 'fetch');
    const body = new ReadableStream({
      start(controller) {
        for (let n = 0; n < 10; n++) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    const res = await app.fetch(
      new Request(origin + '/api/identify', {
        method: 'POST',
        body,
        headers: imageHeaders,
      }),
      env,
    );
    expect(res.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('blocks unconfigured keys, bad uploads and unavailable counters before inference', async () => {
    const { request, env, reserve } = fixtures();
    const upstream = vi.spyOn(globalThis, 'fetch');
    expect((await request('/api/identify')).status).toBe(400);
    reserve.mockRejectedValueOnce(new Error('counter down'));
    expect((await request('/api/identify', imageHeaders)).status).toBe(503);
    env.OPENROUTER_API_KEY = '';
    expect((await request('/api/diagnose', imageHeaders)).status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  const skipWaits = () => {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
      real(run, ms && ms > 5000 ? ms : 0)) as typeof setTimeout);
  };

  it.each([
    [429, 503, 'provider_busy', 3],
    [503, 503, 'provider_busy', 3],
    [402, 502, 'upstream_unavailable', 1],
    [400, 502, 'upstream_unavailable', 1],
  ])('reports an upstream %i as %i %s after %i tries', async (upstream, status, message, tries) => {
    skipWaits();
    const { request, reserve } = fixtures();
    const calls = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('', { status: upstream }));
    const res = await request('/api/identify', imageHeaders);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ message });
    expect(calls).toHaveBeenCalledTimes(tries);
    expect(reserve).toHaveBeenCalledTimes(1);
  });

  it('tries again when a free model is briefly busy, and offers the app’s own species names', async () => {
    skipWaits();
    const { request } = fixtures();
    const content = JSON.stringify({ is_plant: true, species_slug: 'zz_plant', species_label: 'ZZ Plant', confidence: 96 });
    const calls = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content } }] }));
    const res = await request('/api/identify', imageHeaders);
    expect(await res.json()).toMatchObject({ ok: true, data: { species_slug: 'zz_plant' } });
    expect(calls).toHaveBeenCalledTimes(2);
    const prompt = JSON.parse(String(calls.mock.calls[0][1]?.body)).messages[0].content;
    expect(prompt).toContain('zz_plant (ZZ Plant)');
    expect(prompt).not.toContain('species_unknown');
  });

  const answer = (model: string) =>
    Response.json({
      model,
      choices: [{ message: { content: JSON.stringify({ is_plant: true, species_slug: 'zz_plant', confidence: 96 }) } }],
    });
  const sent = (call: unknown[]) => {
    const init = call[1] as RequestInit;
    return {
      host: new URL(String(call[0])).host,
      key: new Headers(init.headers).get('Authorization'),
      body: JSON.parse(String(init.body)),
    };
  };

  it('asks Google first when it has a key, without sending that key anywhere else', async () => {
    const { request, env } = fixtures();
    env.GOOGLE_API_KEY = 'google-test-only';
    const calls = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('gemini-fixture'));
    const res = await request('/api/identify', imageHeaders);
    expect(res.headers.get('X-Vision-Model')).toBe('gemini-fixture');
    expect(calls).toHaveBeenCalledTimes(1);
    const { host, key, body } = sent(calls.mock.calls[0]);
    expect(host).toBe('generativelanguage.googleapis.com');
    expect(key).toBe('Bearer google-test-only');
    expect(body.model).toMatch(/flash-lite/);
    // OpenRouter-only fields would be rejected.
    expect(body.provider).toBeUndefined();
  });

  it.each([429, 404, 503])('falls back to the free OpenRouter models when Google answers %i', async (status) => {
    const { request, env } = fixtures();
    env.GOOGLE_API_KEY = 'google-test-only';
    const calls = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status }))
      .mockResolvedValueOnce(new Response('', { status }))
      .mockResolvedValueOnce(answer('fixture/vision:free'));
    const res = await request('/api/identify', imageHeaders);
    expect(await res.json()).toMatchObject({ ok: true, data: { species_slug: 'zz_plant' } });
    const [first, second, third] = calls.mock.calls.map(sent);
    expect(first.body.model).not.toBe(second.body.model);
    expect(third).toMatchObject({
      host: 'openrouter.ai',
      key: 'Bearer test-only',
      body: { provider: { max_price: { prompt: 0, completion: 0, image: 0, request: 0 } } },
    });
  });

  it('never retries on no credit, malformed content or timeout and redacts upstream errors', async () => {
    const { request } = fixtures();
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('private upstream error', { status: 402 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'not json' } }] }))
      .mockRejectedValueOnce(new DOMException('timed out', 'AbortError'));
    for (const status of [502, 502, 504]) {
      const res = await request('/api/identify', imageHeaders);
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain('private upstream error');
    }
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it('limits both vision routes together across device IDs and resets only at UTC boundaries', async () => {
    vi.useFakeTimers();
    const { request } = fixtures();
    const upstream = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('', { status: 500 }));
    for (let minute = 0; minute < 10; minute++) {
      vi.setSystemTime(Date.UTC(2026, 0, 1, 10, minute, 30));
      for (let i = 0; i < 4; i++) {
        expect((await request('/api/identify', imageHeaders)).status).toBe(502);
      }
      const denied = await request('/api/diagnose', { ...imageHeaders, 'X-Device-Id': 'changed-id' });
      expect(denied.status).toBe(429);
      if (!minute) expect(denied.headers.get('Retry-After')).toBe('30');
    }
    vi.setSystemTime(Date.UTC(2026, 0, 1, 11));
    expect((await request('/api/diagnose', imageHeaders)).status).toBe(429);
    expect(upstream).toHaveBeenCalledTimes(40);
    vi.setSystemTime(Date.UTC(2026, 0, 2));
    expect((await request('/api/diagnose', imageHeaders)).status).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(41);
  });

  it('enforces a separate weather quota before upstream use', async () => {
    vi.useFakeTimers();
    const { request } = fixtures();
    for (let i = 0; i < 12; i++) expect((await request('/api/weather')).status).toBe(400);
    expect((await request('/api/weather?lat=0&lon=0')).status).toBe(429);
    expect((await request('/api/identify')).status).toBe(400);
  });
});
