import { describe, expect, test } from 'bun:test';
import { analyzePhoto, interpretPhoto, limitMessage, photoSize, preparePhoto } from '../src/photos';

const success = (data: object) => ({
  ok: true,
  kind: 'success',
  data: { source: 'free', confidence: 83, ...data },
});
const species = { species_slug: 'monstera_deliciosa', species_label: 'Monstera' };
const health = { disease_slug: 'mites', disease_label: 'Mites', fix_steps: ['Check leaf undersides.'] };
const image = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });

describe('Photo handling', () => {
  test('caps the long edge without upscaling or stretching', () => {
    expect(photoSize(4000, 3000)).toEqual({ width: 1024, height: 768 });
    expect(photoSize(3000, 4000)).toEqual({ width: 768, height: 1024 });
    expect(photoSize(600, 500)).toEqual({ width: 600, height: 500 });
    expect(() => photoSize(0, 300)).toThrow();
    expect(() => photoSize(30_000, 30_000)).toThrow();
  });

  test('rejects empty or unsupported photos before attempting browser decode or upload', async () => {
    await expect(preparePhoto(new Blob([], { type: 'image/jpeg' }))).rejects.toThrow();
    const svg = new Blob(['<svg/>'], { type: 'image/svg+xml' });
    await expect(preparePhoto(svg)).rejects.toThrow();
    await expect(analyzePhoto('identify', svg, new AbortController().signal)).rejects.toThrow();
  });
});

describe('Photo results', () => {
  test('shows a tentative match separately from unknown or failed calls', () => {
    const tentative = interpretPhoto('identify', success({ ...species, confidence: 57 }));
    expect(tentative.species).toEqual({ slug: species.species_slug, label: 'Monstera' });
    expect(tentative.detail).toContain('tentative');
    expect(interpretPhoto('identify', success({ ...species, confidence: 12 })).species).toBeUndefined();
    expect(
      interpretPhoto('identify', success({ ...species, species_slug: 'unknown' })).species,
    ).toBeUndefined();
    expect(() => interpretPhoto('identify', success({ ...species, source: 'free_failed' }))).toThrow();
  });

  test('distinguishes a likely problem, a healthy plant, uncertainty and non-plants', () => {
    const finding = interpretPhoto('diagnose', success(health));
    expect(finding.steps).toEqual(health.fix_steps);
    expect(finding.species).toBeUndefined();
    expect(finding.detail).toContain('83%');
    expect(interpretPhoto('diagnose', success({ ...health, fix_steps: [] })).steps?.length).toBe(1);
    const healthy = interpretPhoto('diagnose', success({ ...health, disease_slug: 'healthy' }));
    expect(healthy.heading).toContain('No obvious');
    expect(healthy.steps).toBeUndefined();
    for (const data of [
      { confidence: 50 },
      { disease_slug: 'unknown' },
      { disease_slug: 'not_a_plant' },
    ]) {
      const result = interpretPhoto('diagnose', success({ ...health, ...data }));
      expect(result.steps).toBeUndefined();
      expect(result.heading).not.toContain('Mites');
    }
    expect(interpretPhoto('diagnose', { ok: false, kind: 'rejected_off_topic' }).steps).toBeUndefined();
  });

  test('sends people back to plants with fixed words, and never offers the result', () => {
    const refused = { ok: false, kind: 'rejected_off_topic', message: 'The capital of France is Paris' };
    for (const mode of ['identify', 'diagnose'] as const) {
      const finding = interpretPhoto(mode, refused);
      expect(finding.detail).toContain('PlantCare can only check plants');
      expect(JSON.stringify(finding)).not.toContain('Paris');
      expect(finding.species).toBeUndefined();
      expect(finding.conclusive).toBeUndefined();
    }
    expect(interpretPhoto('identify', refused).detail).toContain('choose the species yourself');
    const other = interpretPhoto('identify', success({ species_slug: 'not_listed', species_label: 'x' }));
    expect(other.heading).toContain('isn’t in our list');
    expect(other.species).toBeUndefined();
  });

  test('accepts slugs that are not strict snake_case', () => {
    for (const slug of ['monstera-deliciosa', 'Monstera_deliciosa', ' Monstera deliciosa '])
      expect(interpretPhoto('identify', success({ ...species, species_slug: slug })).species?.slug).toBe(
        'monstera_deliciosa',
      );
    expect(
      interpretPhoto('identify', success({ ...species, species_slug: 'Not a plant' })).species,
    ).toBeUndefined();
  });

  test('keeps a diagnosis when a step has symbols, line breaks or one unusable entry', () => {
    const steps = ['Keep humidity >50%.', 'Repot.\nTrim roots.', null, 'x'.repeat(501)];
    expect(interpretPhoto('diagnose', success({ ...health, fix_steps: steps })).steps).toEqual([
      'Keep humidity >50%.',
      'Repot. Trim roots.',
    ]);
  });

  test('reports healthy variants as healthy, never as a possible cause', () => {
    for (const slug of ['Healthy', 'healthy_plant', 'no_disease', 'no visible issues', 'none'])
      expect(interpretPhoto('diagnose', success({ ...health, disease_slug: slug })).heading).toContain(
        'No obvious',
      );
    expect(
      interpretPhoto('diagnose', success({ ...health, disease_slug: 'no_drainage' })).heading,
    ).toContain('Possible cause');
  });

  test('rejects invalid or untrusted result fields', () => {
    for (const data of [
      { species_slug: '__proto__' },
      { species_slug: 'a/b' },
      { species_label: '<img src=x>' },
      { confidence: NaN },
      { confidence: '85' },
      { confidence: -1 },
      { confidence: 110 },
      { source: null },
    ])
      expect(() => interpretPhoto('identify', success({ ...species, ...data }))).toThrow();
    for (const steps of [[{}], [null], ['\u202e'], 'invalid', Array(9).fill('step')]) {
      expect(() => interpretPhoto('diagnose', success({ ...health, fix_steps: steps }))).toThrow();
    }
    for (const body of [null, {}, { ok: true, kind: 'queued' }, success(species)]) {
      expect(() => interpretPhoto('diagnose', body)).toThrow();
    }
  });
});

