import { expect, test } from 'bun:test';
import { daysLate, status, withLastWatering, yesterday, type Plant } from '../src/garden';

const fresh: Plant = {
  id: 'a',
  name: 'Alba',
  species: 'pothos',
  label: 'Pothos',
  indoor: true,
  interval: null,
  photo: null,
  waterings: [],
};
const now = new Date(2026, 11, 24, 9, 30);
const noon = (month: number, date: number, year = 2026) => +new Date(year, month - 1, date, 12);

test('no answer and Not sure save a plant with no waterings', () => {
  expect(withLastWatering(fresh, '', '', now)).toBe(fresh);
  expect(withLastWatering(fresh, 'unknown', '2026-12-01', now)).toBe(fresh);
  expect(status(fresh, null, +now)).toBe('check_soil');
});
test('Today is a normal watering at the moment of saving', () => {
  const p = withLastWatering(fresh, 'today', '2026-12-01', now);
  expect(p.waterings).toEqual([+now]);
  expect(p.dateOnly).toBeUndefined();
  expect(status(p, null, +now)).toBe('skip');
});
test('Yesterday is known by date only and is worked out when saving', () => {
  const p = withLastWatering(fresh, 'yesterday', '2026-12-01', now);
  expect(p.waterings).toEqual([noon(12, 23)]);
  expect(p.dateOnly).toEqual({ [noon(12, 23)]: '2026-12-23' });
  expect(status(p, null, +now)).toBe('skip');
  const later = withLastWatering(fresh, 'yesterday', '', new Date(2026, 11, 25, 0, 1));
  expect(later.dateOnly).toEqual({ [noon(12, 24)]: '2026-12-24' });
});
test('yesterday crosses months, years and clock changes', () => {
  expect(yesterday(new Date(2027, 0, 1, 0, 0))).toBe('2026-12-31');
  expect(yesterday(new Date(2026, 2, 9, 0, 30))).toBe('2026-03-08');
  expect(yesterday(new Date(2026, 10, 1, 23, 30))).toBe('2026-10-31');
});
test('Another day is known by date only and can leave the plant late', () => {
  const p = withLastWatering(fresh, 'other', '2026-12-11', now);
  expect(p.waterings).toEqual([noon(12, 11)]);
  expect(p.dateOnly).toEqual({ [noon(12, 11)]: '2026-12-11' });
  expect(status(p, null, +now)).toBe('water');
  expect(daysLate(p, null, +now)).toBe(3);
});
test('an empty, invalid, today or future date adds no watering', () => {
  for (const day of ['', 'soon', '2026-02-30', '2026-12-24', '2027-01-01'])
    expect(withLastWatering(fresh, 'other', day, now)).toBe(fresh);
});
