import { afterAll, describe, expect, test } from 'bun:test';
import type { SharedPlant } from '@plantcare/api-types/plant';
import { combine, same, settle, type Device, type Server } from '../src/combine';
import { startZone, useZone } from './zone';

afterAll(() => useZone(startZone));

const HOUR = 3_600_000;
const T = Date.parse('2026-12-01T15:00:00Z');
const hash = (n: number) => n.toString(16).padStart(64, '0');
const plant: SharedPlant = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Fern',
  species: 'boston_fern',
  label: 'Boston fern',
  indoor: true,
  interval: 7,
  waterings: [T],
  photo: hash(1),
};
const check = (at: number) => ({ at, heading: 'Healthy', detail: 'Looks fine ' + at });
const soil = (at: number, feel: 'dry' | 'damp' | 'wet' = 'damp') => ({ feel, at });
const both = (mine: Partial<SharedPlant>, theirs: Partial<SharedPlant>, base: Partial<SharedPlant> = {}) =>
  combine({ ...plant, ...base }, [], { ...plant, ...base, ...mine }, { ...plant, ...base, ...theirs });
const first = (mine: Partial<SharedPlant>, theirs: Partial<SharedPlant>) =>
  combine(null, [], { ...plant, ...mine }, { ...plant, ...theirs });

describe('history', () => {
  test('keeps waterings and health checks added on both sides', () => {
    const result = both(
      { waterings: [T, T + HOUR], checks: [check(T + 1)] },
      { waterings: [T, T + 2 * HOUR], checks: [check(T + 2)] },
    );
    expect(result.waterings).toEqual([T, T + HOUR, T + 2 * HOUR]);
    expect(result.checks).toEqual([check(T + 1), check(T + 2)]);
  });
  test('applies removals from both sides', () => {
    const base = { waterings: [T, T + HOUR, T + 2 * HOUR], checks: [check(1), check(2), check(3)] };
    const result = both(
      { waterings: [T + HOUR, T + 2 * HOUR], checks: [check(2), check(3)] },
      { waterings: [T, T + HOUR], checks: [check(1), check(2)] },
      base,
    );
    expect(result.waterings).toEqual([T + HOUR]);
    expect(result.checks).toEqual([check(2)]);
  });
  test('one watering logged on both devices within a minute becomes one', () => {
    for (const [mine, theirs] of [[HOUR, HOUR + 59_999], [HOUR + 59_999, HOUR]])
      expect(both({ waterings: [T, T + mine] }, { waterings: [T, T + theirs] }).waterings).toEqual([T, T + HOUR]);
    expect(both({ waterings: [T, T + HOUR] }, { waterings: [T, T + HOUR + 60_000] }).waterings).toHaveLength(3);
  });
  test('waterings that were already close together on one device stay', () => {
    const waterings = [T, T + 10_000];
    expect(both({ name: 'A' }, { indoor: false }, { waterings }).waterings).toEqual(waterings);
    expect(both({ waterings }, {}, { waterings: [] }).waterings).toEqual(waterings);
  });
  test('the same past day noted in two time zones becomes one, and dates follow their watering', () => {
    const [auckland, newYork] = [Date.parse('2026-11-20T12:00:00+13:00'), Date.parse('2026-11-20T12:00:00-05:00')];
    const other = Date.parse('2026-11-21T12:00:00-05:00');
    const result = both(
      { waterings: [newYork, other, T], dateOnly: { [newYork]: '2026-11-20', [other]: '2026-11-21' } },
      { waterings: [auckland, T], dateOnly: { [auckland]: '2026-11-20' } },
    );
    expect(result.waterings).toEqual([auckland, other, T]);
    expect(result.dateOnly).toEqual({ [auckland]: '2026-11-20', [other]: '2026-11-21' });
  });
  test('removing a dated watering removes its date', () => {
    const at = Date.parse('2026-11-20T12:00:00Z');
    const result = both({ waterings: [T], dateOnly: {} }, { name: 'B' }, { waterings: [at, T], dateOnly: { [at]: '2026-11-20' } });
    expect(result).toEqual({ ...plant, name: 'B' });
  });
});

