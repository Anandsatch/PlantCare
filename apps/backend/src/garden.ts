import { DurableObject } from 'cloudflare:workers';
import { isHash, isPhoto, MAX_PHOTO, readSharedPlant, type SharedPlant } from '@plantcare/api-types/plant';
import type { PilotEnv } from './pilot';

// The shared garden: one copy of every plant that Safari and the Home Screen app both use.
// A device sends the revision its change is based on. If the plant has changed since, it gets the
// current version back and combines the two itself. See plans/shared-garden.md.

/** A newer number tells an older app to stop sending until it has been updated. */
const FORMAT = 1;
const MAX_PLANT = 1_500_000;
// Some runtimes refuse a value above 2 MB, so a photo is stored in pieces.
const PIECE = 1_000_000;
const KEEP_MS = 30 * 86_400_000;
export const MAX_GARDEN_BODY = Math.max(MAX_PLANT, MAX_PHOTO);

type Row = { revision: number; data: string | null; photo: string | null; removed_at: number | null };

const fail = (status: number, message: string, more = {}) =>
  Response.json({ ok: false, kind: 'error', message, ...more }, { status });
const done = (revision: number) => Response.json({ ok: true, revision });
const revision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const fromQuery = (value: string | null) => (value !== null && /^\d{1,15}$/.test(value) ? Number(value) : null);
const describe = (row: Row) => ({
  revision: row.revision,
  removed: row.removed_at !== null,
  plant: row.data === null ? null : (JSON.parse(row.data) as SharedPlant),
});

/**
 * Put the garden back as it was at `to`: a time in the past 30 days, or the `undo` text from an earlier
 * restore. The garden gets a new ID, so each device adds back what it has that the restored one lacks.
 */
export async function restoreGarden(open: () => DurableObjectStub, to: unknown): Promise<Response> {
  const step = (name: string, body?: string) => open().fetch('https://restore/' + name, { method: 'POST', body });
  let undo: string | undefined;
  // `renew` repeats only the last step. Restoring again could drop what devices have sent since.
  if (to !== 'renew') {
    const prepared = await step('prepare', JSON.stringify({ to: to ?? null }));
    if (!prepared.ok) return prepared;
    ({ undo } = (await prepared.json()) as { undo: string });
    // The storage changes only when the object restarts, which also breaks off this request.
    await step('restart').catch(() => {});
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const renewed = await step('renew').catch(() => null);
    if (renewed?.ok) return Response.json({ ok: true, undo, ...((await renewed.json()) as object) });
    await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
  }
  return fail(500, 'restored_without_new_id', { undo });
}

export class Garden extends DurableObject<PilotEnv> {
  private readonly sql: SqlStorage;

