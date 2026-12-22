import { SPECIES_CATALOG } from '../../mobile/src/screens/speciesCatalog';
import { computeWateringStatus, type WateringEngineWeather } from '../../mobile/src/watering/engine';
import { getIntervalDays } from '../../mobile/src/watering/species';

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
export function status(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()) {
  return computeWateringStatus({
    plant: {
      species_slug: canonical(p.species),
      is_indoor: p.indoor,
      override_interval_days: p.interval,
    },
    lastWateredAt: p.waterings.at(-1) ?? null,
    nowMs,
    weather,
  });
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
  };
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
export function record(p: Plant, time: number): Plant {
  // An entry dated in the future (the phone clock was wrong) must not block new ones.
  if (p.waterings.some((t) => time >= t && time - t < 60_000)) return p;
  return { ...p, waterings: [...p.waterings, time].sort((a, b) => a - b) };
}
export const water = (id: string, day?: string) =>
  transaction<{ plant: Plant; added: boolean }>('readwrite', (store, done) => {
    const req = store.get(id);
    req.onsuccess = () => {
      if (!req.result) {
        store.transaction.abort();
        return;
      }
      const updated = day === undefined ? record(req.result, Date.now()) : recordPast(req.result, day);
      if (updated !== req.result) store.put(updated);
      done({ plant: updated, added: updated !== req.result });
    };
  });