describe('details', () => {
  test('takes the side that changed, and this device if both did', () => {
    expect(both({ name: 'Mine', interval: null }, { photo: null, indoor: false })).toEqual({
      ...plant, name: 'Mine', interval: null, photo: null, indoor: false,
    });
    expect(both({ name: 'Mine' }, { name: 'Theirs' }).name).toBe('Mine');
  });
  test('species and label stay together', () => {
    const result = both({ species: 'cactus', label: 'Cactus' }, { species: 'fern_x', label: 'Other fern' });
    expect(result).toMatchObject({ species: 'cactus', label: 'Cactus' });
  });
  test('the first connection keeps all history and the server\'s details', () => {
    const result = first(
      { name: 'Mine', photo: hash(2), waterings: [T + HOUR], checks: [check(1)] },
      { name: 'Theirs', waterings: [T], checks: [check(2)] },
    );
    expect(result).toEqual({ ...plant, name: 'Theirs', waterings: [T, T + HOUR], checks: [check(1), check(2)] });
  });
});

describe('soil check and moved date', () => {
  test('takes the later one', () => {
    for (const [mine, theirs] of [[1, 2], [2, 1]]) {
      const moved = (at: number) => ({ cause: 'overwatering' as const, at: T + at, until: T + at + HOUR });
      const result = both({ soilCheck: soil(T + mine), adjustment: moved(mine) }, { soilCheck: soil(T + theirs), adjustment: moved(theirs) });
      expect(result.soilCheck).toEqual(soil(T + 2));
      expect(result.adjustment).toEqual(moved(2));
    }
  });
  test('an undo on one side counts, and does not remove a newer check from the other', () => {
    const base = { soilCheck: soil(T + 1) };
    expect(both({ soilCheck: undefined }, { name: 'B' }, base).soilCheck).toBeUndefined();
    expect(both({ name: 'A' }, { soilCheck: undefined }, base).soilCheck).toBeUndefined();
    expect(both({ soilCheck: undefined }, { soilCheck: soil(T + 2) }, base).soilCheck).toEqual(soil(T + 2));
  });
  test('a newer watering on the other device clears it, an older one does not', () => {
    const checked = { soilCheck: soil(T + HOUR) };
    for (const combineWith of [both, first]) {
      expect(combineWith(checked, { waterings: [T, T + 2 * HOUR] }).soilCheck).toBeUndefined();
      expect(combineWith({ waterings: [T, T + 2 * HOUR] }, checked).soilCheck).toBeUndefined();
      expect(combineWith({ waterings: [T, T + 60_000] }, checked).soilCheck).toEqual(checked.soilCheck);
    }
  });
  test('a watering noted for the day of the check clears it', () => {
    useZone('America/New_York');
    const at = Date.parse('2026-11-20T12:00:00-05:00');
    const past = { waterings: [at, T], dateOnly: { [at]: '2026-11-20' } };
    expect(both(past, { soilCheck: soil(at + HOUR) }).soilCheck).toBeUndefined();
    expect(both(past, { soilCheck: soil(at + 24 * HOUR) }).soilCheck).toBeDefined();
  });
  test('a check made next to a watering dated ahead stays', () => {
    const base = { waterings: [T + 48 * HOUR] };
    expect(both({ soilCheck: soil(T) }, { name: 'B' }, base).soilCheck).toEqual(soil(T));
  });
});

describe('lost replies', () => {
  const watered = { ...plant, waterings: [T, T + HOUR] };
  test('an undone watering does not come back', () => {
    expect(combine(plant, [watered], plant, watered).waterings).toEqual([T]);
    expect(combine(null, [watered], plant, watered).waterings).toEqual([T]);
  });
  test('the other device\'s changes since then stay', () => {
    const theirs = { ...watered, name: 'B', waterings: [T, T + HOUR, T + 2 * HOUR] };
    expect(combine(plant, [watered], plant, theirs)).toEqual({ ...plant, name: 'B', waterings: [T, T + 2 * HOUR] });
  });
  test('a sent version the server never got loses nothing', () => {
    expect(combine(plant, [watered], watered, { ...plant, name: 'B' })).toEqual({ ...watered, name: 'B' });
    expect(combine(null, [watered], watered, plant).waterings).toEqual([T, T + HOUR]);
  });
  test('a detail or soil check changed back stays changed back', () => {
    const sent = { ...plant, name: 'New', soilCheck: soil(T + 1) };
    expect(combine(plant, [sent], plant, sent)).toEqual(plant);
  });
});

