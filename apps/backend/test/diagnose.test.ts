import { fetchMock, env } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CONDITIONS } from '../src/llm/plantOnly';
import type { Env, HonoEnv } from '../src/env';
import { diagnoseRoute } from '../src/routes/diagnose';
import type { ApiResult, DiagnoseResponse } from '@plantcare/api-types';

// The Worker keeps this route off, so test it on its own.
const app = new Hono<HonoEnv>().route('/api/diagnose', diagnoseRoute);
const SELF = { fetch: async (url: string, init?: RequestInit) => app.fetch(new Request(url, init), env as unknown as Env) };

const URL = 'https://plantcare-api.test/api/diagnose';
const OPENROUTER = 'https://openrouter.ai';
const OPENROUTER_PATH = '/api/v1/chat/completions';

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

// 1x1 transparent PNG
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function makeForm(opts?: { mime?: string; bytes?: Uint8Array; field?: string }) {
  const form = new FormData();
  const mime = opts?.mime ?? 'image/png';
  const bytes = opts?.bytes ?? PNG_BYTES;
  const field = opts?.field ?? 'image';
  form.append(field, new File([bytes], 'plant.png', { type: mime }));
  return form;
}

function mockOpenRouter(content: string, status = 200) {
  fetchMock
    .get(OPENROUTER)
    .intercept({ path: OPENROUTER_PATH, method: 'POST' })
    .reply(status, {
      choices: [{ message: { content } }],
    });
}

const HIGH_CONF = JSON.stringify({
  disease_slug: 'spider_mites',
  disease_label: 'Spider mites',
  confidence: 85,
  severity: 'medium',
  fix_steps: ['Isolate the plant.', 'Rinse leaves.'],
  alternatives: [],
});

describe('POST /api/diagnose', () => {
  it('rejects missing X-Device-Id header', async () => {
    const res = await SELF.fetch(URL, { method: 'POST', body: makeForm() });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    expect(body).toEqual({ ok: false, kind: 'error', message: 'missing_or_invalid_device_id' });
  });

  it('rejects too-short device id', async () => {
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'short' },
      body: makeForm(),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    expect(body).toMatchObject({ ok: false, message: 'missing_or_invalid_device_id' });
  });

  it('accepts device id at 128-char boundary', async () => {
    mockOpenRouter(HIGH_CONF);
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'a'.repeat(128) },
      body: makeForm(),
    });
    expect(res.status).toBe(200);
  });

  it('rejects device id at 129 chars', async () => {
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'a'.repeat(129) },
      body: makeForm(),
    });
    expect(res.status).toBe(400);
  });

  it('rejects bytes that do not match declared mime (PDF labeled as PNG)', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x0a, 0x0a, 0x0a]);
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'device-12345678' },
      body: makeForm({ mime: 'image/png', bytes: pdfBytes }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    expect(body).toMatchObject({ ok: false, message: 'image_bytes_do_not_match_type' });
  });

  it('rejects request with no image field', async () => {
    const form = new FormData();
    form.append('not_image', 'whatever');
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'device-12345678' },
      body: form,
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    expect(body).toMatchObject({ ok: false, message: 'missing_image' });
  });

  it('rejects unsupported mime type', async () => {
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'device-12345678' },
      body: makeForm({ mime: 'application/pdf' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    expect(body).toMatchObject({ ok: false, message: 'unsupported_image_type' });
  });

  it('rejects empty image', async () => {
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'device-12345678' },
      body: makeForm({ bytes: new Uint8Array() }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    expect(body).toMatchObject({ ok: false, message: 'image_size_out_of_range' });
  });

  it('returns success on free-tier high-confidence response', async () => {
    mockOpenRouter(HIGH_CONF);
    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'device-12345678' },
      body: makeForm(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    expect(body.ok).toBe(true);
    if (body.ok && body.kind === 'success') {
      expect(body.data.disease_slug).toBe('spider_mites');
      expect(body.data.severity).toBe('medium');
      expect(body.data.fix_steps).toEqual(CONDITIONS.spider_mites.steps);
      expect(body.data.confidence).toBe(85);
      expect(body.data.source).toBe('free');
    } else {
      expect.fail('expected ok:true,kind:success');
    }
  });

  it('makes no paid call when OpenRouter returns 200 with empty choices array', async () => {
    fetchMock
      .get(OPENROUTER)
      .intercept({ path: OPENROUTER_PATH, method: 'POST' })
      .reply(200, { choices: [] });

    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'device-12345678' },
      body: makeForm(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    if (body.ok && body.kind === 'success') {
      expect(body.data.source).toBe('free_failed');
      expect(body.data.disease_slug).toBe('unknown');
    } else {
      expect.fail('expected a free answer');
    }
  });

  it('returns degraded fallback after one free call returns 500', async () => {
    fetchMock
      .get(OPENROUTER)
      .intercept({ path: OPENROUTER_PATH, method: 'POST' })
      .reply(500, { error: 'upstream' });

    const res = await SELF.fetch(URL, {
      method: 'POST',
      headers: { 'X-Device-Id': 'device-12345678' },
      body: makeForm(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiResult<DiagnoseResponse>;
    if (body.ok && body.kind === 'success') {
      expect(body.data.source).toBe('free_failed');
      expect(body.data.disease_slug).toBe('unknown');
      expect(body.data.disease_label).toBe('Unknown');
      expect(body.data.confidence).toBe(0);
      // 'medium' on no-info fallback — see router.ts diagnose fallback comment.
      expect(body.data.severity).toBe('medium');
      expect(body.data.fix_steps).toEqual([]);
      expect(body.data.alternatives).toEqual([]);
    } else {
      expect.fail('expected a free answer');
    }
  });
});
