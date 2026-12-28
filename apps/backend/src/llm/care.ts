// The watering details a health check can include, and the one number a model may answer with.
// Every value is checked and written out in our own words, so nothing here carries free text to a model.

import type { DiagnoseCare } from '@plantcare/api-types';
import { speciesName } from './plantOnly';
import { safeJsonParse } from './safe-json';

const whole = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
/** An object with exactly these keys. */
function shape(value: unknown, keys: string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const found = Object.keys(value);
  return found.length === keys.length && keys.every((key) => found.includes(key))
    ? (value as Record<string, unknown>)
    : null;
}

const MAX_DAYS = 3650;
export function readCare(text: string): DiagnoseCare | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const care = shape(parsed, [
    'species_slug', 'indoor', 'interval_days', 'watered_days_ago', 'next_care_in_days', 'soil_check',
  ]);
  if (!care) return null;
  const { species_slug, indoor, interval_days, watered_days_ago, next_care_in_days, soil_check } = care;
  if (typeof species_slug !== 'string' || !/^[a-z0-9][a-z0-9_]{0,79}$/.test(species_slug)) return null;
  if (typeof indoor !== 'boolean') return null;
  if (interval_days !== null && !whole(interval_days, 1, 90)) return null;
  if (!Array.isArray(watered_days_ago) || watered_days_ago.length > 5) return null;
  if (!watered_days_ago.every((days) => whole(days, 0, MAX_DAYS))) return null;
  if (next_care_in_days !== null && !whole(next_care_in_days, 0, 90)) return null;
  if (soil_check !== null) {
    const soil = shape(soil_check, ['feel', 'days_ago']);
    if (!soil || !['dry', 'damp', 'wet'].includes(soil.feel as string) || !whole(soil.days_ago, 0, MAX_DAYS))
      return null;
  }
  return care as DiagnoseCare;
}

const days = (n: number) => n + (n === 1 ? ' day' : ' days');

/** Added to the health check prompt. */
export function carePrompt(care: DiagnoseCare): string {
  const { interval_days: interval, watered_days_ago: watered, next_care_in_days: next, soil_check: soil } = care;
  return `

The app's own records for this plant:
- Species: ${speciesName(care.species_slug) ?? 'not in our list'}
- Kept: ${care.indoor ? 'indoors' : 'outdoors'}
- Usual schedule: ${interval === null ? 'none' : 'every ' + days(interval)}
- Watered: ${watered.length ? watered.join(', ') + (watered.length === 1 && watered[0] === 1 ? ' day ago' : ' days ago') : 'not recorded'}
- Next watering or soil check: ${next === null ? 'not planned' : next === 0 ? 'now' : 'in ' + days(next)}
- Last soil check: ${soil ? soil.feel + ' ' + days(soil.days_ago) + ' ago' : 'none'}

Work in two steps.
1. Look at the photo as if there were no records. Does the plant show clear damage, such as limp, yellow, brown or mushy leaves? If not, the answer is "healthy", even when the records show too much water, too little water or wet or dry soil. Leaves that hang or trail naturally, variegation and a few old marks are not damage.
2. Only if there is clear damage, use the records to choose between causes that look alike, such as wilting from too much or too little water. A soil check from the last 2 days is better evidence about water than the leaves are.
Add two more fields. Put "visible_damage" first in the object: true or false, your answer to step 1. When it is false, disease_slug is "healthy".
"next_soil_check_days" is the number of whole days from today until the owner should next feel the soil.
- For overwatering, a whole number from ${LIMITS.overwatering[0]} to ${LIMITS.overwatering[1]}. Choose more days for wet soil, frequent watering or a plant that likes to dry out.
- For underwatering, a whole number from ${LIMITS.underwatering[0]} to ${LIMITS.underwatering[1]}. Choose 0 when the plant is badly wilted or the soil is dry.
- For anything else, null.`;
}

// Starting guesses for the field trial.
const LIMITS: Record<string, [min: number, max: number]> = { overwatering: [2, 14], underwatering: [0, 2] };
/** Same cutoff as a clear result in the web app. */
const CLEAR = 70;

/** A watering problem the model reports while saying it sees no damage. It came from the records, not the photo. */
export const onlyFromRecords = (slug: string, content: string) =>
  Object.prototype.hasOwnProperty.call(LIMITS, slug) &&
  safeJsonParse<Record<string, unknown>>(content)?.visible_damage === false;

/**
 * The model's number, if the result is clear, about watering and within the limits for that problem.
 * The model must also say it saw damage, so records alone can't move a date.
 */
export function approveNextCheck(slug: string, confidence: number, content: string): number | undefined {
  const answer = safeJsonParse<Record<string, unknown>>(content);
  const value = answer?.next_soil_check_days;
  const limits = Object.prototype.hasOwnProperty.call(LIMITS, slug) ? LIMITS[slug] : undefined;
  return limits && confidence >= CLEAR && answer?.visible_damage === true && whole(value, ...limits)
    ? value
    : undefined;
}
