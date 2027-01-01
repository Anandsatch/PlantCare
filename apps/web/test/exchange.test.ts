import { describe, expect, test } from 'bun:test';
import { readSharedPlant, type Plant, type SharedPlant } from '@plantcare/api-types/plant';
import { same } from '../src/combine';
import { countUnsent, exchange, NEW_ROW, Stop, type Meta, type Ports, type Row } from '../src/exchange';

const T = Date.parse('2026-12-01T15:00:00Z');
const HOUR = 3_600_000;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
/** The smallest header that counts as a photo. `n` makes each one different. */
const photo = (n: number) =>
  new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 16, 0, 16, 3, n & 255, (n >> 8) & 255, (n >> 16) & 255]).buffer;
const plant = (n: number, more: Partial<Plant> = {}): Plant => ({
  id: id(n), name: 'Plant ' + n, species: 'pothos', label: 'Pothos', indoor: true, interval: null, waterings: [], photo: null, ...more,
});
const check = (at: number) => ({ at, heading: 'Healthy', detail: 'Looks fine' });
const copy = <V>(value: V) => structuredClone(value);

/** Answers like `Garden` in apps/backend/src/garden.ts. */
class FakeServer {
  garden = crypto.randomUUID() as string;
  revision = 0;
  format = 1;
  plants = new Map<string, { revision: number; removed: boolean; plant: SharedPlant | null }>();
  photos = new Map<string, ArrayBuffer>();
  log: string[] = [];
  handle(path: string, init: RequestInit = {}): Response {
    const url = new URL(path, 'http://x');
    const method = init.method ?? 'GET';
    this.log.push(method + ' ' + url.pathname.replace('/api/garden', ''));
    const [, kind, name] = /^\/api\/garden\/(plants|photos)\/(.+)$/.exec(url.pathname) ?? [];
    if (!kind) {
      const since = Number(url.searchParams.get('since'));
      const plants = [...this.plants].filter(([, row]) => row.revision > since).map(([key, { revision, removed }]) => ({ id: key, revision, removed }));
      return Response.json({ ok: true, format: this.format, garden: this.garden, revision: this.revision, plants });
    }
    if (kind === 'photos') {
      if (method === 'PUT') this.photos.set(name, init.body as ArrayBuffer);
      const found = this.photos.get(name);
      return found ? new Response(found) : Response.json({}, { status: 404 });
    }
    const row = this.plants.get(name);
    if (method === 'GET') return row ? Response.json(row) : Response.json({}, { status: 404 });
    const next = (change: { removed: boolean; plant: SharedPlant | null }) => {
      this.plants.set(name, { ...change, revision: ++this.revision });
      return Response.json({ ok: true, revision: this.revision });
    };
    const changed = () => Response.json(row ?? { revision: 0, removed: false, plant: null }, { status: 409 });
    if (method === 'DELETE') {
      if (!row) return Response.json({}, { status: 404 });
      if (row.removed) return Response.json({ ok: true, revision: row.revision });
      return Number(url.searchParams.get('base')) === row.revision ? next({ removed: true, plant: row.plant }) : changed();
    }
    const sent = JSON.parse(init.body as string) as { base: number; plant: unknown };
    const value = readSharedPlant(sent.plant);
    if (sent.base !== (row?.revision ?? 0)) {
      if (row && !row.removed && JSON.stringify(row.plant) === JSON.stringify(value)) return Response.json({ ok: true, revision: row.revision });
      return changed();
    }
    if (value.photo && !this.photos.has(value.photo)) return Response.json({}, { status: 422 });
    return next({ removed: false, plant: value });
  }
}

