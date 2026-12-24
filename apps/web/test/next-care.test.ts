import { afterAll, describe, expect, test } from 'bun:test';
import { activeSoilCheck, byUrgency, nextChange, status, type Plant, type SoilFeel } from '../src/garden';
import { nextCare } from '../src/next-care';

const originalZone = process.env.TZ;
afterAll(() => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});

const DAY = 86_400_000;
const HOUR = 3_600_000;
const plant: Plant = {
  id: 'a',
  name: 'Alba',
  species: 'pothos',
  label: 'Pothos',
  indoor: true,
  interval: null,
  photo: null,
  waterings: [],
};
type Weather = Parameters<typeof status>[1];
const forecast = (mm: number, temp: number): Weather => {
  const sample = { precipitation_sum_mm: mm, temperature_max_c: temp };
  return { daily: [sample, sample] };
};
const rain = forecast(10, 20);
const heat = forecast(0, 35);
/** A time on the phone's clock, in whichever zone is set. Months count from 1. */
const local = (month: number, day: number, hour = 12, minute = 0) =>
  +new Date(2026, month - 1, day, hour, minute);
const midnights = (from: number, to: number) => {
  const times: number[] = [];
  const date = new Date(from);
  for (let i = 1; ; i++) {
    const time = +new Date(date.getFullYear(), date.getMonth(), date.getDate() + i);
    if (time >= to) return times;
    times.push(time - 1, time);
  }
};

/** status() must hold its current value until the returned time, then be the returned state. */
function verify(p: Plant, weather: Weather, now: number) {
  const current = status(p, weather, now);
  const next = nextChange(p, weather, now);
  const end = next ? next.at : now + 200 * DAY;
  const between = [now, ...midnights(now, end)];
  for (let i = 1; i < 8; i++) between.push(now + Math.floor(((end - now) * i) / 8));
  if (next) between.push(next.at - 1);
  const wrong = between.find((t) => status(p, weather, t) !== current);
  const failed =
    wrong !== undefined ||
    (next !== null && (next.at <= now || next.state === current || status(p, weather, next.at) !== next.state));
  if (failed)
    throw new Error(JSON.stringify({ zone: process.env.TZ, p, weather, now, current, next, wrong }));
  checkLine(p, weather, now);
}

const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
/** The line never names a day before today, and stays quiet when water is needed. */
function checkLine(p: Plant, weather: Weather, now: number) {
  const line = nextCare(p, weather, now);
  if (status(p, weather, now) === 'water') expect(line).toBe('');
  const named = / ([A-Z][a-z]{2}) (\d+)$/.exec(line);
  if (!named) return;
  const today = new Date(now);
  let date = new Date(today.getFullYear(), months.indexOf(named[1]!), Number(named[2]));
  // A date early in the year, read late in the year, means next year.
  if (today.getMonth() - date.getMonth() > 6) date.setFullYear(today.getFullYear() + 1);
  if (date <= today) throw new Error(JSON.stringify({ zone: process.env.TZ, p, now, line }));
}

// Watering times that put the half and full intervals near midnight and clock changes.
const wateredAt = () => [
  local(3, 6, 23, 30),
  local(3, 28, 2, 30),
  local(9, 25, 0, 10),
  local(10, 31, 0, 30),
  // 25-hour days, where a 1 day interval ends on the date it started.
  local(11, 1, 0, 30),
  local(4, 5, 0, 30),
];
function scenarios(p: Plant) {
  for (const weather of p.indoor ? [null] : [null, rain, heat])
    for (const last of wateredAt()) {
      const watered = { ...p, waterings: [last] };
      for (const after of [0, HOUR, 0.75 * DAY, 3 * DAY, 9 * DAY]) verify(watered, weather, last + after);
      for (const feel of ['dry', 'damp', 'wet'] as SoilFeel[]) {
        const checked = { ...watered, soilCheck: { feel, at: last + 2 * DAY } };
        const until = activeSoilCheck(checked, last + 2 * DAY)!.until;
        // Before the answer too: the phone clock was wrong when it was saved.
        for (const now of [last + DAY, last + 2 * DAY, (until ?? last + 4 * DAY) - 1, until ?? last + 5 * DAY])
          verify(checked, weather, now);
      }
    }
}

