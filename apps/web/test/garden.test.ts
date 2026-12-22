import { expect, test } from 'bun:test';
import { status, baseDays, record, recordPast, pastTime, week, type Plant } from '../src/garden';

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
