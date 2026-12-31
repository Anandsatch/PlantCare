import { expect, test } from 'bun:test';
import { backupName, createBackup, parseBackup } from '../src/backup';
import { addCheck, answerSoil, applyEdit, catalog, record, recordPast, type Plant } from '../src/garden';

const ID = '3f0e8a52-6d1b-4c7e-9a55-0b9f3d2c1e4a';
const OTHER = '9b2d7c10-1f4e-4b6a-8c3d-7e5f6a1b2c3d';
const day = 86400000;

/** A JPEG header with a frame size, then every byte value. */
function jpeg(width = 1024, height = 768, extra = 256) {
  const head = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, 0xff, 0xc0, 0, 11, 8];
  const frame = [height >> 8, height & 255, width >> 8, width & 255, 1, 1, 17, 0];
  const body = Uint8Array.from({ length: extra }, (_, i) => i);
  return Uint8Array.from([...head, ...frame, ...body, 0xff, 0xd9]).buffer;
}
const plant: Plant = {
  id: ID,
  name: 'Alba',
  species: 'pothos',
  label: 'Pothos',
  indoor: false,
  interval: null,
  photo: null,
  waterings: [],
};
const file = (value: unknown) => new Blob([typeof value === 'string' ? value : JSON.stringify(value)]);
const envelope = (plants: unknown, more = {}) =>
  file({ format: 'plantcare-backup', version: 1, plants, ...more });
const damaged = /damaged/;
const refuse = (change: object, message = damaged) =>
  expect(parseBackup(envelope([{ ...plant, ...change }]))).rejects.toThrow(message);