for (const zone of [
  'America/New_York',
  'America/Los_Angeles',
  'Pacific/Auckland',
  'Asia/Kolkata',
  'America/Santiago', // Its clocks change at midnight.
]) {
  describe(zone, () => {
    const use = () => {
      process.env.TZ = zone;
    };
    test('own schedules from 1 to 90 days agree with status', () => {
      use();
      for (let interval = 1; interval <= 90; interval++)
        for (const indoor of [true, false]) scenarios({ ...plant, indoor, interval });
    }, 60_000);
    test('species schedules and resting species agree with status', () => {
      use();
      for (const species of [
        'pothos',
        'snake_plant',
        'peace_lily',
        'monstera_deliciosa',
        'aloe_vera',
        'cactus',
        'boston_fern',
        'species_unknown',
      ])
        for (const indoor of [true, false]) scenarios({ ...plant, species, indoor });
    }, 60_000);
    test('a schedule goes from All set to Check soil to water day', () => {
      use();
      const p = { ...plant, interval: 8, waterings: [local(12, 20, 15)] };
      expect(nextChange(p, null, local(12, 21))).toEqual({ at: local(12, 24, 15), state: 'check_soil' });
      expect(nextChange(p, null, local(12, 25))).toEqual({ at: local(12, 28, 0), state: 'water' });
      expect(nextChange(p, null, local(12, 28))).toBeNull();
      expect(nextCare(p, null, local(12, 21))).toBe('Check the soil Dec 24');
      expect(nextCare(p, null, local(12, 25))).toBe('Water due Dec 28');
      expect(nextCare(p, null, local(12, 28))).toBe('');
    });
    test('uses tomorrow and later today', () => {
      use();
      const p = { ...plant, interval: 8, waterings: [local(12, 20, 15)] };
      expect(nextCare(p, null, local(12, 23))).toBe('Check the soil tomorrow');
      expect(nextCare(p, null, local(12, 24, 9))).toBe('Check the soil later today');
      expect(nextCare(p, null, local(12, 27, 23))).toBe('Water due tomorrow');
    });
    test('a short schedule goes straight to water', () => {
      use();
      const morning = { ...plant, interval: 1, waterings: [local(12, 20, 9)] };
      expect(nextCare(morning, null, local(12, 20, 10))).toBe('Check the soil later today');
      // Watered after noon, the due date starts before half the interval has passed.
      const p = { ...plant, interval: 1, waterings: [local(12, 20, 15)] };
      expect(nextChange(p, null, local(12, 20, 16))).toEqual({ at: local(12, 21, 0), state: 'water' });
      expect(nextCare(p, null, local(12, 20, 16))).toBe('Water due tomorrow');
    });
    test('outdoor automatic schedules say around, fixed ones do not', () => {
      use();
      const outside = { ...plant, indoor: false, waterings: [local(12, 20)] };
      expect(nextCare(outside, null, local(12, 21))).toBe('Check the soil around Dec 25');
      expect(nextCare(outside, rain, local(12, 21))).toBe('Check the soil around Dec 26');
      expect(nextCare(outside, null, local(12, 24))).toBe('Check the soil around Dec 25');
      expect(nextCare(outside, null, local(12, 25, 9))).toBe('Check the soil later today');
      expect(nextCare({ ...outside, interval: 10 }, null, local(12, 21))).toBe('Check the soil Dec 25');
      // A soil check sets its own date, which no forecast moves.
      const damp = { ...outside, soilCheck: { feel: 'damp' as const, at: local(12, 21) } };
      expect(nextCare(damp, rain, local(12, 21, 13))).toBe('Check the soil Dec 24');
    });
    test('soil answers and rest periods delay the check', () => {
      use();
      const watered = { ...plant, waterings: [local(12, 1)] };
      const wet = { ...watered, soilCheck: { feel: 'wet' as const, at: local(12, 20) } };
      expect(nextCare(wet, null, local(12, 21))).toBe('Check the soil Dec 25');
      expect(nextCare(wet, null, local(12, 26))).toBe('');
      expect(nextCare({ ...plant, species: 'cactus', waterings: [local(12, 1)] }, null, local(12, 2))).toBe(
        'Check the soil Dec 15',
      );
    });
    test('nothing to say without a date', () => {
      use();
      for (const p of [plant, { ...plant, interval: 7 }, { ...plant, species: 'cactus' }]) {
        expect(nextChange(p, null, local(12, 1))).toBeNull();
        expect(nextCare(p, null, local(12, 1))).toBe('');
      }
      const rested = { ...plant, species: 'cactus', waterings: [local(11, 1)] };
      expect(nextCare(rested, null, local(12, 1))).toBe('');
    });
    test('a watering dated in the future never names a past date', () => {
      use();
      const p = { ...plant, interval: 6, waterings: [local(12, 30)] };
      verify(p, null, local(12, 24));
      expect(nextCare(p, null, local(12, 24))).toBe('Check the soil Jan 2');
    });
  });
}

test('All set is in the order of the dates it shows', () => {
  const now = local(12, 24);
  // Watering is due sooner for the first plant, but its soil check comes later.
  const garden: Plant[] = [
    { ...plant, id: 'a', name: 'No schedule', species: 'calathea', waterings: [local(12, 24, 9)] },
    { ...plant, id: 'b', name: 'Long interval', interval: 20, waterings: [local(12, 15)] },
  ];
  expect(byUrgency(garden, null, now).map((p) => nextCare(p, null, now))).toEqual([
    'Check the soil tomorrow',
    'Check the soil Dec 28',
  ]);
});
