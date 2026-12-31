import { expect, test } from 'bun:test';
import { createBackup, parseBackup } from '../src/backup';
import {
  activeAdjustment,
  adjust,
  answerSoil,
  applyEdit,
  careDetails,
  daysLate,
  dueAt,
  nextCareAt,
  nextChange,
  record,
  recordPast,
  removeWatering,
  soilDisagrees,
  status,
  type Plant,
} from '../src/garden';
import { nextCare } from '../src/next-care';
import { analyzePhoto, interpretPhoto } from '../src/photos';

const at = (month: number, day: number, hour = 12) => +new Date(2026, month - 1, day, hour);
const now = at(6, 10);
const plant: Plant = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Fern',
  species: 'pothos',
  label: 'Pothos',
  indoor: true,
  interval: null, // Pothos: every 10 days.
  photo: null,
  waterings: [at(6, 2)],
};
const over = (days?: number) => ({ cause: 'overwatering' as const, days });
const under = (days?: number) => ({ cause: 'underwatering' as const, days });

test('overwatering moves the next soil check later, by whole days', () => {
  const moved = adjust(plant, over(6), null, now);
  expect(moved.adjustment).toEqual({ cause: 'overwatering', at: now, until: at(6, 16) });
  expect({ ...moved, adjustment: undefined }).toEqual({ ...plant, adjustment: undefined });
  // It would have been due on June 12.
  expect(status(plant, null, at(6, 13))).toBe('water');
  expect(status(moved, null, at(6, 13))).toBe('skip');
  expect(status(moved, null, at(6, 16, 11))).toBe('skip');
  expect(status(moved, null, at(6, 16))).toBe('check_soil');
  // It keeps asking until someone answers. It never turns into Water today by itself.
  expect(status(moved, null, at(6, 30))).toBe('check_soil');
  expect(nextChange(moved, null, now)).toEqual({ at: at(6, 16), state: 'check_soil' });
  expect(nextCare(moved, null, now)).toBe('Check the soil Jun 16');
  expect(dueAt(moved, null, now)).toBe(at(6, 16));
});

test('underwatering brings the next soil check forward', () => {
  const fresh = { ...plant, waterings: [at(6, 9)] };
  expect(status(fresh, null, now)).toBe('skip');
  const today = adjust(fresh, under(0), null, now);
  expect(status(today, null, now)).toBe('check_soil');
  const tomorrow = adjust(fresh, under(1), null, now);
  expect(status(tomorrow, null, now)).toBe('skip');
  expect(status(tomorrow, null, at(6, 11))).toBe('check_soil');
});

test('a date never moves the wrong way', () => {
  const fresh = { ...plant, waterings: [now - 1000], interval: 20 };
  const planned = nextCareAt(fresh, null, now)!;
  expect(planned).toBe(now - 1000 + 10 * 86_400_000);
  expect(adjust(fresh, over(5), null, now)).toBe(fresh);
  const late = { ...plant, waterings: [at(5, 1)] };
  expect(status(late, null, now)).toBe('water');
  expect(adjust(late, under(0), null, now)).toBe(late);
  expect(adjust(late, under(2), null, now)).toBe(late);
  expect(adjust(plant, over(), null, now)).toBe(plant);
});

test('a second result builds on the first', () => {
  const first = adjust(plant, over(10), null, now);
  expect(adjust(first, over(5), null, at(6, 11))).toBe(first);
  expect(adjust(first, under(0), null, at(6, 11)).adjustment?.cause).toBe('underwatering');
});

test('waiting as told is not late, and later dates follow the usual schedule', () => {
  const moved = adjust(plant, over(6), null, now);
  const dry = answerSoil(moved, 'dry', at(6, 16));
  expect(activeAdjustment(dry, at(6, 16))).toBeNull();
  expect(status(dry, null, at(6, 16))).toBe('water');
  expect(daysLate(dry, null, at(6, 16))).toBe(0);
  expect(daysLate(dry, null, at(6, 18))).toBe(2);
  const watered = record(dry, at(6, 16, 13));
  const plain = record(plant, at(6, 16, 13));
  for (let day = 17; day <= 29; day++) expect(status(watered, null, at(6, day))).toBe(status(plain, null, at(6, day)));
  expect(status(answerSoil(moved, 'wet', at(6, 16)), null, at(6, 17))).toBe('skip');
});

test('a watering ends it, and taking that watering back restores it', () => {
  const moved = adjust(plant, over(6), null, now);
  const watered = record(moved, at(6, 11));
  expect(activeAdjustment(watered, at(6, 11))).toBeNull();
  expect(activeAdjustment(removeWatering(watered, at(6, 11)), at(6, 12))).toEqual(moved.adjustment!);
  // The day before the check says nothing new. The day of the check might.
  expect(activeAdjustment(recordPast(moved, '2026-06-09', new Date(at(6, 12))), at(6, 12))).not.toBeNull();
  expect(activeAdjustment(recordPast(moved, '2026-06-10', new Date(at(6, 12))), at(6, 12))).toBeNull();
});

