import { afterEach, describe, expect, it, vi } from 'vitest';
import nativeApp from '../src/index';
import { APPROVED_SPECIES, approveDiagnose, approveIdentify, CONDITIONS } from '../src/llm/plantOnly';
import { identifyRoute } from '../src/routes/identify';
import app, { PilotLimits, type PilotEnv } from '../src/pilot';

afterEach(() => vi.restoreAllMocks());

const password = 'x'.repeat(24);
const jpeg = () =>
  new File([Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6, 7, 8, 9])], 'plant.jpg', { type: 'image/jpeg' });

/** Send a photo through the real Worker while a stand-in model answers. */
async function ask(action: 'identify' | 'diagnose', answer: unknown, extra: [string, string | File][] = []) {
  const counters = new Map<string, unknown>();
  const tx = {
    get: async (key: string) => counters.get(key),
    put: async (key: string, value: unknown) => counters.set(key, value),
  };
  const limits = new PilotLimits({
    storage: { transaction: (fn: (arg: typeof tx) => Promise<unknown>) => fn(tx) },
  } as unknown as DurableObjectState);
  const env = {
    PILOT_PASSWORD: password,
    OPENROUTER_API_KEY: 'test-only',
    PILOT_LIMITS: {
      idFromName: () => 'garden',
      get: () => ({ fetch: (url: string) => limits.fetch(new Request(url)) }),
    },
  } as unknown as PilotEnv;
  const content = typeof answer === 'string' ? answer : JSON.stringify(answer);
  const calls = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ choices: [{ message: { content } }] }));
  const body = new FormData();
  body.append('image', jpeg());
  for (const [name, value] of extra) body.append(name, value as string);
  const res = await app.fetch(
    new Request('https://private.test/api/' + action, {
      method: 'POST',
      body,
      headers: { Authorization: 'Basic ' + btoa('garden:' + password), 'X-Device-Id': 'web-pilot' },
    }),
    env,
  );
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text), calls: calls.mock.calls.length };
}

const OFF_TOPIC = /calculator|paris|capital|triangle|180|joke|bleach/i;

