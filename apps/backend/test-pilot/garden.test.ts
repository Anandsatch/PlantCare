import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedPlant } from '@plantcare/api-types/plant';
import type { PilotEnv } from '../src/pilot';

beforeEach(async () => {
  await storage((sql) => sql.exec('DELETE FROM plants; DELETE FROM photos; DELETE FROM pieces; UPDATE meta SET revision = 0'));
  const limits = (env as unknown as PilotEnv).PILOT_LIMITS;
  await runInDurableObject(limits.get(limits.idFromName('garden')), (_, state) => state.storage.deleteAll());
});
afterEach(() => vi.useRealTimers());

const origin = 'https://private.test';
const auth = { Authorization: 'Basic ' + btoa('garden:' + 'x'.repeat(24)) };
const DAY = 86_400_000;
const ID = '3f0e8a52-6d1b-4c7e-9a55-0b9f3d2c1e4a';
const OTHER = '9b2d7c10-1f4e-4b6a-8c3d-7e5f6a1b2c3d';
const plant: SharedPlant = {
  id: ID, name: 'Alba', species: 'pothos', label: 'Pothos', indoor: true, interval: null, waterings: [1_780_000_000_000], photo: null,
};
const send = (method: string, path = '', body?: BodyInit, headers: Record<string, string> = auth) =>
  SELF.fetch(origin + '/api/garden' + path, { method, body, headers });
const list = async (since = 0) => (await send('GET', '?since=' + since)).json<any>();
const put = (base: number, change: object = {}, id = ID) =>
  send('PUT', '/plants/' + id, JSON.stringify({ base, plant: { ...plant, id, ...change } }));
const remove = (base: number, id = ID) => send('DELETE', '/plants/' + id + '?base=' + base);
const storage = <T>(task: (sql: SqlStorage) => T) => {
  const ns = (env as unknown as PilotEnv).GARDEN;
  return runInDurableObject(ns.get(ns.idFromName('garden')), (_, state) => task(state.storage.sql));
};

function jpeg(size = 300, seed = 0) {
  const bytes = new Uint8Array(size).map((_, i) => (i * 7 + seed) & 255);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, 0xff, 0xc0, 0, 11, 8, 3, 0, 4, 0, 1, 1, 17, 0]);
  return bytes;
}
const hash = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function upload(bytes = jpeg()) {
  const name = await hash(bytes);
  expect((await send('PUT', '/photos/' + name, bytes)).status).toBe(200);
  return name;
}

