import { isPhoto, readPlant, readSharedPlant, type Plant, type SharedPlant } from '@plantcare/api-types/plant';
import { same, settle, type Device, type Server } from './combine';

// One round of bringing this device and the shared garden together. See plans/shared-garden.md.
// Storage and requests are passed in, so the tests can run it with two devices and a broken connection.

/** The newest format of shared plants this version understands. */
const FORMAT = 1;

/** What this device remembers about a plant it shares. `revision` is the server's number for `base`. */
export type Row = Omit<Device, 'plant'> & { revision: number };
export const NEW_ROW: Row = { base: null, sent: [], removing: false, revision: 0 };
export type Meta = { garden: string; since: number };

export type Ports = {
  plants(): Promise<Plant[]>;
  plant(id: string): Promise<Plant | undefined>;
  /** Save or remove a plant, unless it is no longer as `expected`. False if so. */
  replace(id: string, expected: Plant | undefined, next: Plant | null): Promise<boolean>;
  rows(): Promise<Map<string, Row>>;
  row(id: string): Promise<Row | undefined>;
  /** Read and write in one step, because the owner can remove a plant at any time. Null forgets the plant. */
  change(id: string, next: (row: Row) => Row | null): Promise<void>;
  meta(): Promise<Meta | undefined>;
  setMeta(meta: Meta, forgetRows?: boolean): Promise<void>;
  request(path: string, init?: RequestInit): Promise<Response>;
};

export type Reason = 'offline' | 'signin' | 'limited' | 'update' | 'failed';
/** Nothing more can be done for now. */
export class Stop extends Error {
  constructor(
    readonly reason: Reason,
    readonly retrySeconds = 0,
  ) {
    super(reason);
  }
}

async function hash(photo: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', photo));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function toShared(plant: Plant): Promise<SharedPlant> {
  return { ...readPlant({ ...plant, photo: null }), photo: plant.photo && (await hash(plant.photo)) };
}

/** Whether this device has something the server should get. */
async function unsent(plant: Plant | undefined, row: Row | undefined) {
  if (row?.removing) return true;
  if (!plant) return false;
  return !row?.base || row.base === 'removed' || !same(await toShared(plant), row.base);
}
/** How many plants have changes the server hasn't confirmed. */
export async function countUnsent(ports: Ports) {
  const [plants, rows] = [await ports.plants(), await ports.rows()];
  const saved = new Map(plants.map((p) => [p.id, p]));
  let count = 0;
  for (const id of new Set([...saved.keys(), ...rows.keys()]))
    if (await unsent(saved.get(id), rows.get(id)).catch(() => true)) count++;
  return count;
}

type Seen = { revision: number; removed: boolean; plant: SharedPlant | null };
type Listed = { id: string; revision: number; removed: boolean };
type List = Meta & { format: number; revision: number; plants: Listed[] };

/**
 * `scan` looks for changes made on this device. Without it, only the server's news is fetched.
 * Returns the names of plants that couldn't be shared. The others are done.
 */