class Stopped extends Error {}
class FakeDevice {
  garden = new Map<string, Plant>();
  rows = new Map<string, Row>();
  meta: Meta | undefined;
  /** Called before and after every step. Throw to lose a message or stop the app there. */
  trouble: (when: 'step' | 'request' | 'reply') => void = () => {};
  /** Called before each write to the garden, as when the owner taps something meanwhile. */
  meanwhile = () => {};
  constructor(readonly server: FakeServer) {}
  private async step<V>(work: () => V) {
    this.trouble('step');
    const value = copy(work());
    this.trouble('step');
    return value;
  }
  ports: Ports = {
    plants: () => this.step(() => [...this.garden.values()]),
    plant: (key) => this.step(() => this.garden.get(key)),
    replace: (key, expected, next) =>
      this.step(() => {
        this.meanwhile();
        if (!Bun.deepEquals(this.garden.get(key), expected)) return false;
        if (next) this.garden.set(key, copy(next));
        else this.garden.delete(key);
        return true;
      }),
    rows: () => this.step(() => this.rows),
    row: (key) => this.step(() => this.rows.get(key)),
    change: (key, next) =>
      this.step(() => {
        const row = next(copy(this.rows.get(key) ?? NEW_ROW));
        if (row) this.rows.set(key, copy(row));
        else this.rows.delete(key);
      }),
    meta: () => this.step(() => this.meta),
    setMeta: (meta, forget) =>
      this.step(() => {
        if (forget) this.rows.clear();
        this.meta = copy(meta);
      }),
    request: async (path, init) => {
      this.trouble('request');
      const response = this.server.handle(path, init);
      this.trouble('reply');
      return response;
    },
  };
  share = (scan = true) => exchange(this.ports, scan);
  remove(key: string) {
    this.rows.set(key, { ...(this.rows.get(key) ?? NEW_ROW), removing: true });
    this.garden.delete(key);
  }
  restore(p: Plant) {
    const row = this.rows.get(p.id) ?? NEW_ROW;
    this.rows.set(p.id, { ...row, removing: false, base: row.base ?? 'removed' });
    this.garden.set(p.id, p);
  }
  edit(key: string, change: Partial<Plant>) {
    this.garden.set(key, { ...this.garden.get(key)!, ...change });
  }
}
const pair = () => {
  const server = new FakeServer();
  return { server, safari: new FakeDevice(server), home: new FakeDevice(server) };
};
const names = (device: FakeDevice) => [...device.garden.values()].map(({ name }) => name).sort();

