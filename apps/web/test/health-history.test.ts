import { expect, test } from 'bun:test';
import { addCheck, applyEdit, record, removeCheck, revert, type Plant } from '../src/garden';
import { interpretPhoto } from '../src/photos';

const day = 86_400_000;
const plant: Plant = {
  id: 'a',
  name: 'Alba',
  species: 'pothos',
  label: 'Pothos',
  indoor: false,
  interval: 6,
  photo: new Uint8Array([1, 2, 3]).buffer,
  waterings: [0, day],
  dateOnly: { 0: '1970-01-01' },
  soilCheck: { feel: 'damp', at: 2 * day },
};
const mites = { at: 3 * day, heading: 'Possible cause · Mites', detail: '89% confidence', steps: ['Look.'] };
const healthy = { at: 4 * day, heading: 'No obvious problems', detail: '91% confidence' };
const diagnosis = (data: object) =>
  interpretPhoto('diagnose', {
    ok: true,
    kind: 'success',
    data: {
      source: 'free',
      confidence: 83,
      disease_slug: 'mites',
      disease_label: 'Mites',
      fix_steps: ['Check leaf undersides.'],
      ...data,
    },
  });

test('a saved check is added and nothing else changes', () => {
  const once = addCheck(plant, mites);
  expect(once).toEqual({ ...plant, checks: [mites] });
  expect(once.photo).toBe(plant.photo);
  expect(addCheck(once, healthy)).toEqual({ ...plant, checks: [mites, healthy] });
  expect(plant.checks).toBeUndefined();
});
test('the same result is saved only once', () => {
  const once = addCheck(plant, mites);
  expect(addCheck(once, { ...mites })).toBe(once);
});
test('deleting removes one check and nothing else', () => {
  const both = addCheck(addCheck(plant, mites), healthy);
  expect(removeCheck(both, mites.at)).toEqual({ ...plant, checks: [healthy] });
  expect(removeCheck(both, healthy.at)).toEqual({ ...plant, checks: [mites] });
  // Already deleted in another tab, or a plant saved before checks existed.
  expect(removeCheck(both, 5)).toBe(both);
  expect(removeCheck(plant, mites.at)).toBe(plant);
});
test('watering, undo and editing keep saved checks', () => {
  const before = addCheck(plant, mites);
  const after = record(before, 5 * day);
  expect(after.checks).toEqual([mites]);
  // A check saved after the watering stays when the watering is undone.
  expect(revert(addCheck(after, healthy), { before, after }).checks).toEqual([mites, healthy]);
  expect(applyEdit(before, { name: 'New', interval: null }).checks).toEqual([mites]);
});
test('only clear health results can be saved', () => {
  expect(diagnosis({}).conclusive).toBe(true);
  expect(diagnosis({ disease_slug: 'healthy' }).conclusive).toBe(true);
  for (const data of [
    { confidence: 69 },
    { confidence: 12 },
    { disease_slug: 'unknown' },
    { disease_slug: 'not_a_plant' },
    { disease_slug: 'healthy', confidence: 50 },
  ])
    expect(diagnosis(data).conclusive).toBeUndefined();
  expect(interpretPhoto('diagnose', { ok: false, kind: 'rejected_off_topic' }).conclusive).toBeUndefined();
});