export async function exchange(ports: Ports, scan: boolean): Promise<{ failed: string[] }> {
  async function ask(path: string, init?: RequestInit) {
    const response = await ports.request('/api/garden' + path, init);
    if (response.status === 401) throw new Stop('signin');
    if (response.status === 429) throw new Stop('limited', Number(response.headers.get('Retry-After')) || 60);
    if (response.status >= 500) throw new Stop('failed');
    return response;
  }
  async function list(since: number) {
    const response = await ask('?since=' + since);
    const found = response.ok && ((await response.json()) as List);
    if (!found) throw new Stop('failed');
    if (found.format > FORMAT) throw new Stop('update');
    return found;
  }
  const seenFrom = async (response: Response): Promise<Seen> => {
    const { revision, removed, plant } = (await response.json()) as Seen;
    return { revision, removed, plant: plant && readSharedPlant(plant) };
  };
  async function download(id: string): Promise<Seen> {
    const response = await ask('/plants/' + id);
    if (response.status === 404) return { revision: 0, removed: false, plant: null };
    if (!response.ok) throw new Error('Plant not available');
    return seenFrom(response);
  }
  async function photoOf(wanted: string, here?: { plant: Plant; shared: SharedPlant } | null) {
    if (here?.shared.photo === wanted) return here.plant.photo!;
    const response = await ask('/photos/' + wanted);
    const photo = response.ok && (await response.arrayBuffer());
    if (!photo || (await hash(photo)) !== wanted || !isPhoto(photo)) throw new Error('Photo not available');
    return photo;
  }
  /** The new revision, or the server's version if it has changed. */
  async function send(plant: SharedPlant, photo: ArrayBuffer | null, seen: Seen): Promise<number | Seen> {
    // A plant is refused until its photo is there.
    if (photo && plant.photo !== seen.plant?.photo) {
      const sent = await ask('/photos/' + plant.photo, { method: 'PUT', body: photo });
      if (!sent.ok) throw new Error('Photo refused');
    }
    const body = JSON.stringify({ base: seen.revision, plant });
    const response = await ask('/plants/' + plant.id, { method: 'PUT', body });
    if (response.status === 409) return seenFrom(response);
    if (!response.ok) throw new Error('Plant refused');
    return ((await response.json()) as Seen).revision;
  }
  async function remove(id: string, revision: number): Promise<number | Seen> {
    const response = await ask('/plants/' + id + '?base=' + revision, { method: 'DELETE' });
    if (response.status === 409) return seenFrom(response);
    if (response.status === 404) return 0;
    if (!response.ok) throw new Error('Removal refused');
    return ((await response.json()) as Seen).revision;
  }

  async function bringTogether(id: string, listed?: Listed) {
    let news = listed && (await download(id));
    for (let attempt = 0; attempt < 6; attempt++) {
      const row = (await ports.row(id)) ?? NEW_ROW;
      const seen = news ?? {
        revision: row.revision,
        removed: row.base === 'removed',
        plant: row.base === 'removed' ? null : row.base,
      };
      // Revision 0 means the server never had it.
      const server: Server = seen.revision ? seen : null;
      const theirs = server && !server.removed ? server.plant : null;
      const plant = await ports.plant(id);
      const here = plant ? { plant, shared: await toShared(plant) } : null;
      const { plant: want, archive } = settle({ ...row, plant: here?.shared ?? null }, server);
      const gone = (revision: number) =>
        ports.change(id, () => ({ base: 'removed', sent: [], removing: false, revision }));

      if (archive) {
        // Sent before the plant leaves this device. If the app stops in between, the plant stays.
        const sent = await send(archive, archive.photo ? await photoOf(archive.photo, here) : null, seen);
        if (typeof sent !== 'number') {
          news = sent;
          continue;
        }
        const removed = await remove(id, sent);
        news = typeof removed === 'number' ? { revision: removed, removed: true, plant: archive } : removed;
        if (typeof removed !== 'number' || !(await ports.replace(id, plant, null))) continue;
        return gone(removed);
      }

      const photo = want?.photo ? await photoOf(want.photo, here) : null;
      // First this device, then what it remembers, then the server. See `settle`.
      if (want ? !here || !same(want, here.shared) : plant)
        if (!(await ports.replace(id, plant, want && { ...want, photo }))) continue;
      await ports.change(id, (now) => ({
        ...now,
        ...(now.revision !== seen.revision && {
          base: server && (server.removed ? ('removed' as const) : server.plant),
          sent: [],
          revision: seen.revision,
        }),
        // The other device changed the plant, so it stays.
        removing: now.removing && !(row.removing && want),
      }));

      if (want && !(theirs && same(want, theirs))) {
        // Remembered first. The reply may never arrive.
        await ports.change(id, (now) => ({
          ...now,
          sent: now.sent.some((version) => same(version, want)) ? now.sent : [...now.sent, want],
        }));
        const sent = await send(want, photo, seen);
        if (typeof sent === 'number') return ports.change(id, (now) => ({ ...now, base: want, sent: [], revision: sent }));
        news = sent;
      } else if (!want && theirs) {
        const removed = await remove(id, seen.revision);
        if (typeof removed === 'number') return gone(removed);
        news = removed;
      } else {
        if (!want) await (server ? gone(seen.revision) : ports.change(id, () => null));
        return;
      }
    }
    throw new Error('The plant kept changing');
  }

  let meta = await ports.meta();
  let found = await list(meta?.since ?? 0);
  if (!meta || meta.garden !== found.garden || found.revision < meta.since) {
    // The server was restored to an earlier point. What both sides once shared no longer holds.
    const restored = !!meta;
    meta = { garden: found.garden, since: 0 };
    await ports.setMeta(meta, restored);
    if (restored) {
      found = await list(0);
      scan = true;
    }
  }
  const failed: string[] = [];
  if (scan || found.plants.length) {
    const rows = await ports.rows();
    const saved = new Map((await ports.plants()).map((p) => [p.id, p]));
    const news = new Map(found.plants.filter(({ id, revision }) => rows.get(id)?.revision !== revision).map((item) => [item.id, item]));
    for (const id of new Set([...news.keys(), ...(scan ? [...rows.keys(), ...saved.keys()] : [])])) {
      const [item, row, plant] = [news.get(id), rows.get(id), saved.get(id)];
      try {
        if (item?.removed && !plant && !row?.removing) {
          // Nothing to compare. Remember it, so a plant restored from a backup file counts as brought back.
          await ports.change(id, (now) => ({ ...now, base: 'removed', sent: [], revision: item.revision }));
          continue;
        }
        // A shared plant that is merely missing here comes back.
        const missing = !plant && !!row?.base && row.base !== 'removed';
        if (item || missing || (await unsent(plant, row))) await bringTogether(id, item);
      } catch (error) {
        if (error instanceof Stop) throw error;
        failed.push(plant?.name ?? 'A plant');
      }
    }
  }
  // A plant that failed is listed again next time.
  if (!failed.length && found.revision !== meta.since) await ports.setMeta({ ...meta, since: found.revision });
  return { failed };
}
