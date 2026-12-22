import {
  HEAT_THRESHOLD_C,
  PRECIPITATION_THRESHOLD_MM,
  type WateringEngineWeather,
} from '../../mobile/src/watering/engine';

type Garden = { lat: number; lon: number; label: string };
type Forecast = {
  timezone: string;
  daily: [Day, Day];
};
type Day = WateringEngineWeather['daily'][number] & { date: string };
const GARDEN_KEY = 'plantcare.garden-location.v1';
const HOUR = 3_600_000;
const MINUTE = 60_000;

function approximate(lat: number, lon: number, label?: string): Garden {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    throw new Error('Invalid coordinates');
  }
  const rounded = { lat: +lat.toFixed(2), lon: +lon.toFixed(2) };
  return { ...rounded, label: label || 'Near ' + rounded.lat + '°, ' + rounded.lon + '°' };
}

function saved(): Garden | null {
  try {
    const value = JSON.parse(localStorage.getItem(GARDEN_KEY) || 'null');
    if (!value || typeof value.label !== 'string') return null;
    return approximate(value.lat, value.lon, value.label.slice(0, 100));
  } catch {
    return null;
  }
}

export function gardenLabel(): string | null {
  return saved()?.label ?? null;
}

// Evaluate dates where the plants are, even if the phone has changed time zones.
export function validForecast(value: unknown, now: number): value is Forecast {
  const forecast = value as Forecast;
  if (
    !Array.isArray(forecast?.daily) ||
    forecast.daily.length !== 2 ||
    typeof forecast.timezone !== 'string'
  )
    return false;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: forecast.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const part = (name: string) => Number(parts.find((p) => p.type === name)?.value);
    const today = Date.UTC(part('year'), part('month') - 1, part('day'));
    return forecast.daily.every(
      (d, i) =>
        d?.date === new Date(today + i * 86_400_000).toISOString().slice(0, 10) &&
        Number.isFinite(d.precipitation_sum_mm) &&
        d.precipitation_sum_mm >= 0 &&
        Number.isFinite(d.temperature_max_c),
    );
  } catch {
    return false;
  }
}

let snapshot: { key: string; fetched: number; data: Forecast } | undefined;
let pending: { key: string; controller: AbortController; task: Promise<void> } | undefined;
// Every request counts against a daily limit, so wait longer after each failure.
let failure: { key: string; count: number; retryAt: number; signIn: boolean } | undefined;

class LookupError extends Error {
  constructor(
    readonly status: number,
    readonly retryMs: number,
  ) {
    super('Lookup unavailable');
  }
}

function failed(key: string, error?: unknown) {
  const count = (failure?.key === key ? failure.count : 0) + 1;
  const wait = Math.min(30 * MINUTE, MINUTE * 2 ** (count - 1));
  const lookup = error instanceof LookupError ? error : undefined;
  failure = {
    key,
    count,
    retryAt: Date.now() + Math.max(wait, lookup?.retryMs ?? 0),
    signIn: lookup?.status === 401,
  };
}

export function getWeather(): WateringEngineWeather | null {
  const now = Date.now();
  if (
    !snapshot ||
    navigator.onLine === false ||
    snapshot.key !== JSON.stringify(saved()) ||
    now < snapshot.fetched ||
    now - snapshot.fetched >= HOUR ||
    !validForecast(snapshot.data, now)
  )
    return null;
  return snapshot.data;
}

async function request(url: string, controller: AbortController, external = false) {
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      credentials: external ? 'omit' : 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok)
      throw new LookupError(response.status, (Number(response.headers.get('Retry-After')) || 0) * 1000);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** `force` is for an explicit tap. Background refreshes respect the wait after a failure. */
