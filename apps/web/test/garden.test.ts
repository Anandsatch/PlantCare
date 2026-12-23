import { expect, test } from 'bun:test';
import {
  activeSoilCheck,
  baseDays,
  byUrgency,
  daysLate,
  pastTime,
  record,
  recordPast,
  revert,
  status,
  week,
  type Plant,
  type SoilFeel,
} from '../src/garden';

const plant: Plant = {
  id: 'a',
  name: 'Alba',
  species: 'pothos',
  label: 'Pothos',
  indoor: false,
  interval: null,
  photo: null,
  waterings: [0],
};
const day = 86400000;
test('picker names use the watering table', () => {
  expect(baseDays(plant)).toBe(10);
  expect(baseDays({ ...plant, species: 'snake_plant' })).toBe(14);
  expect(baseDays({ ...plant, species: 'dracaena_trifasciata' })).toBe(14);
  expect(baseDays({ ...plant, species: 'spathiphyllum' })).toBe(5);
  expect(status({ ...plant, species: 'species_unknown' }, null, 20 * day)).toBe('check_soil');
  expect(status({ ...plant, waterings: [] }, null, 20 * day)).toBe('check_soil');
});
test('elapsed days survive DST and timezone changes', () => {
  const t = Date.parse('2026-03-07T12:00:00-05:00');
  const p = { ...plant, interval: 1, waterings: [t] };
  expect(status(p, null, t + day / 2 - 1)).toBe('skip');
  expect(status(p, null, t + day / 2)).toBe('check_soil');
  expect(status(p, null, Date.parse('2026-03-08T12:00:00-04:00'))).toBe('check_soil');
  expect(status(p, null, Date.parse('2026-03-09T02:00:00+09:00'))).toBe('water');
});
test('rain and heat adjust outdoor care only', () => {
  const forecast = (mm: number, temp: number): NonNullable<Parameters<typeof status>[1]> => {
    const sample = { precipitation_sum_mm: mm, temperature_max_c: temp };
    return { daily: [sample, sample] };
  };
  expect(status(plant, forecast(3, 30), 10 * day)).toBe('check_soil');
  expect(status(plant, forecast(2.5, 30), 10 * day)).toBe('water');
  expect(status(plant, forecast(0, 31), 9 * day)).toBe('water');
  expect(status({ ...plant, indoor: true }, forecast(3, 30), 10 * day)).toBe('water');
  expect(status({ ...plant, interval: 10 }, forecast(3, 30), 10 * day)).toBe('water');
});
test('rapid waterings cannot create an extra entry', () => {
  expect(record(plant, 1000)).toBe(plant);
  expect(record(plant, day).waterings).toEqual([0, day]);
});
test('a future-dated entry does not block new waterings', () => {
  const p = { ...plant, waterings: [5 * day] };
  const saved = record(p, 2 * day);
  expect(saved.waterings).toEqual([2 * day, 5 * day]);
  expect(record(saved, 2 * day + 1000)).toBe(saved);
});
test('ledger uses local days on either side of midnight and Monday boundary', () => {
  const t = new Date(2026, 11, 8, 0, 5);
  const w = week([+new Date(2026, 11, 7, 23, 55), +t, +new Date(2026, 11, 6)], t);
  expect(w.filter((d) => d.watered).map((d) => d.date.getDay())).toEqual([1, 2]);
  expect(w[1].today).toBe(true);
});

test('past entries use local dates, preserve a newer watering and reject duplicates', () => {
  const today = new Date(2026, 2, 10, 9);
  const yesterday = new Date(2026, 2, 9, 23);
  const before = { ...plant, waterings: [+yesterday] };
  const saved = recordPast(before, '2026-03-08', today);
  expect(saved.waterings).toEqual([+new Date(2026, 2, 8, 12), +yesterday]);
  expect(recordPast(saved, '2026-03-08', today)).toBe(saved);
  expect(recordPast(saved, '2026-03-09', today)).toBe(saved);
  expect(status(saved, null, +today)).toBe('skip');
  for (const day of ['2026-03-10', '2026-03-11', '2026-02-29', '', 'invalid'])
    expect(pastTime(day, today)).toBeNull();
});
test('logging a missed watering updates care even without an earlier history', () => {
  const today = new Date(2026, 2, 10, 9);
  const first = recordPast({ ...plant, waterings: [] }, '2026-02-22', today);
  expect(status(first, null, +today)).toBe('water');
  const latest = recordPast(first, '2026-03-09', today);
  expect(status(latest, null, +today)).toBe('skip');
  expect(week(latest.waterings, today)[0].watered).toBe(true);
});
test('a watering logged by date keeps its day after the phone changes time zones', () => {
  // Noon on 16 December in Sydney is still 15 December in New York.
  const time = Date.parse('2026-12-16T12:00:00+11:00');
  const today = new Date(2026, 11, 18, 9);
  const days = week([time], today, { [time]: '2026-12-16' }).filter((d) => d.watered);
  expect(days.map((d) => d.date.getDate())).toEqual([16]);
});

