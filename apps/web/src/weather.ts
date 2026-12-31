import { signInLink } from './photos';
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
  // A timeout ends this request only, so callers can tell it from a cancelled search.
  const attempt = new AbortController();
  const stop = () => attempt.abort();
  const timer = setTimeout(stop, 10_000);
  controller.signal.addEventListener('abort', stop);
  if (controller.signal.aborted) stop();
  try {
    const response = await fetch(url, {
      credentials: external ? 'omit' : 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: attempt.signal,
    });
    if (!response.ok)
      throw new LookupError(response.status, (Number(response.headers.get('Retry-After')) || 0) * 1000);
    return await response.json();
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', stop);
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

type Place = {
  name: string;
  latitude: number;
  longitude: number;
  feature_code: string;
  admin1?: string;
  admin2?: string;
  country?: string;
  country_code?: string;
};
const MAX_CHOICES = 6;

function isPlace(value: unknown): value is Place {
  const place = value as Place;
  return (
    typeof place?.name === 'string' &&
    typeof place.feature_code === 'string' &&
    Number.isFinite(place.latitude) &&
    Number.isFinite(place.longitude)
  );
}

function plain(text: string): string {
  return text
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function placeLabel({ name, admin1, country, country_code }: Place): string {
  const parts = country_code === 'US' ? [name, admin1] : [name, admin1 === name ? '' : admin1, country];
  return parts.filter(Boolean).join(', ');
}

async function searchPlaces(text: string, controller: AbortController): Promise<Place[]> {
  const query = new URLSearchParams({ name: text, count: '20', language: 'en', format: 'json' });
  const body = await request('https://geocoding-api.open-meteo.com/v1/search?' + query, controller, true);
  if (!body || typeof body !== 'object') throw new Error('Invalid place result');
  const results: unknown[] = Array.isArray(body.results) ? body.results : [];
  // PPL codes are populated places. Skip parks and airports, and abandoned (H, Q, W) places.
  const towns = results.filter(isPlace).filter((p) => /^PPL(?![HQW])/.test(p.feature_code));
  // PPLX is a neighborhood. Offer one only when no town matches.
  const whole = towns.filter((p) => p.feature_code !== 'PPLX');
  return whole.length ? whole : towns;
}

/** Finds areas for a town, city or ZIP code. An empty list means nothing matched. */
export async function lookupPlaces(input: string, controller: AbortController): Promise<Garden[]> {
  const text = input.trim();
  const zip = /^(\d{5})(-\d{4})?$/.exec(text)?.[1];
  if (zip) {
    try {
      return [await lookupZip(zip, controller)];
    } catch (error) {
      if (controller.signal.aborted) throw error;
      // Other countries use five digits too, and the ZIP service can be down.
    }
  }
  let places = await searchPlaces(zip ?? text, controller);
  if (zip) {
    const home = (p: Place) => Number(p.country_code === 'US');
    places.sort((a, b) => home(b) - home(a));
  } else if (text.includes(',')) {
    // With a state or country, the service also returns nearby towns with other names.
    const name = plain(text.split(',')[0]!);
    const exact = places.filter((p) => plain(p.name) === name);
    if (exact.length) places = exact;
  }
  const labels = places.map(placeLabel);
  const areas = new Map<string, Garden>();
  places.forEach((place, i) => {
    const label = labels[i]!;
    const repeated = labels.indexOf(label) !== labels.lastIndexOf(label);
    const full = (repeated && place.admin2 ? label + ' (' + place.admin2 + ')' : label).slice(0, 100);
    if (!areas.has(full)) areas.set(full, approximate(place.latitude, place.longitude, full));
  });
  return [...areas.values()].slice(0, MAX_CHOICES);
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

export function mountWeather(
  host: HTMLElement,
  onChange: () => void,
  onSkip?: () => void,
  /** Keeps what was entered on the page behind the dialog, because signing in reloads the app. */
  onSignIn?: (stillHere: () => boolean) => Promise<boolean>,
): () => void {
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
    const focused = panel.contains(document.activeElement);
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
    let showChoices: (areas: Garden[]) => void = () => {};
    const button = (text: string, action: () => void, emphasis = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.className = emphasis ? 'gw-main' : 'gw-alt';
      b.onclick = action;
      actions.append(b);
      return b;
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
          const link = signInLink(onSignIn, status);
          link.className = 'primary';
          actions.append(link);
        }
        button('Retry forecast', () => update(true), !needsSignIn());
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
        () =>
          search(async () => [await locateOnce()], {
            failed: 'Location unavailable. Enter your garden’s town or ZIP code instead.',
          }),
        true,
      );
      const form = document.createElement('form');
      form.innerHTML = `
        <label>Town, city or ZIP code<input type="text" maxlength="80" autocomplete="off" required></label>
        <button class="gw-alt" type="submit">Find area</button>
        <small>Place search by Open-Meteo and Zippopotam.us.</small>`;
      const input = form.querySelector('input')!;
      input.oninput = () => {
        lookup?.abort();
        status.textContent = '';
        showChoices([]);
      };
      form.onsubmit = (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) {
          status.textContent = 'Enter a town, city or ZIP code.';
          return;
        }
        if (navigator.onLine === false) {
          status.textContent = 'Connect to the internet to search for a place.';
          return;
        }
        void search((signal) => lookupPlaces(text, signal), {
          failed: 'Couldn’t reach the place search. Check your connection and try again.',
          none: /\d/.test(text)
            ? 'No place found for that code. Check it, or enter the town instead.'
            : 'No place found. Check the spelling. To add a state, use a comma, like Portland, Maine.',
        });
      };
      const choices = document.createElement('div');
      choices.className = 'gw-choices';
      choices.setAttribute('role', 'group');
      choices.setAttribute('aria-label', 'Which one?');
      choices.hidden = true;
      // Beside the search, or a small screen hides it below the buttons.
      actions.append(form, status, choices);
      const skip = button(garden ? 'Keep saved area' : 'Skip for now', () => {
        lookup?.abort();
        lookup = undefined;
        editing = !garden;
        if (!garden && onSkip) onSkip();
        else render(garden ? '' : 'Using the usual schedule without weather.');
      });
      // Skip would read as one more place, so hide it while choices are showing.
      showChoices = (areas) => {
        choices.replaceChildren();
        choices.hidden = !areas.length;
        skip.hidden = !!areas.length;
        if (!areas.length) return;
        const heading = document.createElement('strong');
        heading.textContent = 'Which one?';
        const hint = document.createElement('small');
        hint.textContent = 'Not here? Add the state or country, like Portland, Maine.';
        const options = areas.map((area) => {
          const option = document.createElement('button');
          option.type = 'button';
          option.className = 'gw-alt';
          option.textContent = area.label;
          option.onclick = () => choose(area);
          return option;
        });
        choices.append(heading, ...options, hint);
        options[0]!.focus();
      };
    }

    // The control that was used is gone. Keep a keyboard or screen reader inside the dialog.
    if (focused) {
      title.tabIndex = -1;
      title.focus();
    }

    function choose(area: Garden) {
      candidate = area;
      render();
      panel.querySelector('button')?.focus();
    }

    async function search(
      find: (c: AbortController) => Promise<Garden[]>,
      messages: { failed: string; none?: string },
    ) {
      lookup?.abort();
      const controller = (lookup = new AbortController());
      showChoices([]);
      const say = (text: string) => {
        status.textContent = text;
        status.scrollIntoView({ block: 'nearest' });
      };
      say('Finding your garden area…');
      try {
        const areas = await find(controller);
        if (controller.signal.aborted) return;
        if (areas.length === 1) return choose(areas[0]!);
        say(areas.length ? '' : (messages.none ?? messages.failed));
        showChoices(areas);
      } catch {
        if (!controller.signal.aborted) say(messages.failed);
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
