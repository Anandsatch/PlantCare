import type { DiagnoseCare } from '@plantcare/api-types';
import { SPECIES_CATALOG } from '../../mobile/src/screens/speciesCatalog';
import {
  applyWeatherModifier,
  computeWateringStatus,
  type WateringEngineWeather,
} from '../../mobile/src/watering/engine';
import { getIntervalDays } from '../../mobile/src/watering/species';

export type SoilFeel = 'dry' | 'damp' | 'wet';
/** The text of one health check. `at` is when the result arrived, and tells checks apart. */
export type HealthCheck = { at: number; heading: string; detail: string; steps?: string[] };
/** A clear watering problem from a health check. `days` until the next soil check is missing if the answer had none. */
export type WaterProblem = { cause: 'overwatering' | 'underwatering'; days?: number };
/** A health check moved the next soil check to `until`. The schedule itself stays as it was. */
export type Adjustment = { cause: WaterProblem['cause']; at: number; until: number };
export type Plant = {
  id: string;
  name: string;
  species: string;
  label: string;
  indoor: boolean;
  interval: number | null;
  waterings: number[];
  dateOnly?: Record<number, string>;
  photo: ArrayBuffer | null;
  /** The latest soil check. A newer watering removes it. */
  soilCheck?: { feel: SoilFeel; at: number; recheck?: number }; // `recheck`: see answerSoil.
  checks?: HealthCheck[];
  /** Counts until a newer watering or soil check. See activeAdjustment. */
  adjustment?: Adjustment;
};

const aliases = new Map(
  Object.entries({
    pothos: 'epipremnum_aureum',
    snake_plant: 'sansevieria_trifasciata',
    zz_plant: 'zamioculcas_zamiifolia',
    peace_lily: 'spathiphyllum_wallisii',
    rubber_plant: 'ficus_elastica',
    spider_plant: 'chlorophytum_comosum',
    fiddle_leaf_fig: 'ficus_lyrata',
    chinese_money_plant: 'pilea_peperomioides',
    // Names a model may return: current taxonomy, bare genus and common variants.
    dracaena_trifasciata: 'sansevieria_trifasciata',
    sansevieria: 'sansevieria_trifasciata',
    spathiphyllum: 'spathiphyllum_wallisii',
    monstera: 'monstera_deliciosa',
    golden_pothos: 'epipremnum_aureum',
  }),
);
export const catalog = SPECIES_CATALOG;
export function canonical(slug: string) {
  return aliases.get(slug) ?? slug;
}
export function baseDays(p: Plant) {
  return getIntervalDays(canonical(p.species));
}
export function usesWeather(p: Plant) {
  return !p.indoor && p.interval === null && baseDays(p) != null;
}

const DAY = 86_400_000;
// How long to leave damp or wet soil alone. Starting guesses for the field trial.
const WAIT = {
  damp: { share: 0.25, min: 2, noSchedule: 3 },
  wet: { share: 0.5, min: 3, noSchedule: 5 },
};
// How long a species without a schedule rests after watering, before the next soil check.
// Starting guesses for the field trial. Any other plant counts as wet soil.
const REST: Record<string, number> = {
  boston_fern: 3,
  calathea: 4,
  string_of_pearls: 7,
  aloe_vera: 10,
  jade_plant: 10,
  succulent_other: 10,
  cactus: 14,
};
const restDays = (p: Plant) =>
  Object.prototype.hasOwnProperty.call(REST, p.species) ? REST[p.species] : WAIT.wet.noSchedule;

/**
 * The health check date that currently decides the plant's status. A watering or soil check since then ends it.
 * Nothing removes it, so taking back a watering logged by mistake brings it back.
 */
export function activeAdjustment(p: Plant, nowMs = Date.now()) {
  const { adjustment } = p;
  if (!adjustment || nowMs < adjustment.at) return null;
  if (p.soilCheck && p.soilCheck.at >= adjustment.at) return null;
  // Only the day is known for a past watering, so one on the day of the health check counts as newer.
  const day = localDay(new Date(adjustment.at));
  const watered = p.waterings.some((t) =>
    p.dateOnly?.[t] === undefined ? t >= adjustment.at : p.dateOnly[t] >= day,
  );
  return watered ? null : adjustment;
}