const checked = (feel: SoilFeel, at: number, more: Partial<Plant> = {}): Plant => ({
  ...plant,
  ...more,
  soilCheck: { feel, at },
});
test('damp and wet soil wait for a share of the interval, to the millisecond', () => {
  for (const [species, damp, wet] of [
    ['peace_lily', 2, 3],
    ['monstera_deliciosa', 2, 4],
    ['pothos', 3, 5],
    ['snake_plant', 4, 7],
    ['species_unknown', 3, 5],
  ] as const)
    for (const [feel, days] of [
      ['damp', damp],
      ['wet', wet],
    ] as const) {
      const at = 40 * day;
      const p = checked(feel, at, { species });
      expect(activeSoilCheck(p, at)?.until).toBe(at + days * day);
      expect(status(p, null, at)).toBe('skip');
      expect(status(p, null, at + days * day - 1)).toBe('skip');
      // Past the full interval, but the soil was not dry when last seen.
      expect(status(p, null, at + days * day)).toBe('check_soil');
    }
});
test('dry soil means water until a watering is logged, whatever the forecast', () => {
  const rain = { precipitation_sum_mm: 9, temperature_max_c: 20 };
  const p = checked('dry', day);
  expect(status(p, { daily: [rain, rain] }, day)).toBe('water');
  expect(status(p, null, 90 * day)).toBe('water');
  const watered = record(p, 2 * day);
  expect(watered.soilCheck).toBeUndefined();
  expect(status(watered, null, 2 * day)).toBe('skip');
});
test('a soil check adds no watering and a repeated tap still clears it', () => {
  const p = checked('dry', 1000);
  expect(p.waterings).toEqual(plant.waterings);
  const again = record(p, 2000);
  expect(again.waterings).toEqual([0]);
  expect(again.soilCheck).toBeUndefined();
});
test('a past watering clears a check from that day or earlier, but not a later check', () => {
  const today = new Date(2026, 2, 10, 9);
  const at = +new Date(2026, 2, 8, 15);
  const p = checked('dry', at);
  // Logged by date, so stored as noon, although it followed the 3 pm check.
  expect(recordPast(p, '2026-03-08', today).soilCheck).toBeUndefined();
  expect(recordPast(p, '2026-03-09', today).soilCheck).toBeUndefined();
  expect(recordPast(p, '2026-03-07', today).soilCheck).toEqual({ feel: 'dry', at });
});
test('soil waits use elapsed time across DST and time zones, and ignore future checks', () => {
  const at = Date.parse('2026-03-07T12:00:00-05:00');
  const p = checked('damp', at, { species: 'monstera_deliciosa' });
  expect(status(p, null, Date.parse('2026-03-09T12:59:59-04:00'))).toBe('skip');
  expect(status(p, null, Date.parse('2026-03-09T13:00:00-04:00'))).toBe('check_soil');
  expect(status(p, null, Date.parse('2026-03-10T02:00:00+09:00'))).toBe('check_soil');
  expect(activeSoilCheck(p, at - 1)).toBeNull();
});

test('days late is today’s date minus the due date', () => {
  const p = { ...plant, waterings: [+new Date(2026, 2, 1, 15)] }; // Pothos, due March 11 at 3 pm.
  expect(daysLate(p, null, +new Date(2026, 2, 11, 14))).toBeNull();
  expect(daysLate(p, null, +new Date(2026, 2, 11, 16))).toBe(0);
  // The date changed, although only nine hours have passed.
  expect(daysLate(p, null, +new Date(2026, 2, 12, 0, 5))).toBe(1);
  expect(daysLate(p, null, +new Date(2026, 2, 14, 9))).toBe(3);
  // Rain gives an outdoor plant two more days, so it is less late.
  const rainy = { precipitation_sum_mm: 9, temperature_max_c: 10 };
  expect(daysLate(p, { daily: [rainy, rainy] }, +new Date(2026, 2, 14, 16))).toBe(1);
  expect(daysLate({ ...p, indoor: true }, { daily: [rainy, rainy] }, +new Date(2026, 2, 14, 16))).toBe(3);
});
test('dry soil counts from the check or the schedule, whichever came first', () => {
  const now = +new Date(2026, 2, 14, 9);
  const watered = [+new Date(2026, 2, 1, 8)]; // Due March 11.
  const dry = (date: number) => ({ feel: 'dry' as const, at: +new Date(2026, 2, date, 8) });
  expect(daysLate({ ...plant, waterings: watered, soilCheck: dry(9) }, null, now)).toBe(5);
  expect(daysLate({ ...plant, waterings: watered, soilCheck: dry(14) }, null, now)).toBe(3);
  expect(daysLate({ ...plant, waterings: [], soilCheck: dry(12) }, null, now)).toBe(2);
});
test('the garden is ordered by urgency', () => {
  const now = 100 * day;
  const make = (name: string, ago: number | null, change: Partial<Plant> = {}): Plant => ({
    ...plant, name, waterings: ago === null ? [] : [now - ago * day], ...change,
  });
  const list = [
    make('Skip', 1),
    make('Skip sooner', 4),
    make('Never watered', null),
    make('Check', 6),
    make('Check sooner', 9),
    make('Due today', 10),
    make('Late', 13),
    // Watered longest ago, but on a longer schedule, so less late.
    make('Slow and late', 16, { species: 'snake_plant' }),
  ];
  expect(byUrgency(list, null, now).map((p) => p.name)).toEqual([
    'Late', 'Slow and late', 'Due today', 'Check sooner', 'Check', 'Never watered', 'Skip sooner', 'Skip',
  ]);
  expect(list[0].name).toBe('Skip');
});
test('undo restores what changed and keeps newer entries', () => {
  const before = checked('dry', 5 * day);
  const after = record(before, 6 * day);
  expect(revert(after, { before, after })).toEqual(before);
  const newer = record(after, 7 * day);
  expect(revert(newer, { before, after }).waterings).toEqual([0, 7 * day]);
  // The old dry check must not make a plant watered since then look thirsty.
  expect(revert(newer, { before, after }).soilCheck).toBeUndefined();
  const damp = checked('damp', 8 * day);
  expect(revert(damp, { before: plant, after: damp }).soilCheck).toBeUndefined();
  expect(revert(checked('wet', 9 * day), { before: plant, after: damp }).soilCheck?.feel).toBe('wet');
});