describe('Photo requests', () => {
  test('sends one same-origin multipart image per explicit request, without the original filename', async () => {
    for (const mode of ['identify', 'diagnose'] as const) {
      let calls = 0;
      const request = async (url: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        expect(url).toBe('/api/' + mode);
        expect(init?.method).toBe('POST');
        expect(init?.credentials).toBe('same-origin');
        expect(init?.redirect).toBe('error');
        expect(new Headers(init?.headers).get('X-Device-Id')).toBe('web-pilot');
        const form = init?.body as FormData;
        expect([...form.keys()]).toEqual(['image']);
        expect((form.get('image') as File).name).toBe('plant.jpg');
        return Response.json(success(mode === 'identify' ? species : health));
      };
      await analyzePhoto(mode, image, new AbortController().signal, request as typeof fetch);
      expect(calls).toBe(1);
    }
  });

  test('no retries or raw service errors on denied access, quota, network, timeout and malformed responses', async () => {
    const responses: [() => Promise<Response>, RegExp][] = [
      [async () => new Response('hidden', { status: 401 }), /Sign in to check this plant/],
      [async () => new Response('hidden', { status: 429 }), /limit/],
      [async () => new Response('hidden', { status: 429, headers: { 'Retry-After': '40' } }), /again in 40 seconds/],
      [async () => new Response('hidden', { status: 503 }), /unavailable/],
      [async () => Response.json({ message: 'provider_busy' }, { status: 503 }), /busy/],
      [async () => new Response('hidden', { status: 504 }), /timed out/],
      [async () => new Response('hidden'), /unavailable/],
      [
        async () => {
          throw new TypeError('hidden');
        },
        /connection/,
      ],
    ];
    for (const [respond, message] of responses) {
      let calls = 0;
      const request = (async () => {
        calls++;
        return respond();
      }) as typeof fetch;
      await expect(
        analyzePhoto('diagnose', image, new AbortController().signal, request),
      ).rejects.toThrow(message);
      expect(calls).toBe(1);
    }
  });

  test('only expired access offers a sign-in', async () => {
    for (const [status, signIn] of [
      [401, true],
      [403, false],
      [503, false],
    ] as const) {
      const request = (async () => new Response('', { status })) as unknown as typeof fetch;
      await expect(
        analyzePhoto('identify', image, new AbortController().signal, request),
      ).rejects.toMatchObject({ signIn });
    }
  });

  test('time limit and caller cancellation both abort transport', async () => {
    let aborts = 0;
    const delay = (async (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborts++;
          reject(new Error('stopped'));
        });
      })) as typeof fetch;
    const ac = new AbortController();
    await expect(analyzePhoto('diagnose', image, ac.signal, delay, 2)).rejects.toThrow(/timed out/);
    const pending = analyzePhoto('diagnose', image, ac.signal, delay);
    ac.abort();
    await expect(pending).rejects.toThrow('stopped');
    expect(aborts).toBe(2);
  });
});

test('a photo limit says when to try again', () => {
  const evening = new Date(2026, 11, 29, 17, 41);
  expect(limitMessage(40, evening)).toBe('Too many photo checks at once. Try again in 40 seconds.');
  expect(limitMessage(4740, evening)).toMatch(/^Photo limit reached for today\. Try again after 7:00\sPM\.$/);
  // No usable Retry-After.
  for (const seconds of [0, NaN]) expect(limitMessage(seconds)).toBe('Photo limit reached. Try again later.');
});