/** The soil check that currently decides the plant's status. `until` is null for dry soil. */
export function activeSoilCheck(p: Plant, nowMs = Date.now()) {
  // Ignore a check dated in the future (the phone clock was wrong).
  if (!p.soilCheck || nowMs < p.soilCheck.at || activeAdjustment(p, nowMs)) return null;
  const { feel, at } = p.soilCheck;
  if (feel === 'dry') return { feel, at, until: null };
  const { share, min, noSchedule } = WAIT[feel];
  const base = p.interval ?? baseDays(p);
  const days = base == null ? noSchedule : Math.max(min, Math.round(base * share));
  return { feel, at, until: at + days * DAY };
}

/** Save an answer. Dry soil keeps the recheck date the last damp or wet answer gave, so waiting for it isn't late. */
export function answerSoil(p: Plant, feel: SoilFeel, at: number): Plant {
  const recheck = feel === 'dry' ? (activeAdjustment(p, at)?.until ?? activeSoilCheck(p, at)?.until ?? p.soilCheck?.recheck) : undefined;
  return { ...p, soilCheck: recheck === undefined ? { feel, at } : { feel, at, recheck } };
}

/** When the watering schedule runs out. Null without a schedule or a watering to count from. */
function scheduledAt(p: Plant, weather: WateringEngineWeather | null) {
  const base = p.interval ?? baseDays(p);
  const last = p.waterings.at(-1);
  if (base == null || last == null) return null;
  // The same interval the engine uses, so the two never disagree.
  return last + (weather && usesWeather(p) ? applyWeatherModifier(base, weather) : base) * DAY;
}
// Local dates as whole numbers. UTC days are all 24 hours, so clock changes can't shift a count.
const dateNumber = (ms: number) => {
  const date = new Date(ms);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
};

export function status(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()) {
  const moved = activeAdjustment(p, nowMs);
  if (moved) return nowMs < moved.until ? 'skip' : 'check_soil';
  const check = activeSoilCheck(p, nowMs);
  if (check) {
    if (check.until === null) return 'water';
    return nowMs < check.until ? 'skip' : 'check_soil';
  }
  const last = p.waterings.at(-1);
  const scheduled = scheduledAt(p, weather);
  if (last != null && scheduled === null && nowMs < last + restDays(p) * DAY) return 'skip';
  // The engine counts exact hours. Someone who looks in the morning needs to know about the whole day.
  if (last != null && scheduled !== null) {
    const today = dateNumber(nowMs);
    if (dateNumber(scheduled) === today && dateNumber(last) < today) return 'water';
  }
  return computeWateringStatus({
    plant: {
      species_slug: canonical(p.species),
      is_indoor: p.indoor,
      override_interval_days: p.interval,
    },
    lastWateredAt: last ?? null,
    nowMs,
    weather,
  });
}

/** When the plant next needs a look, or when it first needed water. Null without a watering to count from. */
export function dueAt(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()) {
  const moved = activeAdjustment(p, nowMs);
  if (moved) return moved.until;
  const check = activeSoilCheck(p, nowMs);
  if (check?.until != null) return check.until;
  const scheduled = scheduledAt(p, weather);
  if (!check) {
    const last = p.waterings.at(-1);
    return scheduled ?? (last == null ? null : last + restDays(p) * DAY);
  }
  // Dry soil can call for water before the schedule does, but never makes a late plant look on time.
  // A recheck date we gave postpones the schedule.
  const recheck = p.soilCheck?.recheck;
  return Math.min(check.at, recheck === undefined ? (scheduled ?? Infinity) : Math.max(recheck, scheduled ?? recheck));
}

/**
 * The next time status() changes by itself, and what it changes to. Null if it stays as it is.
 * An outdoor plant on the automatic schedule is worked out with the forecast given here.
 */
export function nextChange(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()) {
  const moved = activeAdjustment(p, nowMs);
  if (moved) return nowMs < moved.until ? { at: moved.until, state: 'check_soil' as const } : null;
  const last = p.waterings.at(-1);
  const scheduled = scheduledAt(p, weather);
  // Every moment at which status() can change. A check dated in the future starts counting then.
  const check = p.soilCheck && activeSoilCheck(p, Math.max(nowMs, p.soilCheck.at));
  const times = [p.soilCheck?.at, check?.until];
  if (last != null && scheduled === null) times.push(last + restDays(p) * DAY);
  else if (last != null && scheduled !== null) {
    const due = new Date(scheduled);
    const dueDayStarts = +new Date(due.getFullYear(), due.getMonth(), due.getDate());
    // Half the interval, the start of the due date and the end of the interval.
    times.push((last + scheduled) / 2, dueDayStarts, scheduled);
  }
  const current = status(p, weather, nowMs);
  for (const at of times.filter((t): t is number => t != null && t > nowMs).sort((a, b) => a - b)) {
    const state = status(p, weather, at);
    if (state !== current) return { at, state };
  }
  return null;
}

