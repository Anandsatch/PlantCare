import { readSharedPlant, type SharedPlant } from '@plantcare/api-types/plant';
import { localDay } from './garden';

// How two copies of a plant become one. Nothing here reads or saves anything. See plans/shared-garden.md.

/** What this device knows about one plant. */
export type Device = {
  /** The plant as it is here. Null if it isn't here. */
  plant: SharedPlant | null;
  /** The last version both sides had. Null if this device has never shared the plant. */
  base: SharedPlant | 'removed' | null;
  /**
   * Versions sent since `base` without a reply. The server may have saved any of them.
   * Only list versions this device held itself, or the other device's changes look like ones undone here.
   */
  sent: SharedPlant[];
  /** The owner removed the plant here, and the server hasn't confirmed it. */
  removing: boolean;
};
/** The server's version. A removed plant keeps its last data for 30 days. Null if the server never had it. */
export type Server = { removed: boolean; plant: SharedPlant | null } | null;
export type Outcome = {
  /** What both sides should hold. Null if neither should have the plant. */
  plant: SharedPlant | null;
  /** The plant stays removed, but this device had something the server lacks. Save this there, then remove it. */
  archive?: SharedPlant;
};

/** Undoing the last entry can leave an empty list behind. That is no difference. */
function normal(plant: SharedPlant) {
  const { dateOnly = {}, checks = [], ...rest } = readSharedPlant(plant);
  return JSON.stringify({ ...rest, dateOnly, checks });
}
export const same = (a: SharedPlant, b: SharedPlant) => normal(a) === normal(b);

/**
 * What to do with a plant that may have changed here, on the server or both.
 *
 * Save the outcome in this order: the plant on this device, then the server's version as `base` with an
 * empty `sent`, then send. If the app stops partway, starting again gives the same outcome. With `base`
 * saved first, the other device's new entries would look like ones removed here.
 */
export function settle({ plant, base, sent, removing }: Device, server: Server): Outcome {
  const shared = base === 'removed' ? null : base;
  if (server && !server.removed && server.plant) {
    const theirs = server.plant;
    // Only a plant without news from the other device may go.
    if (removing && [shared, ...sent].some((version) => version && same(version, theirs))) return { plant: null };
    return { plant: plant ? combine(shared, sent, plant, theirs) : theirs };
  }
  if (!plant || removing) return { plant: null };
  // Never shared, or brought back here after its removal.
  if (!server || base === 'removed') return { plant };

  const combined = server.plant ? combine(shared, sent, plant, server.plant) : plant;
  const last = server.plant ?? shared;
  if (last && same(combined, last)) return { plant: null };
  // A copy from before this device was connected doesn't bring a removed plant back. A change does.
  return shared || sent.length ? { plant: combined } : { plant: null, archive: combined };
}

/** Combine two versions of a plant. When both changed the same detail, `mine` wins, because it is sent last. */
export function combine(base: SharedPlant | null, sent: SharedPlant[], mine: SharedPlant, theirs: SharedPlant): SharedPlant {
  const differ = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);

  /** The side that changed it. Without a shared version, the server's. */
  function pick<T>(read: (plant: SharedPlant) => T): T {
    const known = base ? [base, ...sent] : sent;
    return known.some((version) => differ(read(version), read(mine))) ? read(mine) : read(theirs);
  }
  /** The side that changed it, or the later one if both did. */
  function latest<T extends { at: number }>(read: (plant: SharedPlant) => T | undefined): T | undefined {
    const known = [base ? read(base) : undefined, ...sent.map(read)];
    const [here, there] = [read(mine), read(theirs)];
    if (known.some((value) => !differ(value, there))) return here;
    if (known.every((value) => !differ(value, here))) return there;
    return here && there ? (here.at >= there.at ? here : there) : (here ?? there);
  }
  /** Entries on either side, without those that one side removed. */
  function entries(read: (plant: SharedPlant) => number[]) {
    const known = [base ? read(base) : [], ...sent.map(read)].map((times) => new Set(times));
    const [here, there] = [new Set(read(mine)), new Set(read(theirs))];
    const kept = [...new Set([...here, ...there])].filter((at) =>
      known.some((times) => times.has(at) !== here.has(at)) ? here.has(at) : there.has(at),
    );
    return { kept: kept.sort((a, b) => a - b), here, there };
  }

  const { kept, here, there } = entries((plant) => plant.waterings);
  const dayOf = (at: number) => mine.dateOnly?.[at] ?? theirs.dateOnly?.[at];
  // One watering noted on both devices. Entries that were already together on one device stay.
  const apart = (a: number, b: number) => here.has(a) !== there.has(a) && here.has(b) !== there.has(b) && here.has(a) !== here.has(b);
  const waterings: number[] = [];
  const days = new Map<string, number[]>();
  for (const at of kept) {
    const day = dayOf(at);
    if (day !== undefined) {
      const sameDay = days.get(day) ?? [];
      if (sameDay.some((other) => apart(other, at))) continue;
      days.set(day, [...sameDay, at]);
    } else {
      let twice = false;
      for (let i = waterings.length - 1; i >= 0 && at - waterings[i] < 60_000; i--)
        twice ||= dayOf(waterings[i]) === undefined && apart(waterings[i], at);
      if (twice) continue;
    }
    waterings.push(at);
  }
  const dated = waterings.filter((at) => dayOf(at) !== undefined).map((at) => [at, dayOf(at)!] as const);

  const texts = new Map([...(theirs.checks ?? []), ...(mine.checks ?? [])].map((check) => [check.at, check]));
  const checks = entries((plant) => plant.checks?.map(({ at }) => at) ?? []).kept.map((at) => texts.get(at)!);

  let soilCheck = latest((plant) => plant.soilCheck);
  if (soilCheck) {
    // A newer watering clears a soil check, also when they come from different devices.
    const { at } = soilCheck;
    const known = differ(soilCheck, mine.soilCheck) ? there : here;
    const day = localDay(new Date(at));
    const watered = waterings.some((time) => !known.has(time) && (dayOf(time) === undefined ? time >= at : dayOf(time)! >= day));
    if (watered) soilCheck = undefined;
  }

  // The type makes a new field on `Plant` a build error until it has a rule here.
  const combined: { [K in keyof Required<SharedPlant>]: SharedPlant[K] } = {
    id: mine.id,
    name: pick((plant) => plant.name),
    // The label is the name of the species.
    ...pick(({ species, label }) => ({ species, label })),
    indoor: pick((plant) => plant.indoor),
    interval: pick((plant) => plant.interval),
    photo: pick((plant) => plant.photo),
    waterings,
    dateOnly: dated.length ? Object.fromEntries(dated) : undefined,
    checks: checks.length ? checks : undefined,
    soilCheck,
    adjustment: latest((plant) => plant.adjustment),
  };
  return readSharedPlant(combined);
}