export async function refreshWeather(force = false): Promise<void> {
  const garden = saved();
  const key = JSON.stringify(garden);
  if (!garden || navigator.onLine === false) {
    pending?.controller.abort();
    pending = snapshot = failure = undefined;
    return;
  }
  if (getWeather()) return;
  if (pending?.key === key) return pending.task;
  if (!force && failure?.key === key && Date.now() < failure.retryAt) return;
  snapshot = undefined;
  pending?.controller.abort();
  const controller = new AbortController();
  const task = request('/api/weather?lat=' + garden.lat + '&lon=' + garden.lon, controller)
    .then((body) => {
      const fetched = Date.now();
      if (pending?.controller !== controller || key !== JSON.stringify(saved())) return;
      if (body?.ok === true && validForecast(body.data, fetched)) {
        snapshot = { key, data: body.data, fetched };
        failure = undefined;
      } else failed(key);
    })
    .catch((error) => {
      // Use unadjusted intervals on network and provider failures.
      if (pending?.controller === controller) failed(key, error);
    })
    .finally(() => {
      if (pending?.controller === controller) pending = undefined;
    });
  pending = { key, controller, task };
  return task;
}

function needsSignIn() {
  return !!failure?.signIn && failure.key === JSON.stringify(saved());
}

export function weatherNote(): string {
  if (!gardenLabel()) return 'Set a garden location to include local weather.';
  if (navigator.onLine === false) return 'Offline. Using the usual schedule without weather.';
  const weather = getWeather();
  if (!weather) {
    if (pending) return 'Checking the forecast…';
    return needsSignIn()
      ? 'Sign in to load the forecast. Using the usual schedule.'
      : 'Forecast unavailable. Using the usual schedule.';
  }
  const [today, tomorrow] = weather.daily;
  const wet = today.precipitation_sum_mm + tomorrow.precipitation_sum_mm > PRECIPITATION_THRESHOLD_MM;
  const hot = Math.max(today.temperature_max_c, tomorrow.temperature_max_c) > HEAT_THRESHOLD_C;
  if (wet && hot) return 'Rain and heat forecast over two days. Allow one extra day between waterings.';
  if (wet) return 'Rain forecast over two days. Allow two extra days between waterings.';
  if (hot) return 'Heat forecast over two days. Water one day sooner.';
  return 'The two-day forecast leaves the usual schedule unchanged.';
}

export async function lookupZip(zip: string, controller: AbortController): Promise<Garden> {
  if (!/^\d{5}$/.test(zip)) throw new Error('Invalid ZIP');
  const result = await request('https://api.zippopotam.us/us/' + zip, controller, true);
  const place = result?.places?.[0];
  if (
    result?.['country abbreviation'] !== 'US' ||
    result?.['post code'] !== zip ||
    typeof place?.['place name'] !== 'string' ||
    typeof place?.['state abbreviation'] !== 'string' ||
    ![place.latitude, place.longitude].every((v) => typeof v === 'string' && v.trim())
  ) {
    throw new Error('Invalid ZIP result');
  }
  return approximate(
    Number(place.latitude),
    Number(place.longitude),
    (place['place name'] + ', ' + place['state abbreviation']).slice(0, 90) + ' ' + zip,
  );
}

function locateOnce(): Promise<Garden> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        try {
          resolve(approximate(coords.latitude, coords.longitude));
        } catch (error) {
          reject(error);
        }
      },
      reject,
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 0 },
    );
  });
}