/** When the plant next needs care. Now, if it already does. Null if nothing is planned. */
export function nextCareAt(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()) {
  return status(p, weather, nowMs) === 'skip' ? (nextChange(p, weather, nowMs)?.at ?? null) : nowMs;
}

/** What a health check sends with the photo. Never the plant's name. */
export function careDetails(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()): DiagnoseCare {
  const today = dateNumber(nowMs);
  const ago = (at: number) => Math.min(3650, Math.max(0, today - dateNumber(at)));
  const next = nextCareAt(p, weather, nowMs);
  return {
    species_slug: p.species,
    indoor: p.indoor,
    interval_days: p.interval ?? baseDays(p),
    watered_days_ago: p.waterings
      .slice(-5)
      .reverse()
      .map((t) => ago(p.dateOnly?.[t] ? +new Date(p.dateOnly[t] + 'T12:00:00') : t)),
    next_care_in_days: next === null ? null : Math.min(90, Math.max(0, dateNumber(next) - today)),
    soil_check: p.soilCheck ? { feel: p.soilCheck.feel, days_ago: ago(p.soilCheck.at) } : null,
  };
}

// How many days a soil check outranks a photo. A starting guess for the field trial.
const RECENT_SOIL_DAYS = 2;
/** A recent soil check that doesn't fit a watering problem seen in a photo. */
export function soilDisagrees(p: Plant, cause: WaterProblem['cause'], nowMs = Date.now()) {
  const { soilCheck } = p;
  if (!soilCheck || nowMs < soilCheck.at || dateNumber(nowMs) - dateNumber(soilCheck.at) > RECENT_SOIL_DAYS) return null;
  return (soilCheck.feel === 'dry') === (cause === 'overwatering') ? soilCheck : null;
}

/** Move the next soil check: only later for overwatering, only sooner for underwatering. */
export function adjust(p: Plant, { cause, days }: WaterProblem, weather: WateringEngineWeather | null, at: number): Plant {
  if (days === undefined || soilDisagrees(p, cause, at)) return p;
  // Exact hours, like a soil check, so travel and clock changes can't shift it.
  const until = at + days * DAY;
  const planned = nextCareAt(p, weather, at);
  if (planned !== null && (cause === 'overwatering' ? until <= planned : until >= planned)) return p;
  return { ...p, adjustment: { cause, at, until } };
}

/** Today's date minus the date the plant was due. Null unless it needs water now. */
export function daysLate(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()) {
  if (status(p, weather, nowMs) !== 'water') return null;
  const due = dueAt(p, weather, nowMs);
  if (due === null) return 0;
  return Math.max(0, dateNumber(nowMs) - dateNumber(due));
}

const RANK = { water: 0, check_soil: 1, skip: 2 };
/** Needs water first (latest at the top), then Check soil, then the rest. Within each, whichever is due soonest. */
export function byUrgency(plants: Plant[], weather: WateringEngineWeather | null, nowMs = Date.now()) {
  return plants
    .map((p) => {
      const state = status(p, weather, nowMs);
      // All set shows when a plant next needs a look, so that is the order there.
      const due = (state === 'skip' && nextChange(p, weather, nowMs)?.at) || dueAt(p, weather, nowMs);
      return { p, rank: RANK[state], due: due ?? Infinity };
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        (a.due === b.due ? 0 : a.due - b.due) ||
        a.p.name.localeCompare(b.p.name),
    )
    .map(({ p }) => p);
}

// A watering logged by date keeps that date, even if the phone changes time zones.
export function wateringDay(time: number, dateOnly?: Plant['dateOnly']) {
  return dateOnly?.[time] ?? localDay(new Date(time));
}

export function week(waterings: number[], today = new Date(), dateOnly?: Plant['dateOnly']) {
  const dot = (today.getDay() + 6) % 7;
  const days = new Set(waterings.map((t) => wateringDay(t, dateOnly)));
  return Array.from({ length: 7 }, (_, i) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - dot + i, 12);
    return { date, today: i === dot, watered: days.has(localDay(date)) };
  });
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('plantcare-web', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('plants', { keyPath: 'id' });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  task: (store: IDBObjectStore, result: (value: T) => void) => void,
): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('plants', mode);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error || new Error('Garden write aborted'));
      task(tx.objectStore('plants'), (data) => {
        value = data;
      });
    });
  } finally {
    db.close();
  }
}
export function localDay(date: Date) {
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

// Local noon avoids UTC date shifts. Keep the date for display without inventing a time.
export function pastTime(day: string, today = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= localDay(today)) return null;
  const date = new Date(day + 'T12:00:00');
  return localDay(date) === day ? date.getTime() : null;
}

