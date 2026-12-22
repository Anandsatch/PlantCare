import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  getWeather,
  weatherNote,
  gardenLabel,
  lookupPlaces,
  lookupZip,
  refreshWeather,
  validForecast,
} from '../src/weather';
import { computeWateringStatus } from '../../mobile/src/watering/engine';

const day = 86_400_000;
const testGarden = JSON.stringify({ lat: 10, lon: -15, label: 'Test' });
let stored: string | null;
const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const originalOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine');

function online(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value });
}

function fixture(rain = 0, high = 20, now = Date.now()) {
  return {
    timezone: 'UTC',
    daily: [now, now + day].map((t) => ({
      date: new Date(t).toISOString().slice(0, 10),
      precipitation_sum_mm: rain,
      temperature_max_c: high,
    })),
  };
}

function stub(handler: (url: string, options: RequestInit) => unknown) {
  globalThis.fetch = (async (url: string, options: RequestInit) =>
    Response.json(await handler(url, options))) as typeof fetch;
}

beforeEach(() => {
  stored = null;
  online(true);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => stored },
  });
});
afterEach(async () => {
  stored = null;
  await refreshWeather();
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
  if (originalOnline) Object.defineProperty(navigator, 'onLine', originalOnline);
  else Reflect.deleteProperty(navigator, 'onLine');
});

test('ZIP keeps leading zeros, drops credentials and returns only approximate coordinates', async () => {
  let calls = 0;
  stub((url, options) => {
    calls++;
    expect(url).toBe('https://api.zippopotam.us/us/00501');
    expect(options.credentials).toBe('omit');
    expect(options.referrerPolicy).toBe('no-referrer');
    return {
      'country abbreviation': 'US',
      'post code': '00501',
      places: [
        {
          latitude: '10.12345',
          longitude: '-15.42123',
          'place name': 'Sample',
          'state abbreviation': 'NY',
        },
      ],
    };
  });
  const control = new AbortController();
  await expect(lookupZip('00501', control)).resolves.toEqual({
    lat: 10.12,
    lon: -15.42,
    label: 'Sample, NY 00501',
  });
  await expect(lookupZip('501', control)).rejects.toThrow();
  await expect(lookupZip('00abc', control)).rejects.toThrow();
  expect(calls).toBe(1);
  expect(gardenLabel()).toBeNull();
});

const town = (name: string, admin1: string, country_code = 'US', more = {}) => ({
  name,
  admin1,
  country_code,
  country: country_code === 'US' ? 'United States' : 'Elsewhere',
  feature_code: 'PPL',
  latitude: 10.12345,
  longitude: -15.42123,
  ...more,
});
const isZipService = (url: string) => new URL(url).hostname === 'api.zippopotam.us';
const labels = async (text: string) =>
  (await lookupPlaces(text, new AbortController())).map((area) => area.label);

test('a town search lists each matching town and leaves out parks and airports', async () => {
  stub((url, options) => {
    const { hostname, searchParams } = new URL(url);
    expect(hostname).toBe('geocoding-api.open-meteo.com');
    expect(searchParams.get('name')).toBe('Portland');
    expect(options.credentials).toBe('omit');
    expect(options.referrerPolicy).toBe('no-referrer');
    return {
      results: [
        town('Portland', 'Oregon'),
        town('Portland', 'Oregon', 'US', { feature_code: 'AIRP' }),
        town('Portland', 'Oregon', 'US', { feature_code: 'PPLX' }),
        town('Portland', 'Kansas', 'US', { feature_code: 'PPLH' }),
        town('Portland', 'Maine'),
        town('Portland', 'England', 'GB', { country: 'United Kingdom' }),
        town('Portland', 'Portland', 'XX', { country: undefined }),
        { name: 'Broken' },
        null,
      ],
    };
  });
  const areas = await lookupPlaces('  Portland ', new AbortController());
  expect(areas[0]).toEqual({ lat: 10.12, lon: -15.42, label: 'Portland, Oregon' });
  expect(areas.map((a) => a.label)).toEqual([
    'Portland, Oregon',
    'Portland, Maine',
    'Portland, England, United Kingdom',
    'Portland',
  ]);
});