  constructor(state: DurableObjectState, env: PilotEnv) {
    super(state, env);
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), garden TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS plants (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT, photo TEXT, removed_at INTEGER);
      CREATE INDEX IF NOT EXISTS plants_by_revision ON plants (revision);
      CREATE TABLE IF NOT EXISTS photos (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, unused_since INTEGER);
      CREATE TABLE IF NOT EXISTS pieces (hash TEXT NOT NULL, at INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (hash, at));
    `);
    this.sql.exec('INSERT OR IGNORE INTO meta VALUES (1, ?, 0)', crypto.randomUUID());
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const { method } = request;
    // Only `restoreGarden` can ask for these. Requests from outside always start with /api/garden.
    if (!pathname.startsWith('/api/')) return this.restore(pathname, request);
    if (pathname === '/api/garden') {
      if (method !== 'GET') return fail(405, 'invalid_method');
      const since = searchParams.has('since') ? fromQuery(searchParams.get('since')) : 0;
      return since === null ? fail(400, 'invalid_revision') : this.list(since);
    }
    const [, kind, name] = /^\/api\/garden\/(plants|photos)\/([0-9a-f-]{36}|[0-9a-f]{64})$/.exec(pathname) ?? [];
    if (kind === 'plants' && name.length === 36) {
      if (method === 'GET') {
        const row = this.plant(name);
        return row ? Response.json({ ok: true, ...describe(row) }) : fail(404, 'not_found');
      }
      if (method === 'PUT') return this.savePlant(name, await request.arrayBuffer());
      if (method === 'DELETE') {
        const base = fromQuery(searchParams.get('base'));
        return base === null ? fail(400, 'invalid_revision') : this.removePlant(name, base);
      }
      return fail(405, 'invalid_method');
    }
    if (kind === 'photos' && isHash(name)) {
      if (method === 'GET') return this.photo(name);
      if (method === 'PUT') return this.savePhoto(name, await request.arrayBuffer());
      return fail(405, 'invalid_method');
    }
    return fail(404, 'not_found');
  }

  private async restore(step: string, request: Request) {
    const { storage } = this.ctx;
    if (step === '/prepare') {
      const { to } = (await request.json()) as { to: unknown };
      try {
        if (typeof to !== 'string') return fail(400, 'invalid_time');
        const isBookmark = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/.test(to);
        const time = Date.parse(to);
        if (!isBookmark && !(time < Date.now() && time > Date.now() - KEEP_MS)) return fail(400, 'invalid_time');
        const undo = await storage.onNextSessionRestoreBookmark(isBookmark ? to : await storage.getBookmarkForTime(time));
        return Response.json({ ok: true, undo });
      } catch (error) {
        // Such as a time before the garden existed.
        return fail(501, 'restore_unavailable', { reason: String(error) });
      }
    }
    if (step === '/restart') this.ctx.abort('Restoring the garden');
    if (step !== '/renew') return fail(404, 'not_found');
    const garden = crypto.randomUUID();
    this.sql.exec('UPDATE meta SET garden = ?', garden);
    const { plants } = this.sql.exec<{ plants: number }>('SELECT count(*) AS plants FROM plants WHERE removed_at IS NULL').one();
    return Response.json({ garden, plants });
  }

  private list(since: number) {
    const { garden, revision } = this.sql.exec<{ garden: string; revision: number }>('SELECT garden, revision FROM meta').one();
    const plants = this.sql
      .exec<{ id: string; revision: number; removed_at: number | null }>(
        'SELECT id, revision, removed_at FROM plants WHERE revision > ? ORDER BY revision',
        since,
      )
      .toArray()
      .map((row) => ({ id: row.id, revision: row.revision, removed: row.removed_at !== null }));
    return Response.json({ ok: true, format: FORMAT, garden, revision, plants });
  }

  private plant(id: string): Row | undefined {
    return this.sql.exec<Row>('SELECT revision, data, photo, removed_at FROM plants WHERE id = ?', id).toArray()[0];
  }

  private savePlant(id: string, body: ArrayBuffer) {
    if (body.byteLength > MAX_PLANT) return fail(413, 'plant_too_large');
    let base: unknown;
    let plant: SharedPlant;
    try {
      const sent = JSON.parse(new TextDecoder().decode(body)) as { base: unknown; plant: unknown };
      base = sent.base;
      plant = readSharedPlant(sent.plant);
    } catch {
      return fail(400, 'invalid_plant');
    }
    if (!revision(base) || plant.id !== id) return fail(400, 'invalid_plant');
    const data = JSON.stringify(plant);
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const row = this.plant(id);
      if (base !== (row?.revision ?? 0)) {
        // The reply to an earlier try was lost.
        if (row && row.removed_at === null && row.data === data) return done(row.revision);
        return fail(409, 'changed', row ? describe(row) : { revision: 0, removed: false, plant: null });
      }
      if (plant.photo !== null && !this.hasPhoto(plant.photo)) return fail(422, 'photo_missing');
      const next = this.nextRevision();
      this.sql.exec(
        'INSERT OR REPLACE INTO plants (id, revision, data, photo, removed_at) VALUES (?, ?, ?, ?, NULL)',
        id, next, data, plant.photo,
      );
      this.updateUse([row?.photo, plant.photo], now);
      this.tidy(now);
      return done(next);
    });
  }

  private removePlant(id: string, base: number) {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const row = this.plant(id);
      if (!row) return fail(404, 'not_found');
      if (row.removed_at !== null) return done(row.revision);
      if (base !== row.revision) return fail(409, 'changed', describe(row));
      const next = this.nextRevision();
      this.sql.exec('UPDATE plants SET revision = ?, removed_at = ? WHERE id = ?', next, now, id);
      this.updateUse([row.photo], now);
      this.tidy(now);
      return done(next);
    });
  }

  private hasPhoto(hash: string) {
    return this.sql.exec('SELECT 1 FROM photos WHERE hash = ?', hash).toArray().length > 0;
  }

  private photo(hash: string) {
    const [row] = this.sql.exec<{ size: number }>('SELECT size FROM photos WHERE hash = ?', hash).toArray();
    if (!row) return fail(404, 'not_found');
    const photo = new Uint8Array(row.size);
    for (const { at, bytes } of this.sql.exec<{ at: number; bytes: ArrayBuffer }>('SELECT at, bytes FROM pieces WHERE hash = ?', hash))
      photo.set(new Uint8Array(bytes), at);
    return new Response(photo, { headers: { 'Content-Type': 'image/jpeg' } });
  }

  private async savePhoto(hash: string, bytes: ArrayBuffer) {
    if (bytes.byteLength > MAX_PHOTO) return fail(413, 'photo_too_large');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const actual = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    if (actual !== hash || !isPhoto(bytes)) return fail(400, 'invalid_photo');
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      if (this.hasPhoto(hash)) {
        // Sending it again starts the 30 days again, so it can't vanish before its plant arrives.
        this.sql.exec('UPDATE photos SET unused_since = ? WHERE hash = ? AND unused_since IS NOT NULL', now, hash);
      } else {
        this.sql.exec('INSERT INTO photos (hash, size, unused_since) VALUES (?, ?, ?)', hash, bytes.byteLength, now);
        for (let at = 0; at < bytes.byteLength; at += PIECE)
          this.sql.exec('INSERT INTO pieces (hash, at, bytes) VALUES (?, ?, ?)', hash, at, bytes.slice(at, at + PIECE));
      }
      this.tidy(now);
      return Response.json({ ok: true });
    });
  }

  private nextRevision() {
    return this.sql.exec<{ revision: number }>('UPDATE meta SET revision = revision + 1 RETURNING revision').one().revision;
  }

  /** Note since when a photo has had no plant. A removed plant doesn't count. */
  private updateUse(hashes: (string | null | undefined)[], now: number) {
    for (const hash of new Set(hashes)) {
      if (!hash) continue;
      const used = this.sql.exec('SELECT 1 FROM plants WHERE photo = ? AND removed_at IS NULL LIMIT 1', hash).toArray().length > 0;
      this.sql.exec('UPDATE photos SET unused_since = ? WHERE hash = ?', used ? null : now, hash);
    }
  }

  /** After 30 days, drop unused photos and the data of removed plants. The removal itself stays. */
  private tidy(now: number) {
    const unused = this.sql.exec<{ hash: string }>('SELECT hash FROM photos WHERE unused_since < ?', now - KEEP_MS).toArray();
    for (const { hash } of unused) {
      this.sql.exec('DELETE FROM pieces WHERE hash = ?', hash);
      this.sql.exec('DELETE FROM photos WHERE hash = ?', hash);
    }
    this.sql.exec('UPDATE plants SET data = NULL, photo = NULL WHERE removed_at < ? AND data IS NOT NULL', now - KEEP_MS);
  }
}