export function recordPast(p: Plant, day: string, today = new Date()): Plant {
  const time = pastTime(day, today);
  if (time == null || p.waterings.some((t) => wateringDay(t, p.dateOnly) === day))
    return p;
  return {
    ...p,
    waterings: [...p.waterings, time].sort((a, b) => a - b),
    dateOnly: { ...p.dateOnly, [time]: day },
    // The time of day is unknown, so a watering on the day of the check counts as newer.
    soilCheck: p.soilCheck && day < localDay(new Date(p.soilCheck.at)) ? p.soilCheck : undefined,
  };
}

export function yesterday(today = new Date()) {
  return localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12));
}

/** A new plant with the answer to "When did you last water it?". Call it when saving, so the days are current. */
export function withLastWatering(p: Plant, answer: string, day: string, now = new Date()): Plant {
  if (answer === 'today') return record(p, now.getTime());
  if (answer === 'yesterday') return recordPast(p, yesterday(now), now);
  return answer === 'other' ? recordPast(p, day, now) : p;
}

export const readGarden = () =>
  transaction<Plant[]>('readonly', (store, done) => {
    const req = store.getAll();
    req.onsuccess = () => done(req.result.sort((a: Plant, b: Plant) => a.name.localeCompare(b.name)));
  });
export const savePlant = (plant: Plant) =>
  transaction<void>('readwrite', (store) => {
    store.add(plant);
  });
/** Does nothing if the plant is already gone. */
export const deletePlant = (id: string) =>
  transaction<void>('readwrite', (store) => {
    store.delete(id);
  });
/** Save all of these plants, or none. A plant already in the garden is left alone unless `replace` is set. */
export const restorePlants = (incoming: Plant[], replace: boolean) =>
  transaction<{ added: number; replaced: number; kept: number }>('readwrite', (store, done) => {
    const result = { added: 0, replaced: 0, kept: 0 };
    done(result);
    for (const plant of incoming) {
      // Look again here. The garden may have changed since the person saw the preview.
      const req = store.getKey(plant.id);
      req.onsuccess = () => {
        const exists = req.result !== undefined;
        if (!exists || replace) store.put(plant);
        result[!exists ? 'added' : replace ? 'replaced' : 'kept']++;
      };
    }
  });
/** Leave `photo` out to keep the current one. Null removes it. */
export type Edit = Pick<Plant, 'name' | 'interval'> & Partial<Pick<Plant, 'photo'>>;
export function applyEdit(p: Plant, { name, interval, photo = p.photo }: Edit): Plant {
  // A new schedule is the owner's latest word.
  return { ...p, name, interval, photo, ...(interval !== p.interval && p.adjustment && { adjustment: undefined }) };
}
export function record(p: Plant, time: number): Plant {
  // An entry dated in the future (the phone clock was wrong) must not block new ones.
  if (p.waterings.some((t) => time >= t && time - t < 60_000))
    return p.soilCheck ? { ...p, soilCheck: undefined } : p;
  return { ...p, waterings: [...p.waterings, time].sort((a, b) => a - b), soilCheck: undefined };
}
/** Remove one watering. The same plant comes back if it is already gone. */
export function removeWatering(p: Plant, time: number): Plant {
  const index = p.waterings.indexOf(time);
  if (index < 0) return p;
  const waterings = p.waterings.filter((_, i) => i !== index);
  // Another watering at the same time still needs its date.
  if (p.dateOnly?.[time] === undefined || waterings.includes(time)) return { ...p, waterings };
  const { [time]: _, ...dateOnly } = p.dateOnly;
  return { ...p, waterings, dateOnly };
}
export function addCheck(p: Plant, check: HealthCheck): Plant {
  if (p.checks?.some(({ at }) => at === check.at)) return p;
  return { ...p, checks: [...(p.checks ?? []), check] };
}
export function removeCheck(p: Plant, at: number): Plant {
  if (!p.checks?.some((check) => check.at === at)) return p;
  return { ...p, checks: p.checks.filter((check) => check.at !== at) };
}
// Read and write in one transaction, so a second tab cannot undo a change.
const update = <T>(id: string, change: (p: Plant) => Plant, result: (before: Plant, after: Plant) => T) =>
  transaction<T>('readwrite', (store, done) => {
    const req = store.get(id);
    req.onsuccess = () => {
      if (!req.result) {
        store.transaction.abort();
        return;
      }
      const updated = change(req.result);
      if (updated !== req.result) store.put(updated);
      done(result(req.result, updated));
    };
  });