test('it overrides the owner’s schedule without changing it, until they set a new one', () => {
  const own = { ...plant, interval: 9 };
  const moved = adjust(own, over(6), null, now);
  expect(moved.interval).toBe(9);
  expect(status(moved, null, at(6, 13))).toBe('skip');
  expect(applyEdit(moved, { name: 'Ivy', interval: 9 }).adjustment).toBeDefined();
  expect(applyEdit(moved, { name: 'Ivy', interval: 4 }).adjustment).toBeUndefined();
});

test('a soil check from the last 2 days outranks the photo', () => {
  const felt = (feel: 'dry' | 'damp' | 'wet', time: number) => ({ ...plant, soilCheck: { feel, at: time } });
  expect(adjust(felt('dry', at(6, 8)), over(6), null, now)).toEqual(felt('dry', at(6, 8)));
  expect(soilDisagrees(felt('dry', at(6, 8)), 'overwatering', now)?.feel).toBe('dry');
  expect(soilDisagrees(felt('damp', at(6, 9)), 'underwatering', now)?.feel).toBe('damp');
  expect(soilDisagrees(felt('wet', at(6, 9)), 'overwatering', now)).toBeNull();
  expect(soilDisagrees(felt('dry', at(6, 9)), 'underwatering', now)).toBeNull();
  expect(soilDisagrees(felt('dry', at(6, 7, 23)), 'overwatering', now)).toBeNull();
  expect(adjust(felt('dry', at(6, 7)), over(6), null, now).adjustment).toBeDefined();
});

test('the details sent hold days and codes, never the name', () => {
  const details = careDetails(
    {
      ...plant,
      waterings: [1, 2, 3, 4, 5, 6].map((d) => at(6, d)),
      soilCheck: { feel: 'wet', at: at(6, 9) },
    },
    null,
    now,
  );
  expect(details).toMatchObject({
    species_slug: 'pothos',
    indoor: true,
    interval_days: 10,
    watered_days_ago: [4, 5, 6, 7, 8],
    soil_check: { feel: 'wet', days_ago: 1 },
  });
  expect(JSON.stringify(details)).not.toContain('Fern');
  expect(careDetails({ ...plant, species: 'cactus', waterings: [] }, null, now)).toMatchObject({
    interval_days: null, watered_days_ago: [], next_care_in_days: 0, soil_check: null,
  });
});

const wire = (data: object) => ({
  ok: true,
  kind: 'success',
  data: { source: 'free', confidence: 85, disease_slug: 'overwatering', disease_label: 'Overwatering', fix_steps: ['Wait.'], ...data },
});
test('only a clear result about water carries a problem', () => {
  expect(interpretPhoto('diagnose', wire({ next_soil_check_days: 6 })).water).toEqual({ cause: 'overwatering', days: 6 });
  for (const days of [undefined, null, '6', 2.5, -1, 15])
    expect(interpretPhoto('diagnose', wire({ next_soil_check_days: days })).water).toEqual({ cause: 'overwatering' });
  for (const other of [{ confidence: 69 }, { disease_slug: 'spider_mites' }, { disease_slug: 'healthy' }])
    expect(interpretPhoto('diagnose', wire({ next_soil_check_days: 6, ...other })).water).toBeUndefined();
});

test('the photo goes alone unless there are details', async () => {
  const sent: FormData[] = [];
  const request = (async (_: string, init: RequestInit) => {
    sent.push(init.body as FormData);
    return Response.json(wire({}));
  }) as unknown as typeof fetch;
  const photo = new Blob(['x'], { type: 'image/jpeg' });
  const { signal } = new AbortController();
  await analyzePhoto('diagnose', photo, signal, request);
  const details = careDetails(plant, null, now);
  await analyzePhoto('diagnose', photo, signal, request, undefined, details);
  expect([...sent[0].keys()]).toEqual(['image']);
  expect([...sent[1].keys()]).toEqual(['image', 'care']);
  expect(JSON.parse(String(sent[1].get('care')))).toEqual(details);
});

test('a backup keeps the moved date and refuses a broken one', async () => {
  const moved = adjust(plant, over(6), null, now);
  expect(await parseBackup(createBackup([moved]))).toEqual([moved]);
  const text = await createBackup([moved]).text();
  for (const broken of [text.replace('"overwatering"', '"rain"'), text.replace(/"until":\d+/, '"until":1')])
    expect(parseBackup(new Blob([broken]))).rejects.toThrow('damaged');
});

test('a move within the same day is no move', () => {
  const at = +new Date(2026, 11, 31, 9);
  const day = 86_400_000;
  // The next look is already planned for Jan 9, earlier in the day.
  const p = { id: 'a', name: 'Ivy', species: 'pothos', label: 'Pothos', indoor: true, interval: null, photo: null, waterings: [],
    adjustment: { cause: 'overwatering' as const, at: at - 1000, until: at + 9 * day - 1000 } };
  expect(adjust(p, { cause: 'overwatering', days: 9 }, null, at)).toBe(p);
  expect(adjust(p, { cause: 'overwatering', days: 10 }, null, at).adjustment?.until).toBe(at + 10 * day);
});