test('a state narrows the search to that town, and namesakes show their county', async () => {
  const results = [
    town('Springfield', 'Pennsylvania', 'US', { admin2: 'Delaware' }),
    town('Elverson', 'Pennsylvania', 'US', { admin2: 'Chester' }),
    town('Springfield', 'Pennsylvania', 'US', { admin2: 'Bradford' }),
    town('Springfield', 'Pennsylvania', 'US', { admin2: 'Bradford' }),
  ];
  stub(() => ({ results }));
  expect(await labels('springfield, PA')).toEqual([
    'Springfield, Pennsylvania (Delaware)',
    'Springfield, Pennsylvania (Bradford)',
  ]);
  // Keep near matches when no name is the same.
  expect(await labels('Springfeld, PA')).toHaveLength(3);
  stub(() => ({ results: [town('Hollywood', 'California', 'US', { feature_code: 'PPLX' })] }));
  expect(await labels('Hollywood, CA')).toEqual(['Hollywood, California']);
  stub(() => ({ results: Array.from({ length: 9 }, (_, i) => town('Salem', 'State ' + i)) }));
  expect(await labels('Salem')).toHaveLength(6);
});

test('a US ZIP uses one service, and other codes fall back with US places first', async () => {
  const hosts: string[] = [];
  stub((url) => {
    hosts.push(new URL(url).hostname);
    return {
      'country abbreviation': 'US',
      'post code': '00501',
      places: [{ latitude: '1', longitude: '2', 'place name': 'Sample', 'state abbreviation': 'NY' }],
    };
  });
  expect(await labels('00501')).toEqual(['Sample, NY 00501']);
  expect(await labels('00501-1234')).toEqual(['Sample, NY 00501']);
  expect(hosts).toEqual(['api.zippopotam.us', 'api.zippopotam.us']);

  globalThis.fetch = (async (url: string) =>
    isZipService(url)
      ? new Response('{}', { status: 404 })
      : Response.json({ results: [town('Paris', 'Paris', 'FR'), town('Addison', 'Texas')] })) as typeof fetch;
  expect(await labels('75001')).toEqual(['Addison, Texas', 'Paris, Elsewhere']);
});

test('no match is an empty list, while an outage is an error', async () => {
  stub(() => ({ generationtime_ms: 1 }));
  expect(await labels('Nowhere')).toEqual([]);
  globalThis.fetch = (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch;
  await expect(labels('Portland')).rejects.toThrow();
  await expect(labels('97205')).rejects.toThrow();
});

test('a ZIP timeout still tries the backup, but a cancelled search does not', async () => {
  const hosts: string[] = [];
  let hang: () => void = () => {};
  globalThis.fetch = ((url: string, options: RequestInit) => {
    hosts.push(new URL(url).hostname);
    if (!isZipService(url)) return Promise.resolve(Response.json({ results: [town('Backup', 'Ohio')] }));
    return new Promise((_, reject) => {
      options.signal!.addEventListener('abort', () => reject(new Error('stopped')));
      hang();
    });
  }) as typeof fetch;
  const originalTimer = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void) => originalTimer(run, 5)) as unknown as typeof setTimeout;
  try {
    expect(await labels('97205')).toEqual(['Backup, Ohio']);
  } finally {
    globalThis.setTimeout = originalTimer;
  }
  const control = new AbortController();
  hang = () => control.abort();
  await expect(lookupPlaces('97205', control)).rejects.toThrow();
  expect(hosts.filter((host) => host !== 'api.zippopotam.us')).toHaveLength(1);
});

test('stale, malformed and wrong-timezone forecasts are never applied', () => {
  const now = Date.parse('2026-11-01T01:00Z');
  const before = fixture(0, 20, now - day);
  expect(validForecast(before, now)).toBe(false);
  before.timezone = 'America/New_York';
  expect(validForecast(before, now)).toBe(true);
  expect(validForecast({ ...before, timezone: 'Invalid' }, now)).toBe(false);
  expect(validForecast(fixture(NaN, 20, now), now)).toBe(false);
  expect(validForecast(fixture(-3, 20, now), now)).toBe(false);
  before.daily[1]!.date = before.daily[0]!.date;
  expect(validForecast(before, now)).toBe(false);
});

test('absent, invalid or offline location never requests a forecast', async () => {
  let calls = 0;
  stub(() => {
    calls++;
  });
  for (const value of [null, '{', '{"lat":100,"lon":0,"label":"Bad"}']) {
    stored = value;
    await refreshWeather();
    expect(gardenLabel()).toBeNull();
    expect(getWeather()).toBeNull();
  }
  stored = testGarden;
  online(false);
  await refreshWeather();
  expect(weatherNote()).toMatch(/Offline/);
  expect(calls).toBe(0);
});