export const editPlant = (id: string, edit: Edit) =>
  update(
    id,
    (p) => applyEdit(p, edit),
    (_, plant) => plant,
  );
export const water = (id: string, day?: string) =>
  update(
    id,
    (p) => (day === undefined ? record(p, Date.now()) : recordPast(p, day)),
    (before, plant) => ({ plant, added: plant.waterings.length > before.waterings.length }),
  );
export const removeSavedWatering = (id: string, time: number) =>
  update(
    id,
    (p) => removeWatering(p, time),
    (before, plant) => ({ plant, removed: plant !== before }),
  );
export const saveSoilAnswer = (id: string, feel: SoilFeel) =>
  update(
    id,
    (p) => answerSoil(p, feel, Date.now()),
    (_, plant) => plant,
  );
export const saveCheck = (id: string, check: HealthCheck) =>
  update(
    id,
    (p) => addCheck(p, check),
    (_, plant) => plant,
  );
/** Keep a result about watering and move the next soil check in one step. */
export const saveWaterProblem = (
  id: string,
  check: HealthCheck,
  problem: WaterProblem,
  weather: WateringEngineWeather | null,
) =>
  update(
    id,
    (p) => addCheck(adjust(p, problem, weather, check.at), check),
    (before, after) => ({ before, after }),
  );
/** Go back to the dates from before a health check. A change made since then stays. */
export const switchBack = (id: string, at: number, earlier?: Adjustment) =>
  update(
    id,
    (p) => (p.adjustment?.at === at ? { ...p, adjustment: earlier } : p),
    (before, plant) => ({ plant, switched: plant !== before }),
  );
export const deleteCheck = (id: string, at: number) =>
  update(
    id,
    (p) => removeCheck(p, at),
    (_, plant) => plant,
  );
/** Put back an earlier check exactly as it was. */
export const restoreSoilCheck = (id: string, soilCheck: Plant['soilCheck']) =>
  update(
    id,
    (p) => ({ ...p, soilCheck }),
    (_, plant) => plant,
  );

export type Change = { before: Plant; after: Plant };
/** Change several plants in one transaction, so either all of them are saved or none. */
const updateAll = (ids: string[], change: (p: Plant) => Plant) =>
  transaction<Change[]>('readwrite', (store, done) => {
    const changes: Change[] = [];
    done(changes);
    for (const id of ids) {
      const req = store.get(id);
      req.onsuccess = () => {
        if (!req.result) {
          store.transaction.abort();
          return;
        }
        const after = change(req.result);
        if (after !== req.result) store.put(after);
        changes.push({ before: req.result, after });
      };
    }
  });
export const waterAll = (ids: string[], nowMs = Date.now()) => updateAll(ids, (p) => record(p, nowMs));
export const checkSoil = (id: string, feel: SoilFeel) =>
  updateAll([id], (p) => answerSoil(p, feel, Date.now()));

/** Put back what a change did, and keep anything recorded since. */
export function revert(p: Plant, { before, after }: Change): Plant {
  const added = after.waterings.filter((t) => !before.waterings.includes(t));
  const newer = p.waterings.some((t) => !after.waterings.includes(t));
  return {
    ...p,
    waterings: p.waterings.filter((t) => !added.includes(t)),
    soilCheck: newer || p.soilCheck?.at !== after.soilCheck?.at ? p.soilCheck : before.soilCheck,
  };
}
export const undo = (changes: Change[]) =>
  updateAll(
    changes.map(({ after }) => after.id),
    (p) => revert(p, changes.find(({ after }) => after.id === p.id)!),
  );