describe('sharing', () => {
  test('the first connection brings both gardens together, with photos', async () => {
    const { server, safari, home } = pair();
    safari.garden.set(id(1), plant(1, { photo: photo(1), waterings: [T] }));
    home.garden.set(id(2), plant(2, { photo: photo(2) }));
    for (const device of [safari, home, safari]) expect(await device.share()).toEqual({ failed: [] });
    expect(names(safari)).toEqual(['Plant 1', 'Plant 2']);
    expect(safari.garden.get(id(2))).toEqual(plant(2, { photo: photo(2) }));
    expect(home.garden.get(id(1))).toEqual(plant(1, { photo: photo(1), waterings: [T] }));
    expect(await countUnsent(safari.ports)).toBe(0);
    // Nothing new: one short request, and nothing is sent again.
    server.log = [];
    for (const device of [safari, home]) await device.share();
    for (const device of [safari, home]) await device.share(false);
    expect(new Set(server.log)).toEqual(new Set(['GET ']));
  });
  test('an unchanged photo is not sent or fetched again', async () => {
    const { server, safari, home } = pair();
    safari.garden.set(id(1), plant(1, { photo: photo(1) }));
    await safari.share();
    await home.share();
    server.log = [];
    safari.edit(id(1), { waterings: [T] });
    expect(await countUnsent(safari.ports)).toBe(1);
    await safari.share();
    await home.share(false);
    expect(home.garden.get(id(1))!.waterings).toEqual([T]);
    expect(server.log.filter((line) => line.includes('photos'))).toEqual([]);
  });
  test('a removal reaches the other device, and a cleared garden does not remove anything', async () => {
    const { server, safari, home } = pair();
    for (const n of [1, 2]) safari.garden.set(id(n), plant(n, { photo: photo(n) }));
    await safari.share();
    await home.share();
    safari.remove(id(1));
    await safari.share();
    await home.share(false);
    expect(names(home)).toEqual(['Plant 2']);
    home.garden.clear();
    await home.share();
    expect(home.garden.get(id(2))).toEqual(plant(2, { photo: photo(2) }));
    home.garden.clear();
    home.rows.clear();
    home.meta = undefined;
    await home.share();
    expect(names(home)).toEqual(['Plant 2']);
    expect([...server.plants.values()].filter((row) => !row.removed)).toHaveLength(1);
  });
  test('a plant restored from a backup file comes back everywhere, also on a device that never connected', async () => {
    const { safari, home, server } = pair();
    safari.garden.set(id(1), plant(1));
    await safari.share();
    await home.share();
    safari.remove(id(1));
    for (const device of [safari, home]) await device.share();
    const fresh = new FakeDevice(server);
    fresh.restore(plant(1, { name: 'Back' }));
    for (const device of [fresh, safari, home]) await device.share();
    for (const device of [fresh, safari, home]) expect(names(device)).toEqual(['Back']);
  });
  test('an old copy of a removed plant leaves, and the server keeps what only it had', async () => {
    const { safari, home, server } = pair();
    safari.garden.set(id(1), plant(1, { waterings: [T] }));
    await safari.share();
    safari.remove(id(1));
    await safari.share();
    home.garden.set(id(1), plant(1, { waterings: [T + HOUR], photo: photo(3) }));
    await home.share();
    expect(home.garden.size).toBe(0);
    expect(server.plants.get(id(1))).toMatchObject({ removed: true, plant: { waterings: [T, T + HOUR] } });
  });
  test('a change made while sharing is kept and sent next', async () => {
    const { safari, home } = pair();
    safari.garden.set(id(1), plant(1));
    await safari.share();
    await home.share();
    safari.edit(id(1), { waterings: [T] });
    await safari.share();
    let tapped = false;
    home.edit(id(1), { name: 'Renamed' });
    home.meanwhile = () => {
      if (!tapped) home.edit(id(1), { waterings: [T + HOUR] });
      tapped = true;
    };
    await home.share();
    await safari.share();
    for (const device of [home, safari]) expect(device.garden.get(id(1))).toMatchObject({ name: 'Renamed', waterings: [T, T + HOUR] });
  });
  test('after the server is restored to an earlier point, newer plants and history return', async () => {
    const { server, safari, home } = pair();
    safari.garden.set(id(1), plant(1));
    await safari.share();
    await home.share();
    const earlier = copy({ plants: server.plants, photos: server.photos, revision: server.revision });
    safari.edit(id(1), { waterings: [T] });
    safari.garden.set(id(2), plant(2, { photo: photo(2) }));
    await safari.share();
    Object.assign(server, earlier, { garden: crypto.randomUUID() });
    // Also when the app was only asking for news.
    for (const device of [home, safari, home]) await device.share(false);
    for (const device of [home, safari]) {
      expect(names(device)).toEqual(['Plant 1', 'Plant 2']);
      expect(device.garden.get(id(1))!.waterings).toEqual([T]);
    }
  });
  /** Lose the connection once, at the first request or reply that matches. */
  const loseOnce = (device: FakeDevice, when: 'request' | 'reply', match: RegExp) => {
    const { request } = device.ports;
    device.ports.request = async (path, init) => {
      const hit = match.test((init?.method ?? 'GET') + ' ' + path);
      if (hit) device.ports.request = request;
      if (hit && when === 'request') throw new Stop('offline');
      const response = await request(path, init);
      if (hit) throw new Stop('offline');
      return response;
    };
  };
  test('an undo after a lost reply stays undone', async () => {
    const { server, safari } = pair();
    safari.garden.set(id(1), plant(1));
    await safari.share();
    safari.edit(id(1), { waterings: [T] });
    loseOnce(safari, 'reply', /PUT .*plants/);
    await expect(safari.share()).rejects.toThrow('offline');
    expect(server.plants.get(id(1))!.plant!.waterings).toEqual([T]);
    safari.edit(id(1), { waterings: [] });
    await safari.share();
    expect(safari.garden.get(id(1))!.waterings).toEqual([]);
    expect(server.plants.get(id(1))!.plant!.waterings).toEqual([]);
  });
  test('a removal whose request or reply is lost still goes through', async () => {
    for (const when of ['request', 'reply'] as const) {
      const { server, safari } = pair();
      safari.garden.set(id(1), plant(1));
      await safari.share();
      safari.remove(id(1));
      loseOnce(safari, when, /DELETE/);
      await expect(safari.share()).rejects.toThrow('offline');
      await safari.share();
      expect(safari.garden.size).toBe(0);
      expect(server.plants.get(id(1))!.removed).toBe(true);
    }
  });
  test('a plant that could not be fetched is fetched next time', async () => {
    const { safari, home } = pair();
    safari.garden.set(id(1), plant(1, { photo: photo(1) }));
    await safari.share();
    const { request } = home.ports;
    home.ports.request = async (path, init) => (path.includes('/photos/') ? new Response(null, { status: 404 }) : request(path, init));
    expect((await home.share()).failed).toHaveLength(1);
    home.ports.request = request;
    await home.share(false);
    expect(home.garden.get(id(1))).toEqual(plant(1, { photo: photo(1) }));
  });
  test('the other device saves between the question and the answer', async () => {
    const { server, safari, home } = pair();
    safari.garden.set(id(1), plant(1));
    await safari.share();
    await home.share();
    home.edit(id(1), { waterings: [T] });
    safari.edit(id(1), { waterings: [T + HOUR] });
    const { request } = safari.ports;
    safari.ports.request = async (path, init) => {
      if (init?.method === 'PUT') {
        safari.ports.request = request;
        await home.share();
      }
      return request(path, init);
    };
    await safari.share();
    expect(safari.garden.get(id(1))!.waterings).toEqual([T, T + HOUR]);
    expect(server.plants.get(id(1))!.plant!.waterings).toEqual([T, T + HOUR]);
  });
  test('one plant that can\'t be shared does not hold up the others', async () => {
    const { safari, home } = pair();
    safari.garden.set(id(1), plant(1, { interval: 1000 }));
    safari.garden.set(id(2), plant(2));
    expect(await safari.share()).toEqual({ failed: ['Plant 1'] });
    await home.share();
    expect(names(home)).toEqual(['Plant 2']);
    expect(names(safari)).toEqual(['Plant 1', 'Plant 2']);
    expect(await countUnsent(safari.ports)).toBe(1);
  });
  test('stops with the reason, and changes nothing', async () => {
    const cases = [
      [401, 'signin'], [429, 'limited'], [503, 'failed'],
    ] as const;
    for (const [code, reason] of cases) {
      const { safari } = pair();
      safari.garden.set(id(1), plant(1));
      safari.ports.request = async () => new Response(null, { status: code, headers: { 'Retry-After': '40' } });
      const stop = await safari.share().catch((error) => error);
      expect(stop).toBeInstanceOf(Stop);
      expect(stop).toMatchObject({ reason, retrySeconds: code === 429 ? 40 : 0 });
      expect(names(safari)).toEqual(['Plant 1']);
    }
    const { server, safari } = pair();
    server.format = 2;
    expect(await safari.share().catch((error) => error.reason)).toBe('update');
  });
});