test('in-flight, cached, offline and reconnected weather stay tied to the same garden', async () => {
  stored = testGarden;
  const urls: string[] = [];
  stub((url) => {
    urls.push(url);
    return { ok: true, data: fixture(4) };
  });
  await Promise.all([refreshWeather(), refreshWeather()]);
  await refreshWeather();
  expect(urls).toEqual(['/api/weather?lat=10&lon=-15']);
  expect(weatherNote()).toMatch(/Rain/);
  online(false);
  await refreshWeather();
  expect(getWeather()).toBeNull();
  online(true);
  await refreshWeather();
  expect(urls).toHaveLength(2);
  expect(getWeather()).toBeTruthy();
  stored = null;
  expect(getWeather()).toBeNull();
});

test('late replies from a previous garden cannot replace the new forecast', async () => {
  stored = testGarden;
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  stub(async (url) => {
    const old = url.includes('lat=10');
    if (old) await delay;
    return { ok: true, data: old ? fixture(6) : fixture(0, 31) };
  });
  const old = refreshWeather();
  stored = JSON.stringify({ lat: 20, lon: -10, label: 'New' });
  await refreshWeather();
  release();
  await old;
  expect(weatherNote()).toMatch(/Heat/);
  expect(gardenLabel()).toBe('New');
});

test('network failure and invalid payload use ordinary intervals', async () => {
  stored = testGarden;
  stub(() => {
    throw new Error('Network unavailable');
  });
  await refreshWeather();
  expect(weatherNote()).toMatch(/usual schedule/);
  stub(() => ({ ok: true, data: fixture(0, 21, Date.now() - day) }));
  await refreshWeather();
  expect(getWeather()).toBeNull();
});

for (const [rain, temp, days, text] of [
  [2.5, 30, 7, 'unchanged'],
  [3, 24, 9, 'two extra days'],
  [0, 31, 6, 'one day sooner'],
  [3, 31, 8, 'one extra day'],
] as const) {
  test('forecast follows engine rules for ' + text, async () => {
    stored = testGarden;
    stub(() => ({ ok: true, data: fixture(rain, temp) }));
    await refreshWeather();
    expect(weatherNote()).toContain(text);
    const status = (age: number, indoor = false, fixed: number | null = null) =>
      computeWateringStatus({
        nowMs: age,
        lastWateredAt: 0,
        weather: getWeather(),
        plant: { species_slug: 'monstera_deliciosa', override_interval_days: fixed, is_indoor: indoor },
      });
    expect(status(days * day - 1)).toBe('check_soil');
    expect(status(days * day)).toBe('water');
    expect(status(7 * day, true)).toBe('water');
    expect(status(7 * day - 1, true)).toBe('check_soil');
    expect(status(4 * day, false, 4)).toBe('water');
    expect(status(4 * day - 1, false, 4)).toBe('check_soil');
  });
}

test('a forecast expires after an hour even while the page is left open', async () => {
  const clock = Date.now;
  let now = Date.parse('2026-05-01T13:00:00Z');
  try {
    Date.now = () => now;
    stored = testGarden;
    stub(() => ({ ok: true, data: fixture(5) }));
    await refreshWeather();
    now += 3_599_999;
    expect(getWeather()).toBeTruthy();
    now += 1;
    expect(getWeather()).toBeNull();
    expect(weatherNote()).toMatch(/usual schedule/);
    await refreshWeather();
    expect(getWeather()).toBeTruthy();
  } finally {
    Date.now = clock;
  }
});

test('failed forecasts wait longer each time, honor Retry-After and allow a manual retry', async () => {
  const clock = Date.now;
  let now = Date.parse('2026-05-01T13:00:00Z');
  let calls = 0;
  let reply = () => new Response('', { status: 502 });
  try {
    Date.now = () => now;
    stored = testGarden;
    globalThis.fetch = (async () => {
      calls++;
      return reply();
    }) as unknown as typeof fetch;
    // A page left open for four hours refreshes every minute.
    for (let minute = 0; minute < 240; minute++) {
      await refreshWeather();
      now += 60_000;
    }
    expect(calls).toBeLessThan(15);

    await refreshWeather(true);
    reply = () => new Response('', { status: 429, headers: { 'Retry-After': '7200' } });
    await refreshWeather(true);
    const limited = calls;
    now += 7_199_000;
    await refreshWeather();
    expect(calls).toBe(limited);
    now += 1000;
    reply = () => Response.json({ ok: true, data: fixture(4, 20, now) });
    await refreshWeather();
    expect(calls).toBe(limited + 1);
    expect(weatherNote()).toMatch(/Rain/);
  } finally {
    Date.now = clock;
  }
});

test('expired access asks for a sign-in instead of blaming the forecast', async () => {
  stored = testGarden;
  globalThis.fetch = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
  await refreshWeather();
  expect(weatherNote()).toMatch(/Sign in/);
});