describe('removal', () => {
  const device = (more: Partial<Device>): Device => ({ plant, base: plant, sent: [], removing: false, ...more });
  const on = (value: SharedPlant): Server => ({ removed: false, plant: value });
  const gone = (value: SharedPlant | null): Server => ({ removed: true, plant: value });
  const changed = { ...plant, waterings: [T, T + HOUR] };

  test('a plant that is merely missing here is downloaded again', () => {
    expect(settle(device({ plant: null }), on(plant))).toEqual({ plant });
    expect(settle(device({ plant: null, base: null }), on(plant))).toEqual({ plant });
  });
  test('a removal here goes through, also after a lost reply', () => {
    expect(settle(device({ plant: null, removing: true }), on(plant))).toEqual({ plant: null });
    expect(settle(device({ plant: null, removing: true, sent: [changed] }), on(changed))).toEqual({ plant: null });
    expect(settle(device({ plant: null, removing: true }), gone(plant))).toEqual({ plant: null });
    expect(settle(device({ plant: null, removing: true, base: null }), null)).toEqual({ plant: null });
  });
  test('a change on the other side keeps the plant', () => {
    expect(settle(device({ plant: null, removing: true }), on(changed))).toEqual({ plant: changed });
    expect(settle(device({ plant: changed }), gone(plant))).toEqual({ plant: changed });
    expect(settle(device({ plant: changed }), gone(null))).toEqual({ plant: changed });
    // Also when the reply to its first save was lost.
    expect(settle(device({ plant: changed, base: null, sent: [plant] }), gone(plant))).toEqual({ plant: changed });
  });
  test('a removal elsewhere goes through if nothing changed here', () => {
    for (const last of [plant, changed, null]) expect(settle(device({}), gone(last))).toEqual({ plant: null });
    expect(settle(device({ plant: changed, sent: [changed] }), gone(changed))).toEqual({ plant: null });
  });
  test('an old copy does not bring back a removed plant, but its history is kept', () => {
    expect(settle(device({ base: null }), gone(changed))).toEqual({ plant: null });
    expect(settle(device({ base: null, plant: changed }), gone(plant))).toEqual({ plant: null, archive: changed });
    expect(settle(device({ base: null }), gone(null))).toEqual({ plant: null, archive: plant });
  });
  test('a plant brought back after its removal stays', () => {
    expect(settle(device({ base: 'removed' }), gone(plant))).toEqual({ plant });
  });
  test('a new plant is kept', () => {
    expect(settle(device({ base: null }), null)).toEqual({ plant });
  });
});

test('empty lists left by an undo are no difference', () => {
  expect(same(plant, { ...plant, dateOnly: {}, checks: [], soilCheck: undefined })).toBe(true);
  expect(same(plant, { ...plant, name: 'B' })).toBe(false);
});

