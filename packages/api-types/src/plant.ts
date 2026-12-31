// What a saved plant holds, and the checks on it. The app, its backup files and the shared garden's
// server all use this file, so they accept exactly the same data.

export type SoilFeel = 'dry' | 'damp' | 'wet';
/** The text of one health check. `at` is when the result arrived, and tells checks apart. */
export type HealthCheck = { at: number; heading: string; detail: string; steps?: string[] };
/** A clear watering problem from a health check. `days` until the next soil check is missing if the answer had none. */
export type WaterProblem = { cause: 'overwatering' | 'underwatering'; days?: number };
/** A health check moved the next soil check to `until`. The schedule itself stays as it was. */
export type Adjustment = { cause: WaterProblem['cause']; at: number; until: number };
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
  /** The latest soil check. A newer watering removes it. */
  soilCheck?: { feel: SoilFeel; at: number; recheck?: number }; // `recheck`: see answerSoil.
  checks?: HealthCheck[];
  /** Counts until a newer watering or soil check. See activeAdjustment. */
  adjustment?: Adjustment;
};

export const MAX_PHOTO = 3 * 1024 * 1024;
// The app saves photos up to 1024 pixels wide or tall.
const MAX_PIXELS = 2048;
const MAX_WATERINGS = 50_000;
const MAX_CHECKS = 10_000;
const MAX_LABEL = 100;

/** Throws when a value isn't one the app could have saved. */
export function must(valid: boolean): asserts valid {
  if (!valid) throw new Error('Invalid plant data');
}
function text(value: unknown, limit: number) {
  must(typeof value === 'string' && !!value.trim() && value.length <= limit);
  return value;
}
/** Years 0 to 9999, the range a date field can produce. */
function time(value: unknown) {
  must(Number.isInteger(value));
  const ms = value as number;
  must(ms > -62_200_000_000_000 && ms < 253_402_300_800_000);
  return ms;
}
export function record(value: unknown) {
  must(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}
const optional =
  <T>(read: (value: unknown) => T) =>
  (value: unknown) =>
    value === undefined ? undefined : read(value);

/** Reads the size from the header. A small file can claim huge dimensions that crash the page. */
export function isPhoto(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length > MAX_PHOTO || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  while (at + 8 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const height = bytes[at + 5] * 256 + bytes[at + 6];
      const width = bytes[at + 7] * 256 + bytes[at + 8];
      return width > 0 && height > 0 && width <= MAX_PIXELS && height <= MAX_PIXELS;
    }
    at += 2 + bytes[at + 2] * 256 + bytes[at + 3];
  }
  return false;
}

/**
 * One check for each field of a plant. The type makes a new field on `Plant` a build error until it is
 * added here. Wrap a field that older plants don't have in `optional`.
 */
const fields: { [K in keyof Required<Plant>]: (value: unknown) => Plant[K] } = {
  // Ids go into links as they are.
  id(value) {
    must(typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value));
    return value;
  },
  name(value) {
    // Browsers differ on whether the name field's limit counts an emoji as one character.
    // A plant left without a name takes its species label, which can be longer than the field allows.
    const name = text(value, 2000);
    must(name.length <= MAX_LABEL || [...new Intl.Segmenter().segment(name)].length <= 64);
    return name;
  },
  species(value) {
    must(typeof value === 'string' && /^[a-z0-9][a-z0-9_]{0,79}$/.test(value));
    return value;
  },
  label: (value) => text(value, MAX_LABEL),
  indoor(value) {
    must(typeof value === 'boolean');
    return value;
  },
  interval(value) {
    if (value === null) return null;
    must(Number.isInteger(value));
    const days = value as number;
    must(days >= 1 && days <= 90);
    return days;
  },
  waterings(value) {
    must(Array.isArray(value) && value.length <= MAX_WATERINGS);
    const times = value.map(time);
    must(times.every((t, i) => !i || times[i - 1] <= t));
    return times;
  },
  dateOnly: optional((value) => {
    const entries = Object.entries(record(value));
    must(entries.length <= MAX_WATERINGS);
    const days: Record<number, string> = {};
    for (const [key, day] of entries) {
      const at = time(Number(key));
      must(String(at) === key && typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day));
      const date = new Date(day + 'T00:00:00Z');
      must(!Number.isNaN(+date) && date.toISOString().startsWith(day));
      days[at] = day;
    }
    return days;
  }),
  photo(value) {
    if (value === null) return null;
    must(value instanceof ArrayBuffer && isPhoto(value));
    return value;
  },
  soilCheck: optional((value) => {
    const { feel, at, recheck } = record(value);
    must(feel === 'dry' || feel === 'damp' || feel === 'wet');
    return { feel, at: time(at), ...(recheck === undefined ? {} : { recheck: time(recheck) }) };
  }),
  adjustment: optional((value) => {
    const { cause, at, until } = record(value);
    must(cause === 'overwatering' || cause === 'underwatering');
    const moved = { cause, at: time(at), until: time(until) } as const;
    must(moved.at <= moved.until);
    return moved;
  }),
  checks: optional((value) => {
    must(Array.isArray(value) && value.length <= MAX_CHECKS);
    const checks = value.map((item) => {
      const { at, heading, detail, steps } = record(item);
      must(steps === undefined || (Array.isArray(steps) && steps.length <= 8));
      return {
        at: time(at),
        heading: text(heading, 200),
        detail: text(detail, 500),
        ...(steps && { steps: (steps as unknown[]).map((step) => text(step, 500)) }),
      };
    });
    // The time tells checks apart.
    must(new Set(checks.map(({ at }) => at)).size === checks.length);
    return checks;
  }),
};

/** A new plant with known fields only. */
export function readPlant(value: unknown) {
  const source = record(value);
  const plant: Record<string, unknown> = {};
  for (const [field, read] of Object.entries(fields)) {
    const checked = read(source[field]);
    if (checked !== undefined) plant[field] = checked;
  }
  return plant as Plant;
}

/** A plant as the shared garden's server keeps it. The photo is stored apart, under its SHA-256 hash. */
export type SharedPlant = Omit<Plant, 'photo'> & { photo: string | null };
export const isHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
/**
 * Refuses a field it doesn't know. Dropping one from a newer version of the app would lose what it holds.
 */
export function readSharedPlant(value: unknown): SharedPlant {
  const { photo, ...rest } = record(value);
  must(photo === null || isHash(photo));
  must(Object.keys(rest).every((field) => Object.hasOwn(fields, field)));
  return { ...readPlant({ ...rest, photo: null }), photo };
}