describe('random changes with a bad connection', () => {
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  async function run(seed: number, removals: boolean) {
    const next = random(seed);
    const chance = (share: number) => next() < share;
    const one = <V>(values: V[]) => values[Math.floor(next() * values.length)];
    const { server, safari, home } = pair();
    const devices = [safari, home];
    safari.garden.set(id(1), plant(1, { photo: photo(1) }));
    home.garden.set(id(2), plant(2));
    let now = T;
    const added = new Map<number, string>();
    const undone = new Set<number>();
    const unsure = new Set<number>();
    let removed = false;
    const entries = (p: Pick<Plant, 'waterings' | 'checks'> | null | undefined | 'removed') =>
      p && p !== 'removed' ? [...p.waterings, ...(p.checks ?? []).map(({ at }) => at)] : [];

    function tap(device: FakeDevice) {
      const p = one([...device.garden.values()]);
      if (!p) return;
      now += 60_000 + Math.floor(next() * HOUR);
      const kind = next();
      if (kind < 0.35) {
        device.edit(p.id, { waterings: [...p.waterings, now].sort((a, b) => a - b), soilCheck: undefined });
        added.set(now, p.id);
      } else if (kind < 0.55) {
        device.edit(p.id, { checks: [...(p.checks ?? []), check(now)] });
        added.set(now, p.id);
      } else if (kind < 0.7) {
        const at = one(entries(p));
        if (at === undefined) return;
        device.edit(p.id, { waterings: p.waterings.filter((t) => t !== at), checks: p.checks?.filter((c) => c.at !== at) });
        undone.add(at);
        // A device can't tell an undo from a message that never arrived, so these may return.
        const has = (value: Parameters<typeof entries>[0]) => entries(value).includes(at);
        const row = device.rows.get(p.id);
        const other = devices.find((d) => d !== device)!;
        if (has(other.garden.get(p.id)) && !has(other.rows.get(p.id)?.base)) unsure.add(at);
        if (!has(row?.base) && !row?.sent.some(has) && has(server.plants.get(p.id)?.plant)) unsure.add(at);
      } else if (kind < 0.8) device.edit(p.id, { name: 'Name ' + now });
      else if (kind < 0.9) device.edit(p.id, { photo: chance(0.2) ? null : photo(now) });
      else if (removals) {
        device.remove(p.id);
        removed = true;
      } else device.edit(p.id, { soilCheck: { feel: 'damp', at: now } });
    }
    let stopped = false;
    for (const device of devices) {
      device.trouble = (when) => {
        // Once the app has stopped, nothing else happens in this round.
        stopped ||= when === 'step' && chance(0.02);
        if (stopped) throw new Stopped();
        if (when !== 'step' && chance(0.08)) throw new Stop('offline');
      };
      device.meanwhile = () => {
        if (chance(0.15)) tap(device);
      };
    }
    async function share(device: FakeDevice, scan: boolean) {
      await device.share(scan).catch((error) => {
        if (!(error instanceof Stop || error instanceof Stopped)) throw error;
      });
      // Perhaps stopped after saving news here, before noting that it came from the server.
      if (stopped)
        for (const [key, p] of device.garden)
          for (const at of entries(p)) if (!entries(device.rows.get(key)?.base).includes(at)) unsure.add(at);
      stopped = false;
    }
    for (let step = 0; step < 30; step++) {
      const device = one(devices);
      if (chance(0.55)) tap(device);
      else await share(device, chance(0.9));
    }
    for (const device of devices) {
      device.trouble = () => {};
      device.meanwhile = () => {};
    }
    for (let i = 0; i < 3; i++) for (const device of devices) expect({ seed, ...(await device.share()) }).toEqual({ seed, failed: [] });

    const alive = [...server.plants].filter(([, row]) => !row.removed).map(([key]) => key).sort();
    for (const device of devices) expect({ seed, plants: [...device.garden.keys()].sort() }).toEqual({ seed, plants: alive });
    for (const key of alive) {
      const [a, b] = devices.map((device) => device.garden.get(key)!);
      expect({ seed, same: same({ ...a, photo: null }, { ...b, photo: null }) && Bun.deepEquals(a.photo, b.photo) }).toEqual({ seed, same: true });
    }
    for (const device of devices) expect(await countUnsent(device.ports)).toBe(0);
    if (removed) return;
    expect(alive).toEqual([id(1), id(2)]);
    for (const key of alive) {
      const wanted = [...added].filter(([at, owner]) => owner === key && !undone.has(at)).map(([at]) => at);
      const found = entries(safari.garden.get(key)).filter((at) => !(undone.has(at) && unsure.has(at)));
      expect({ seed, key, entries: found.sort() }).toEqual({ seed, key, entries: wanted.sort() });
    }
  }
  test('both end up the same and no history is lost', async () => {
    for (let seed = 1; seed <= 1000; seed++) await run(seed, false);
  }, 60_000);
  test('both agree when plants are removed too', async () => {
    for (let seed = 1; seed <= 1000; seed++) await run(seed, true);
  }, 60_000);
});
