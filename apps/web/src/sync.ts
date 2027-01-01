import { countUnsent, exchange, NEW_ROW, Stop, type Meta, type Ports, type Reason, type Row } from './exchange';
import { deletePlant, onOtherTab, readGarden, readOne, replacePlant, whenSaved } from './garden';

// When to share the garden, and what this device remembers about it. Kept apart from the garden's own
// database, so an earlier version of the app can still open that. See plans/shared-garden.md.

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('plantcare-sync', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('rows');
      request.result.createObjectStore('meta');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}
async function remember<T>(mode: IDBTransactionMode, task: (rows: IDBObjectStore, meta: IDBObjectStore, done: (value: T) => void) => void) {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['rows', 'meta'], mode);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error || new Error('Not saved'));
      task(tx.objectStore('rows'), tx.objectStore('meta'), (result) => {
        value = result;
      });
    });
  } finally {
    db.close();
  }
}
const changeRows = (ids: string[], next: (row: Row) => Row | null) =>
  remember<void>('readwrite', (rows) => {
    for (const id of ids) {
      const request = rows.get(id);
      request.onsuccess = () => {
        const row = next(request.result ?? NEW_ROW);
        if (row) rows.put(row, id);
        else rows.delete(id);
      };
    }
  });

const ports: Ports = {
  plants: readGarden,
  plant: readOne,
  replace: replacePlant,
  rows: () =>
    remember('readonly', (rows, _, done) => {
      const all = new Map<string, Row>();
      done(all);
      const request = rows.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        all.set(String(cursor.key), cursor.value);
        cursor.continue();
      };
    }),
  row: (id) =>
    remember('readonly', (rows, _, done) => {
      const request = rows.get(id);
      request.onsuccess = () => done(request.result);
    }),
  change: (id, next) => changeRows([id], next),
  meta: () =>
    remember('readonly', (_, meta, done) => {
      const request = meta.get('garden');
      request.onsuccess = () => done(request.result);
    }),
  setMeta: (value: Meta, forgetRows) =>
    remember('readwrite', (rows, meta) => {
      if (forgetRows) rows.clear();
      meta.put(value, 'garden');
    }),
  async request(path, init) {
    try {
      const response = await fetch(path, { ...init, signal: AbortSignal.timeout(30_000) });
      // Read it here, so a reply that breaks off counts as lost too.
      const body = await response.arrayBuffer();
      return new Response(body, { status: response.status, headers: response.headers });
    } catch {
      throw new Stop('offline');
    }
  },
};

/** Written down before the plant leaves, or it would be downloaded again. */
export async function removePlant(id: string) {
  await changeRows([id], (row) => ({ ...row, removing: true }));
  try {
    await deletePlant(id);
  } catch (error) {
    await changeRows([id], (row) => ({ ...row, removing: false })).catch(() => {});
    throw error;
  }
}
/** Call before restoring these plants from a backup file, or an earlier removal would take them away again. */
export const bringBack = (ids: string[]) =>
  changeRows(ids, (row) => ({ ...row, removing: false, base: row.base ?? 'removed' }));

export type Sharing = {
  state: 'starting' | 'sending' | 'saved' | Reason;
  /** Plants with changes the server hasn't confirmed. */
  waiting: number;
  /** Names of plants the server wouldn't take. */
  failed: string[];
};
let current: Sharing = { state: 'starting', waiting: 0, failed: [] };
export const sharing = () => current;

/** Look for changes made on this device. Without any, only the server is asked for news. */
let scan = true;
let running = false;
let again = false;
let notBefore = 0;
let timer = 0;

async function round(): Promise<Sharing> {
  const looked = scan;
  scan = false;
  try {
    if (!navigator.onLine) throw new Stop('offline');
    const { failed } = await exchange(ports, looked);
    if (failed.length) scan = true;
    return { state: failed.length ? 'failed' : 'saved', waiting: failed.length, failed };
  } catch (error) {
    scan = true;
    const stop = error instanceof Stop ? error : new Stop('failed');
    notBefore = Date.now() + stop.retrySeconds * 1000;
    return { state: stop.reason, waiting: await countUnsent(ports).catch(() => 0), failed: [] };
  }
}

function soon(onChange: () => void, ms: number) {
  clearTimeout(timer);
  timer = window.setTimeout(() => void share(onChange), ms);
}
/**
 * Share changes and fetch news now, one tab at a time. `onChange` runs when there is something new to show.
 * An iPhone stops a web app in the background, so this runs only while the app is in view.
 */
export async function share(onChange: () => void) {
  if (running) {
    again = true;
    return;
  }
  if (document.hidden || Date.now() < notBefore) return;
  running = true;
  do {
    again = false;
    const result = await navigator.locks.request('plantcare-sync', { ifAvailable: true }, (lock) => (lock ? round() : null));
    if (result) {
      current = result;
      onChange();
    } else soon(onChange, 3000); // Another tab is busy with it, and may have missed this tab's latest change.
  } while (again && !document.hidden && Date.now() >= notBefore);
  running = false;
}
/** Share soon after each change, so several taps go together. */
export function shareChanges(onWaiting: () => void, onChange: () => void) {
  whenSaved(() => {
    scan = true;
    current = { ...current, state: 'sending' };
    onWaiting();
    soon(onChange, 1500);
  });
  onOtherTab(() => {
    scan = true;
  });
}