describe('Shared garden storage', () => {
  it('starts empty, with an ID that stays the same', async () => {
    const first = await list();
    expect(first).toEqual({ ok: true, format: 1, garden: expect.stringMatching(/^[0-9a-f-]{36}$/), revision: 0, plants: [] });
    expect((await list()).garden).toBe(first.garden);
  });

  it('saves a plant and returns it unchanged', async () => {
    const full = {
      name: '👩‍👩‍👧‍👦 <b>', interval: 9, indoor: false,
      waterings: [1_780_000_000_000, 1_781_000_000_000],
      dateOnly: { 1780000000000: '2026-05-28' },
      soilCheck: { feel: 'dry', at: 1_781_000_000_001, recheck: 1_781_500_000_000 },
      checks: [{ at: 5, heading: 'Healthy', detail: 'Fine', steps: ['Wait'] }],
      adjustment: { cause: 'overwatering', at: 5, until: 6 },
    };
    const res = await put(0, full);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revision: 1 });
    expect(await (await send('GET', '/plants/' + ID)).json()).toEqual({
      ok: true, revision: 1, removed: false, plant: { ...plant, ...full },
    });
  });

  it('lists only what changed since a revision', async () => {
    await put(0);
    await put(0, {}, OTHER);
    await put(1, { name: 'New' });
    expect(await list()).toMatchObject({
      revision: 3,
      plants: [{ id: OTHER, revision: 2, removed: false }, { id: ID, revision: 3, removed: false }],
    });
    expect((await list(2)).plants).toEqual([{ id: ID, revision: 3, removed: false }]);
    expect((await list(3)).plants).toEqual([]);
  });

  it('refuses a change based on an old version, and sends the current one', async () => {
    await put(0);
    await put(1, { name: 'From Safari' });
    for (const base of [0, 1, 99]) {
      const res = await put(base, { name: 'From the app' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, message: 'changed', revision: 2, removed: false, plant: { name: 'From Safari' } });
    }
    expect((await remove(1)).status).toBe(409);
    expect((await list()).revision).toBe(2);
  });

  it('accepts one of two changes sent at the same moment', async () => {
    await put(0);
    const results = await Promise.all(['A', 'B', 'C'].map((name) => put(1, { name })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await list()).revision).toBe(2);
  });

  it('treats a repeat after a lost reply as already done', async () => {
    await put(0);
    await put(1, { name: 'New' });
    const again = await put(1, { name: 'New' });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, revision: 2 });
    await remove(2);
    expect(await (await remove(2)).json()).toEqual({ ok: true, revision: 3 });
    expect((await list()).revision).toBe(3);
  });

  it('marks a plant as removed, keeps its data and can bring it back', async () => {
    await put(0);
    expect((await remove(1)).status).toBe(200);
    expect((await list()).plants).toEqual([{ id: ID, revision: 2, removed: true }]);
    expect(await (await send('GET', '/plants/' + ID)).json()).toMatchObject({ revision: 2, removed: true, plant: { name: 'Alba' } });
    // Someone who hasn't seen the removal is told about it first.
    const stale = await put(1, { name: 'Edited' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ removed: true });
    expect((await put(2)).status).toBe(200);
    expect((await list()).plants).toEqual([{ id: ID, revision: 3, removed: false }]);
  });

  it('answers 404 for a plant or photo it never had', async () => {
    for (const path of ['/plants/' + ID, '/photos/' + '0'.repeat(64)]) expect((await send('GET', path)).status).toBe(404);
    expect((await remove(0)).status).toBe(404);
  });

  it('refuses anything that is not a plant', async () => {
    const bad = [
      '', '[]', 'null', '{', JSON.stringify({ base: 0 }), JSON.stringify({ base: -1, plant }), JSON.stringify({ base: '0', plant }),
      ...[{ id: OTHER }, { name: ' ' }, { waterings: [2, 1] }, { photo: 'x' }, { photo: undefined }, { species: '<b>' }, { fromTheFuture: 1 }]
        .map((change) => JSON.stringify({ base: 0, plant: { ...plant, ...change } })),
    ];
    for (const body of bad) expect((await send('PUT', '/plants/' + ID, body)).status, body).toBe(400);
    expect((await send('PUT', '/plants/nope', JSON.stringify({ base: 0, plant }))).status).toBe(404);
    expect((await send('GET', '?since=-1')).status).toBe(400);
    expect((await send('GET', '?since=x')).status).toBe(400);
    expect((await send('DELETE', '/plants/' + ID)).status).toBe(400);
    expect((await list()).revision).toBe(0);
  });

  it('refuses a plant that is too large', async () => {
    expect((await send('PUT', '/plants/' + ID, 'x'.repeat(1_600_000))).status).toBe(413);
  });

  it('keeps a plant with ten years of daily waterings', async () => {
    const waterings = Array.from({ length: 3650 }, (_, i) => 1_400_000_000_000 + i * DAY);
    expect((await put(0, { waterings })).status).toBe(200);
    expect(((await (await send('GET', '/plants/' + ID)).json()) as any).plant.waterings).toEqual(waterings);
  });

  describe('restoring an earlier point', () => {
    const restore = (body: unknown, headers: Record<string, string> = auth) => send('POST', '/restore', JSON.stringify(body), headers);
    const mark = '0000007b-0000b26e-00001538-0c3e87bb37b3db5cc52eedb93cd3b96b';
    /** The local runtime can't restore. These stand in for Cloudflare's two calls. */
    async function pretend() {
      const calls: unknown[] = [];
      const ns = (env as unknown as PilotEnv).GARDEN;
      await runInDurableObject(ns.get(ns.idFromName('garden')), (_, state) => {
        state.storage.getBookmarkForTime = async (time) => (calls.push(time), mark);
        state.storage.onNextSessionRestoreBookmark = async (bookmark) => (calls.push(bookmark), 'undo-text');
      });
      return calls;
    }

    // First, because the stand-ins below stay until the storage restarts.
    it('says so where restoring is not available', async () => {
      const { garden } = await list();
      const res = await restore({ to: new Date(Date.now() - DAY).toISOString() });
      expect(res.status).toBe(501);
      expect(await res.json()).toMatchObject({ message: 'restore_unavailable', reason: expect.stringContaining('Error') });
      expect((await list()).garden).toBe(garden);
    });

    it('restarts the storage and gives the garden a new ID', async () => {
      await put(0);
      const before = await list();
      const calls = await pretend();
      const at = new Date(Date.now() - DAY).toISOString();
      const res = await restore({ to: at });
      expect(res.status).toBe(200);
      const after = await list();
      expect(await res.json()).toEqual({ ok: true, undo: 'undo-text', garden: after.garden, plants: 1 });
      expect(after.garden).not.toBe(before.garden);
      expect(after.plants).toEqual(before.plants);
      expect(calls).toEqual([Date.parse(at), mark]);
      expect((await list()).garden).toBe(after.garden);
    });

    it('can repeat only the new ID', async () => {
      await put(0);
      const calls = await pretend();
      const before = await list();
      const res = await restore({ to: 'renew' });
      const after = await list();
      expect(await res.json()).toEqual({ ok: true, garden: after.garden, plants: 1 });
      expect(after.garden).not.toBe(before.garden);
      expect(calls).toEqual([]);
    });

    it('takes the undo text from an earlier restore', async () => {
      const calls = await pretend();
      expect((await restore({ to: mark })).status).toBe(200);
      expect(calls).toEqual([mark]);
    });

    it('refuses other times, pages and methods, and changes nothing', async () => {
      const calls = await pretend();
      const { garden } = await list();
      const times = [undefined, null, 5, '', 'yesterday', new Date(Date.now() + DAY).toISOString(), new Date(Date.now() - 31 * DAY).toISOString()];
      for (const to of times) expect((await restore({ to })).status, String(to)).toBe(400);
      expect((await send('POST', '/restore', '{')).status).toBe(400);
      expect((await restore({ to: mark }, { ...auth, 'Sec-Fetch-Mode': 'cors' })).status).toBe(403);
      expect((await restore({ to: mark }, {})).status).toBe(401);
      expect((await send('GET', '/restore')).status).toBe(404);
      for (const step of ['renew', 'restart', 'prepare']) expect((await send('POST', '/' + step, '{}')).status).toBe(404);
      expect(calls).toEqual([]);
      expect((await list()).garden).toBe(garden);
    });
  });

  describe('photos', () => {
    it('stores and returns the exact bytes, up to the largest the app allows', async () => {
      for (const size of [300, 3 * 1024 * 1024]) {
        const bytes = jpeg(size);
        const name = await upload(bytes);
        const res = await send('GET', '/photos/' + name);
        expect(res.headers.get('Content-Type')).toBe('image/jpeg');
        expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
        expect(res.headers.get('Cache-Control')).toContain('no-store');
        expect(await hash(new Uint8Array(await res.arrayBuffer()))).toBe(name);
      }
    });

    it('refuses a wrong hash, another file type and a photo that is too large', async () => {
      expect((await send('PUT', '/photos/' + '0'.repeat(64), jpeg())).status).toBe(400);
      const text = new TextEncoder().encode('<script>');
      expect((await send('PUT', '/photos/' + (await hash(text)), text)).status).toBe(400);
      const huge = jpeg(3 * 1024 * 1024 + 1);
      expect((await send('PUT', '/photos/' + (await hash(huge)), huge)).status).toBe(413);
      expect(await storage((sql) => sql.exec('SELECT count(*) AS n FROM photos').one().n)).toBe(0);
    });

    it('refuses a plant until its photo has arrived', async () => {
      const bytes = jpeg();
      const photo = await hash(bytes);
      const early = await put(0, { photo });
      expect(early.status).toBe(422);
      expect(await early.json()).toMatchObject({ message: 'photo_missing' });
      await upload(bytes);
      expect((await put(0, { photo })).status).toBe(200);
    });

    it('deletes a photo only after 30 days without a plant', async () => {
      const [first, second] = [await upload(jpeg(300, 1)), await upload(jpeg(300, 2))];
      await put(0, { photo: first });
      await put(0, { photo: first }, OTHER);
      await put(1, { photo: second });
      const now = Date.now();
      const has = async (name: string) => (await send('GET', '/photos/' + name)).status === 200;
      vi.useFakeTimers({ now, toFake: ['Date'] });
      const later = async (days: number) => {
        vi.setSystemTime(now + days * DAY);
        await upload(jpeg(300, 100 + days));
      };
      // The other plant still uses it.
      await later(40);
      expect(await has(first)).toBe(true);
      await put(2, { photo: null }, OTHER);
      await later(69);
      expect(await has(first)).toBe(true);
      await later(71);
      expect(await has(first)).toBe(false);
      expect(await has(second)).toBe(true);
      // No bytes are left behind.
      expect(await storage((sql) => sql.exec('SELECT count(*) AS n FROM pieces WHERE hash NOT IN (SELECT hash FROM photos)').one().n)).toBe(0);
    });

    it('keeps the data of a removed plant for 30 days, and the removal itself for good', async () => {
      const photo = await upload();
      await put(0, { photo });
      await remove(1);
      const now = Date.now();
      vi.useFakeTimers({ now: now + 29 * DAY, toFake: ['Date'] });
      await put(0, {}, OTHER);
      expect(await (await send('GET', '/plants/' + ID)).json()).toMatchObject({ plant: { photo } });
      expect((await send('GET', '/photos/' + photo)).status).toBe(200);
      vi.setSystemTime(now + 31 * DAY);
      await put(3, { name: 'Later' }, OTHER);
      expect(await (await send('GET', '/plants/' + ID)).json()).toEqual({ ok: true, revision: 2, removed: true, plant: null });
      expect((await send('GET', '/photos/' + photo)).status).toBe(404);
      expect((await list()).plants).toContainEqual({ id: ID, revision: 2, removed: true });
    });
  });

  describe('access', () => {
    const paths = ['', '/plants/' + ID, '/photos/' + '0'.repeat(64)];
    it('needs the password', async () => {
      for (const path of paths)
        for (const method of ['GET', 'PUT', 'DELETE']) {
          const body = method === 'PUT' ? '{}' : undefined;
          expect((await send(method, path, body, {})).status).toBe(401);
        }
    });
    it('refuses other sites, methods and paths', async () => {
      expect((await send('GET', '', undefined, { ...auth, Origin: 'https://evil.test' })).status).toBe(403);
      expect((await send('GET', '', undefined, { ...auth, 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
      expect((await send('POST', '', '{}')).status).toBe(405);
      expect((await send('PUT', '', '{}')).status).toBe(405);
      expect((await send('DELETE', '/photos/' + '0'.repeat(64))).status).toBe(405);
      for (const path of ['/', '/plants', '/other', '/plants/' + ID + '/x']) expect((await send('GET', path)).status, path).toBe(404);
      expect((await SELF.fetch(origin + '/api/gardens', { headers: auth })).status).toBe(404);
    });
    it('has its own limit, so it never uses up photo checks', async () => {
      const now = Date.UTC(2027, 0, 1);
      vi.useFakeTimers({ now, toFake: ['Date'] });
      const limits = (env as unknown as PilotEnv).PILOT_LIMITS;
      await runInDurableObject(limits.get(limits.idFromName('garden')), (_, state) =>
        state.storage.put('garden', { minute: now / 60_000, day: now / DAY, minuteUsed: 599, dayUsed: 599 }),
      );
      expect((await send('GET')).status).toBe(200);
      const limited = await send('GET');
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
      const other = await SELF.fetch(origin + '/api/identify', { method: 'POST', headers: auth });
      expect(other.status).not.toBe(429);
    });
  });
});