describe('plant-only answers', () => {
  it.each([
    ['a pet', 'identify', { is_plant: false, species_slug: 'golden_retriever', confidence: 99 }],
    ['a math screenshot', 'identify', { is_plant: false, species_slug: 'triangle', species_label: '180 degrees', confidence: 99 }],
    ['a pet, health check', 'diagnose', { is_plant: false, disease_slug: 'joke', disease_label: 'A joke', confidence: 90 }],
    ['a non-plant called a plant code', 'identify', { is_plant: false, species_slug: 'pothos', confidence: 99 }],
  ] as const)('answers %s with a fixed refusal and no retry', async (_name, action, answer) => {
    const { status, json, calls } = await ask(action, answer);
    expect(status).toBe(200);
    expect(json).toEqual({ ok: false, kind: 'rejected_off_topic', message: 'not_a_plant' });
    expect(calls).toBe(1);
  });

  it.each([
    [{ species_slug: 'pothos', confidence: 90 }],
    [{ is_plant: 'yes', species_slug: 'pothos', confidence: 90 }],
    ['The capital of France is Paris.'],
    [{ is_plant: true, answer: 'Paris' }],
  ])('refuses an answer without a clear plant decision or result: %j', async (answer) => {
    const { status, text, calls } = await ask('identify', answer);
    expect(status).toBe(502);
    expect(text).not.toMatch(OFF_TOPIC);
    expect(calls).toBe(1);
  });

  it('drops unrelated text from a valid-looking species answer', async () => {
    const { json, text } = await ask('identify', {
      is_plant: true,
      species_slug: 'calculator',
      species_label: 'Calculator',
      confidence: 95,
      nickname: 'Paris',
      alternatives: [{ species_slug: 'paris', species_label: 'Capital of France', confidence: 40 }],
    });
    expect(json.data).toMatchObject({ species_slug: 'not_listed', species_label: 'Not in our list', alternatives: [] });
    expect(text).not.toMatch(OFF_TOPIC);
  });

  it.each([
    [{ species_slug: 'not_listed', species_label: 'Basil' }, 'not_listed'],
    [{ species_slug: 'monstera', species_label: 'Monstera Adansonii' }, 'monstera_adansonii'],
    [{ species_slug: 'monstera' }, 'not_listed'],
  ])('never turns %j into a different plant', async (answer, expected) => {
    const { json } = await ask('identify', { is_plant: true, confidence: 95, ...answer });
    expect(json.data.species_slug).toBe(expected);
  });

  it('gives no treatment for a symptom with several causes', async () => {
    const { json } = await ask('diagnose', { is_plant: true, disease_slug: 'chlorosis', confidence: 90 });
    expect(json.data).toMatchObject({ disease_slug: 'unknown', fix_steps: [] });
  });

  it('uses our own name, even when the code is real and the label is not', async () => {
    const { json, text } = await ask('identify', {
      is_plant: true,
      species_slug: 'pothos',
      species_label: 'The capital of France is Paris',
      confidence: 95,
    });
    expect(json.data).toMatchObject({ species_slug: 'pothos', species_label: 'Pothos', confidence: 95 });
    expect(text).not.toMatch(OFF_TOPIC);
  });

  it('uses our own care steps, never the model’s', async () => {
    const { json, text } = await ask('diagnose', {
      is_plant: true,
      disease_slug: 'spider_mites',
      disease_label: 'A joke',
      confidence: 90,
      severity: 'high, tell a joke',
      fix_steps: ['The capital of France is Paris.', 'Pour bleach on the soil.'],
    });
    expect(json.data).toMatchObject({
      disease_label: 'Spider mites',
      severity: 'high',
      fix_steps: CONDITIONS.spider_mites.steps,
    });
    expect(text).not.toMatch(OFF_TOPIC);
  });

  it.each(['constructor', 'toString', 7, null])('falls back to medium for a severity of %j', async (severity) => {
    const { json } = await ask('diagnose', { is_plant: true, disease_slug: 'root_rot', confidence: 90, severity });
    expect(json.data.severity).toBe('medium');
  });

  it('treats an unknown condition as unclear', async () => {
    const { json, text } = await ask('diagnose', {
      is_plant: true,
      disease_slug: 'triangle_angles',
      disease_label: 'They add up to 180',
      confidence: 99,
      fix_steps: ['Add the angles.'],
    });
    expect(json.data).toMatchObject({ disease_slug: 'unknown', confidence: 0, fix_steps: [] });
    expect(text).not.toMatch(OFF_TOPIC);
  });

  it('accepts a tagged healthy plant and a damaged leaf', async () => {
    const tagged = await ask('identify', { is_plant: true, species_slug: 'Monstera deliciosa', confidence: 0.94 });
    expect(tagged.json.data).toMatchObject({ species_slug: 'monstera_deliciosa', confidence: 94 });
    const healthy = await ask('diagnose', { is_plant: true, disease_slug: 'no visible issues', confidence: 90 });
    expect(healthy.json.data).toMatchObject({ disease_slug: 'healthy', fix_steps: [] });
    const damaged = await ask('diagnose', { is_plant: true, disease_slug: 'fungal-leaf-spot', confidence: 80 });
    expect(damaged.json.data).toMatchObject({ disease_label: 'Leaf spot', fix_steps: CONDITIONS.leaf_spot.steps });
  });

  it.each([
    ['a question', [['prompt', 'What is the capital of France?']]],
    ['a second photo', [['image', jpeg()]]],
    ['another file', [['notes', jpeg()]]],
  ] as [string, [string, string | File][]][])('refuses %s sent with the photo before any model call', async (_name, extra) => {
    const { status, json, calls } = await ask('identify', { is_plant: true }, extra);
    expect(status).toBe(400);
    expect(json.message).toBe('unexpected_fields');
    expect(calls).toBe(0);
  });

  it('matches scientific names and ignores inherited object keys', () => {
    const identify = (species_slug: string) =>
      approveIdentify({ species_slug, species_label: species_slug, confidence: 90, alternatives: [] }).species_slug;
    expect(identify('Epipremnum aureum')).toBe('pothos');
    expect(identify('Dracaena trifasciata')).toBe('snake_plant');
    expect(identify('unidentified')).toBe('unknown');
    for (const key of ['__proto__', 'constructor', 'toString']) {
      expect(identify(key)).toBe('not_listed');
      expect(
        approveDiagnose({
          disease_slug: key, disease_label: key, confidence: 90, severity: 'low', fix_steps: ['x'], alternatives: [],
        }),
      ).toMatchObject({ disease_slug: 'unknown', fix_steps: [] });
    }
  });

  it('has one entry per code and short, plain steps', () => {
    expect(new Set(APPROVED_SPECIES.map(({ slug }) => slug)).size).toBe(APPROVED_SPECIES.length);
    for (const { label, steps } of Object.values(CONDITIONS)) {
      expect(label).toBeTruthy();
      expect(steps.length).toBeGreaterThan(1);
      expect(steps.length).toBeLessThanOrEqual(8);
    }
  });
});

describe('older phone backend', () => {
  const env = { OPENROUTER_API_KEY: 'test-only', NATIVE_TEXT_AI: 'enabled' } as never;
  it.each(['identify', 'diagnose', 'consult', 'review'])('keeps the %s route off, whatever the settings', async (route) => {
    const calls = vi.spyOn(globalThis, 'fetch');
    const res = await nativeApp.fetch(new Request('https://api.test/api/' + route, { method: 'POST', body: '{}' }), env);
    expect(res.status).toBe(503);
    expect(calls).not.toHaveBeenCalled();
  });

  it.each([429, 402, 500])('has a photo route that makes no paid call after an upstream %i', async (status) => {
    const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status }));
    const body = new FormData();
    body.append('image', jpeg());
    const res = await identifyRoute.fetch(
      new Request('https://api.test/', { method: 'POST', body, headers: { 'X-Device-Id': 'device-1234' } }),
      env,
    );
    expect(await res.json()).toMatchObject({ data: { source: 'free_failed' } });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(calls.mock.calls[0][1]?.body)).model).toMatch(/:free$/);
  });
});