export function mountWeather(host: HTMLElement, onChange: () => void, onSkip?: () => void): () => void {
  const panel = document.createElement('div');
  panel.className = 'garden-weather';
  host.replaceChildren(panel);
  let lookup: AbortController | undefined;
  let disposed = false;
  let candidate: Garden | undefined;
  let editing = !saved();

  function render(message = '') {
    if (disposed) return;
    const garden = saved();
    panel.innerHTML = `
      <p>Rain and heat can change outdoor watering. Indoor plants and fixed schedules stay the same.</p>
      <div class="gw-info" aria-live="polite">
        <strong></strong>
        <p class="gw-note"></p>
      </div>
      <div class="gw-actions"></div>
      <p class="gw-message" role="status"></p>`;
    const actions = panel.querySelector<HTMLElement>('.gw-actions')!;
    const status = panel.querySelector<HTMLElement>('.gw-message')!;
    const title = panel.querySelector('strong')!;
    const note = panel.querySelector<HTMLElement>('.gw-note')!;
    status.textContent = message;
    const button = (text: string, action: () => void, emphasis = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.className = emphasis ? 'gw-main' : 'gw-alt';
      b.onclick = action;
      actions.append(b);
    };
    if (candidate) {
      title.textContent = candidate.label;
      note.textContent = 'Use this area for your garden? It stays the same when you travel.';
      button('Save garden location', () => commit(candidate!), true);
      button('Choose another area', () => {
        candidate = undefined;
        render();
      });
    } else if (!editing && garden) {
      title.textContent = garden.label;
      note.textContent = weatherNote();
      if (!getWeather() && !pending && navigator.onLine !== false) {
        if (needsSignIn()) {
          const link = document.createElement('a');
          link.href = '/signin';
          link.className = 'plain';
          link.textContent = 'Sign in';
          actions.append(link);
        }
        button('Retry forecast', () => update(true), true);
      }
      button('Change location', () => {
        editing = true;
        render();
      });
      button('Remove location', () => commit(null));
      const credit = document.createElement('a');
      credit.href = 'https://open-meteo.com/';
      credit.textContent = 'Weather by Open-Meteo';
      credit.target = '_blank';
      credit.rel = 'noreferrer';
      panel.append(credit);
    } else {
      title.textContent = 'Where do your plants live?';
      note.textContent =
        'We save the approximate area on this device and use it for forecasts. No background tracking.';
      button(
        'Use my location once',
        () => search(locateOnce, 'Location unavailable. Try your garden’s ZIP code instead.'),
        true,
      );
      const form = document.createElement('form');
      form.innerHTML = `
        <label>US ZIP code<input type="text" inputmode="numeric" maxlength="5" autocomplete="off" required></label>
        <button class="gw-alt" type="submit">Find area</button>
        <small>ZIP lookup uses Zippopotam.us.</small>`;
      form.onsubmit = (event) => {
        event.preventDefault();
        const zip = form.querySelector('input')!.value.trim();
        if (!/^\d{5}$/.test(zip)) {
          status.textContent = 'Enter a five-digit US ZIP code.';
          return;
        }
        if (navigator.onLine === false) {
          status.textContent = 'Connect to the internet to find a ZIP code.';
          return;
        }
        void search(
          (signal) => lookupZip(zip, signal),
          'Couldn’t find that area. Check the ZIP and your connection.',
        );
      };
      actions.append(form);
      button(garden ? 'Keep saved area' : 'Skip for now', () => {
        lookup?.abort();
        lookup = undefined;
        editing = !garden;
        if (!garden && onSkip) onSkip();
        else render(garden ? '' : 'Using the usual schedule without weather.');
      });
    }

    async function search(find: (c: AbortController) => Promise<Garden>, failure: string) {
      lookup?.abort();
      const controller = (lookup = new AbortController());
      status.textContent = 'Finding your garden area…';
      try {
        const area = await find(controller);
        if (controller.signal.aborted) return;
        candidate = area;
        render();
        panel.querySelector('button')?.focus();
      } catch {
        if (!controller.signal.aborted) status.textContent = failure;
      }
    }
  }

  function update(force = false) {
    const task = refreshWeather(force);
    onChange();
    render();
    void task.then(() => {
      onChange();
      if (!editing && !candidate) render();
    });
  }

  function commit(value: Garden | null) {
    try {
      if (value) localStorage.setItem(GARDEN_KEY, JSON.stringify(value));
      else localStorage.removeItem(GARDEN_KEY);
    } catch {
      render('Couldn’t change your saved area. Check browser storage permissions.');
      return;
    }
    candidate = undefined;
    editing = !value;
    update();
  }

  render();
  const changed = () => {
    if (!editing && !candidate) update();
  };
  window.addEventListener('online', changed);
  window.addEventListener('offline', changed);
  if (pending)
    void pending.task.then(() => {
      if (!editing && !candidate) render();
    });
  return () => {
    disposed = true;
    lookup?.abort();
    window.removeEventListener('online', changed);
    window.removeEventListener('offline', changed);
    panel.remove();
  };
}