test('a round trip keeps every plant, and every byte of its photo', async () => {
  const now = new Date();
  const watered = recordPast(record({ ...plant, photo: jpeg() }, +now - 30 * day), '2026-02-22', now);
  const full = answerSoil(answerSoil({ ...watered, interval: 9 }, 'damp', +now - 5 * day), 'dry', +now);
  expect(full.dateOnly).toBeDefined();
  expect(full.soilCheck?.recheck).toBeDefined();
  const saved = [full, { ...plant, id: OTHER, name: 'Fern & Fig 🌿', indoor: true }];
  const restored = await parseBackup(createBackup(saved));
  expect(restored).toEqual(saved);
  expect(new Uint8Array(restored[0].photo!)).toEqual(new Uint8Array(full.photo!));
});
test('an empty garden makes a valid file', async () => {
  expect(await parseBackup(createBackup([]))).toEqual([]);
});
test('the file name has the local date', () => {
  expect(backupName(new Date(2026, 0, 5, 23, 59))).toBe('PlantCare backup 2026-01-05.json');
  expect(createBackup([]).name).toBe(backupName(new Date()));
});
test('every plant the app can save is accepted', async () => {
  const variants: Partial<Plant>[] = [
    ...catalog.map(({ slug, label }) => ({ species: slug, label })),
    // The longest species a photo match can return.
    { species: 'a'.repeat(80), label: 'É'.repeat(100) },
    { species: '7_up_plant', label: 'x' },
    { name: 'N'.repeat(100) },
    // Some browsers count one emoji as one character when they limit a name.
    { name: '👩‍👩‍👧‍👦'.repeat(64) },
    { name: '<img src=x onerror=alert(1)> "&\\' },
    { interval: 1 },
    { interval: 90 },
    { photo: jpeg(1, 1024) },
    // The same moment can be noon on two dates after a flight.
    { waterings: [5, 5], dateOnly: { 5: '1970-01-01' } },
    { waterings: [Date.now() + 400 * day] },
    { soilCheck: undefined, dateOnly: undefined },
    recordPast(plant, '0001-01-01'),
    recordPast(plant, '2024-02-29'),
    answerSoil(plant, 'wet', Date.now()),
    applyEdit(plant, { name: 'B', interval: 4 }),
    addCheck(addCheck(plant, { at: 9, heading: 'No obvious problems', detail: '90% confidence' }), {
      at: 5,
      // The longest cause and steps a health check can return.
      heading: 'Possible cause · ' + 'É'.repeat(100),
      detail: '80% confidence · Confirm the signs before treating.',
      steps: Array(8).fill('s'.repeat(500)),
    }),
    { checks: [] },
  ];
  for (const variant of variants) {
    const saved = { ...plant, ...variant, id: ID };
    expect(await parseBackup(createBackup([saved]))).toEqual([saved]);
  }
});
test('200 plants with large photos fit in one file', async () => {
  const photo = jpeg(1024, 1024, 700_000);
  const garden = Array.from({ length: 200 }, (_, i) => ({
    ...plant,
    id: ID.slice(0, -3) + String(i).padStart(3, '0'),
    photo,
  }));
  expect(await parseBackup(createBackup(garden))).toHaveLength(200);
}, 60_000);
test('damaged and unrelated files are refused', async () => {
  const text = await createBackup([{ ...plant, photo: jpeg() }]).text();
  for (const bad of ['', 'hello', text.slice(0, -40), text.slice(20)])
    await expect(parseBackup(file(bad))).rejects.toThrow(damaged);
  for (const other of [{}, [], null, 7, { plants: [plant] }, { format: 'other', version: 1, plants: [] }])
    await expect(parseBackup(file(other))).rejects.toThrow('isn’t a PlantCare backup');
  for (const plants of [undefined, null, {}, 'x', [null], [[]], [7]])
    await expect(parseBackup(envelope(plants))).rejects.toThrow(damaged);
});
test('a newer format asks for an update, and an invalid version is refused', async () => {
  await expect(parseBackup(envelope([], { version: 2 }))).rejects.toThrow(/newer version.*[Uu]pdate/);
  for (const version of [undefined, 0, 1.5, '1', null])
    await expect(parseBackup(envelope([], { version }))).rejects.toThrow(damaged);
});
test('ids must be UUIDs and unique', async () => {
  for (const id of ['', 'a', '"><script>', ID + '"', ID + '\n', ID.toUpperCase(), '../' + ID, 7, null, [ID]])
    await refuse({ id });
  await expect(parseBackup(envelope([plant, { ...plant, name: 'Twin' }]))).rejects.toThrow(damaged);
});
test('every field is checked', async () => {
  const bad: Record<string, unknown[]> = {
    name: ['', '  ', 'x'.repeat(101), 7, null, undefined, {}],
    species: ['', 'Pothos', 'a b', '<b>', 'a'.repeat(81), null],
    label: ['', 'x'.repeat(101), 7, undefined],
    indoor: [undefined, 1, 'true', null],
    interval: [undefined, 0, 91, 2.5, '7', -1],
    waterings: [undefined, null, {}, [2, 1], ['1'], [null], [1.5], [9e15], [-9e15]],
    dateOnly: [null, [], 'x', { a: '2026-01-01' }, { '01': '2026-01-01' }, { 1: '2026-02-30' }, { 1: '<b>' }, { 1: 5 }],
    soilCheck: [null, {}, { feel: 'soggy', at: 1 }, { feel: 'dry' }, { feel: 'dry', at: 1, recheck: 'x' }],
    checks: [
      null,
      {},
      [null],
      [{ at: 1, heading: 'a' }],
      [{ at: 'x', heading: 'a', detail: 'b' }],
      [{ at: 1, heading: 'a', detail: 'b', steps: 'c' }],
      [{ at: 1, heading: 'a', detail: 'b', steps: [7] }],
      [{ at: 1, heading: 'a', detail: 'b'.repeat(501) }],
      [{ at: 1, heading: 'a', detail: 'b' }, { at: 1, heading: 'c', detail: 'd' }],
    ],
    photo: [undefined, '', 'not base64!', btoa('GIF89a'), 7, {}],
  };
  for (const [field, values] of Object.entries(bad)) for (const value of values) await refuse({ [field]: value });
});
test('a photo must be a JPEG of a sensible size', async () => {
  const encoded = (photo: ArrayBuffer) => Buffer.from(photo).toString('base64');
  expect(await parseBackup(envelope([{ ...plant, photo: encoded(jpeg()) }]))).toHaveLength(1);
  await refuse({ photo: encoded(jpeg(60_000, 60_000)) });
  await refuse({ photo: encoded(jpeg(0, 10)) });
  await refuse({ photo: encoded(jpeg().slice(0, 9)) });
  await refuse({ photo: encoded(jpeg(10, 10, 4_000_000)) });
});
test('only known fields are kept', async () => {
  const text =
    '{"format":"plantcare-backup","version":1,"extra":1,"plants":[' +
    JSON.stringify({ ...plant, extra: '<script>', soilCheck: { feel: 'dry', at: 1, extra: 1 } }).replace(
      '{',
      '{"__proto__":{"polluted":true},',
    ) +
    ']}';
  const [restored] = await parseBackup(file(text));
  expect(Object.keys(restored).sort()).toEqual([...Object.keys(plant), 'soilCheck'].sort());
  expect(restored.soilCheck).toEqual({ feel: 'dry', at: 1 });
  expect((restored as unknown as { polluted?: boolean }).polluted).toBeUndefined();
});
test('one bad plant refuses the whole file', async () => {
  await expect(parseBackup(envelope([plant, { ...plant, id: OTHER, interval: 0 }]))).rejects.toThrow(damaged);
});
test('a file that is too large, or has too many plants, is refused', async () => {
  const large = { size: 400 * 1024 * 1024, text: () => Promise.reject(new Error('Read')) } as unknown as Blob;
  await expect(parseBackup(large)).rejects.toThrow(/too large/);
  await expect(parseBackup(envelope(Array(1001).fill(plant)))).rejects.toThrow(/too large/);
});
test('a backup that could not be restored is never made', () => {
  expect(() => createBackup([{ ...plant, interval: 400 }])).toThrow('Couldn’t back up Alba');
});