// Two devices make random changes, with lost requests, lost replies and the app stopping partway.
describe('random changes on two devices', () => {
  /** The same small generator every time, so a failure can be repeated from its seed. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  function run(seed: number, removals: boolean) {
    const next = random(seed);
    const chance = (share: number) => next() < share;
    const one = <V>(values: V[]) => values[Math.floor(next() * values.length)];
    const server = { revision: 0, removed: false, plant: null as SharedPlant | null };
    const started = chance(0.5);
    const fresh = (): Device & { revision: number } => ({ plant: null, base: null, sent: [], removing: false, revision: 0 });
    const devices = [fresh(), fresh()];
    // From a backup file on both, or added on one.
    devices[0].plant = plant;
    if (started) devices[1].plant = plant;
    let now = T;
    const added = new Set([T]);
    const undone = new Set<number>();
    const addedChecks = new Set<number>();
    const undoneChecks = new Set<number>();
    let removed = false;
    /** Undone entries that may return, because a device can't tell an undo from a message that never arrived. */
    const unsure = new Set<number>();
    const times = (version: SharedPlant) => version.checks?.map((c) => c.at) ?? [];

    function change(device: Device) {
      const undo = (at: number, all: Set<number>, read: (version: SharedPlant) => number[]) => {
        all.add(at);
        const has = (version: Device['base']) => !!version && version !== 'removed' && read(version).includes(at);
        const unconfirmedElsewhere = devices.some((d) => d !== device && has(d.plant) && !has(d.base));
        const neverSharedHere = !has(device.base) && !device.sent.some(has) && has(server.plant);
        if (unconfirmedElsewhere || neverSharedHere) unsure.add(at);
      };
      const p = device.plant;
      if (!p) return;
      now += 60_000 + Math.floor(next() * HOUR);
      const kind = next();
      if (kind < 0.35) {
        device.plant = { ...p, waterings: [...p.waterings, now], soilCheck: undefined };
        added.add(now);
      } else if (kind < 0.5 && p.waterings.length) {
        const at = one(p.waterings);
        device.plant = { ...p, waterings: p.waterings.filter((t) => t !== at) };
        undo(at, undone, (version) => version.waterings);
      } else if (kind < 0.65) {
        device.plant = { ...p, checks: [...(p.checks ?? []), check(now)] };
        addedChecks.add(now);
      } else if (kind < 0.72 && p.checks?.length) {
        const { at } = one(p.checks);
        device.plant = { ...p, checks: p.checks.filter((c) => c.at !== at) };
        undo(at, undoneChecks, times);
      } else if (kind < 0.8) device.plant = { ...p, soilCheck: soil(now) };
      else if (kind < 0.88) device.plant = { ...p, name: 'Name ' + now };
      else if (kind < 0.94) device.plant = { ...p, photo: hash(now) };
      else if (removals) {
        device.removing = true;
        device.plant = null;
        removed = true;
      } else device.plant = { ...p, interval: 1 + Math.floor(next() * 90) };
    }

    /** One try at bringing a device and the server together, in the order `settle` asks for. */
    function sync(device: Device & { revision: number }, reliable: boolean) {
      const stops = () => !reliable && chance(0.12);
      if (stops()) return;
      const seen = server.revision ? { removed: server.removed, plant: server.plant } : null;
      const { revision } = server;
      const outcome = settle(device, seen);
      expect(outcome.archive === undefined || (outcome.plant === null && device.base === null)).toBe(true);
      const wasRemoving = device.removing;
      device.plant = outcome.plant;
      // The app may stop here. Starting again must give the same outcome.
      const again = settle(device, seen);
      if (outcome.plant) expect(again.plant && same(again.plant, outcome.plant)).toBe(true);
      else expect(again).toEqual({ plant: null });
      if (outcome.plant) device.removing = false;
      if (device.revision !== revision) {
        device.base = seen && (seen.removed ? 'removed' : seen.plant);
        device.sent = [];
        device.revision = revision;
      }
      if (stops()) return;
      const theirs = seen && !seen.removed ? seen.plant : null;
      const put = outcome.archive ?? outcome.plant;
      if (put && !(theirs && same(theirs, put))) {
        // The archive is saved and removed in one step here. This run only checks what it keeps.
        if (!outcome.archive) device.sent.push(put);
        if (stops()) return; // The request is lost.
        Object.assign(server, { revision: server.revision + 1, removed: !!outcome.archive, plant: put });
        if (stops()) return; // The reply is lost.
        Object.assign(device, { base: outcome.archive ? 'removed' : put, sent: [], revision: server.revision });
      } else if (!outcome.plant && theirs) {
        expect(wasRemoving).toBe(true);
        if (stops()) return;
        Object.assign(server, { revision: server.revision + 1, removed: true });
        if (stops()) return;
        Object.assign(device, { base: 'removed', sent: [], removing: false, revision: server.revision });
      } else if (!outcome.plant) device.removing = false;
    }

    for (let step = 0; step < 40; step++) {
      const device = one(devices);
      if (chance(0.6)) change(device);
      else sync(device, false);
    }
    for (let round = 0; round < 3; round++) for (const device of devices) sync(device, true);

    const [a, b] = devices.map((device) => device.plant);
    if (a === null || b === null || server.removed || !server.plant) {
      expect({ seed, a, b, gone: server.removed || !server.plant }).toEqual({ seed, a: null, b: null, gone: true });
      expect(removed).toBe(true);
      return 'removed';
    }
    expect(same(a, b) && same(a, server.plant)).toBe(true);
    // Settled: another round changes nothing.
    const { revision } = server;
    for (const device of devices) sync(device, true);
    expect(server.revision).toBe(revision);
    if (!removed) {
      const left = (all: Set<number>, without: Set<number>) => [...all].filter((at) => !without.has(at) && !unsure.has(at)).sort((x, y) => x - y);
      expect({ seed, waterings: left(new Set(a.waterings), new Set()) }).toEqual({ seed, waterings: left(added, undone) });
      expect({ seed, checks: left(new Set(times(a)), new Set()) }).toEqual({ seed, checks: left(addedChecks, undoneChecks) });
    }
    return 'kept';
  }

  test('both end up the same, with every entry kept and every undo respected', () => {
    for (let seed = 1; seed <= 3000; seed++) run(seed, false);
  });
  test('both agree when the plant is also removed', () => {
    const results = Array.from({ length: 3000 }, (_, seed) => run(seed, true));
    expect(new Set(results)).toEqual(new Set(['kept', 'removed']));
  });
});
