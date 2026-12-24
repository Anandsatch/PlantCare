import { expect, test } from 'bun:test';
import {
  daysLate,
  dueAt,
  record,
  recordPast,
  removeWatering,
  status,
  week,
  type Plant,
} from '../src/garden';

const day = 86_400_000;
const start = new Date(2026, 2, 1, 9).getTime();
const plant: Plant = {
  id: 'a',
  name: 'Alba',
  species: 'pothos',
  label: 'Pothos',
  indoor: true,
  interval: null,
  photo: null,
  waterings: [start, start + 5 * day, start + 12 * day],
};

test('removing the newest entry goes back to the one before it', () => {
  const now = start + 16 * day;
  expect(status(plant, null, now)).toBe('skip');
  const after = removeWatering(plant, start + 12 * day);
  expect(after).toEqual({ ...plant, waterings: [start, start + 5 * day] });
  expect(dueAt(after, null, now)).toBe(start + 15 * day);
  expect(status(after, null, now)).toBe('water');
  expect(daysLate(after, null, now)).toBe(1);
});

test('removing an older entry leaves the schedule alone', () => {
  const after = removeWatering(plant, start);
  expect(after.waterings).toEqual([start + 5 * day, start + 12 * day]);
  expect(dueAt(after, null, start + 13 * day)).toBe(dueAt(plant, null, start + 13 * day));
  expect(plant.waterings).toHaveLength(3);
});

test('removing the only entry leaves a plant that was never watered', () => {
  const after = removeWatering({ ...plant, waterings: [start] }, start);
  expect(after.waterings).toEqual([]);
  expect(status(after, null, start + day)).toBe('check_soil');
  expect(dueAt(after, null, start + day)).toBeNull();
  expect(daysLate(after, null, start + day)).toBeNull();
  expect(week(after.waterings, new Date(start)).some((d) => d.watered)).toBe(false);
});

test('a species without a schedule rests from the watering that is left', () => {
  const cactus = { ...plant, species: 'cactus' };
  const after = removeWatering(cactus, start + 12 * day);
  expect(dueAt(after, null, start + 13 * day)).toBe(start + 19 * day);
  const never = removeWatering({ ...cactus, waterings: [start] }, start);
  expect(status(never, null, start + day)).toBe('check_soil');
  expect(dueAt(never, null, start + day)).toBeNull();
});

test('an entry logged by date takes its date with it', () => {
  const today = new Date(2026, 2, 20);
  const both = recordPast(recordPast(plant, '2026-03-08', today), '2026-03-09', today);
  const time = new Date(2026, 2, 8, 12).getTime();
  const after = removeWatering(both, time);
  expect(after.waterings).not.toContain(time);
  expect(after.dateOnly).toEqual({ [new Date(2026, 2, 9, 12).getTime()]: '2026-03-09' });
  expect(recordPast(after, '2026-03-08', today).waterings).toContain(time);
});

test('only one of two entries with the same time goes, and the other keeps its date', () => {
  const twice = { ...plant, waterings: [start, start], dateOnly: { [start]: '2026-03-01' } };
  const once = removeWatering(twice, start);
  expect(once.waterings).toEqual([start]);
  expect(once.dateOnly).toEqual({ [start]: '2026-03-01' });
  expect(removeWatering(once, start)).toEqual({ ...plant, waterings: [], dateOnly: {} });
});

test('a second tap on a removed entry changes nothing', () => {
  const after = removeWatering(plant, start);
  expect(removeWatering(after, start)).toBe(after);
  expect(removeWatering(plant, start + 1)).toBe(plant);
});

test('a soil check cleared by a watering does not come back', () => {
  const checked: Plant = { ...plant, soilCheck: { feel: 'damp', at: start + 13 * day } };
  const watered = record(checked, start + 14 * day);
  expect(removeWatering(watered, start + 14 * day).soilCheck).toBeUndefined();
  // A check made since the watering is still true.
  expect(removeWatering(checked, start).soilCheck).toEqual(checked.soilCheck);
});
