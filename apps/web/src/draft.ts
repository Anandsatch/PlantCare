import { localDay, yesterday } from './garden';

/** What someone was entering when they left or had to sign in again. Kept apart from the garden and its backups. */
export type Draft = {
  id: string;
  /** The page to return to, such as "/add". */
  page: string;
  photo: ArrayBuffer | null;
  /** When the entry last changed, not when it was stored. Tells which of two copies is newer. */
  at?: number;
  plant?: {
    /** The id it is saved under. Two copies of one entry share it, so they can't become two plants. */
    id: string;
    name: string;
    species: string;
    label: string;
    /** The species came from the photo, so a new photo clears it. */
    fromPhoto: boolean;
    outdoors: boolean;
    watered: LastWatered;
  };
  /** Only what was changed on an Edit page. `photo` counts only when `newPhoto` is set. */
  edit?: { name?: string; schedule?: { own: boolean; days: string }; newPhoto: boolean };
};
export type LastWatered = { answer: string; day: string };

/** Today and Yesterday mean another day after midnight. Keep the date they stood for. */
export function dateAnswer({ answer, day }: LastWatered, now = new Date()): LastWatered {
  if (answer === 'today') return { answer, day: localDay(now) };
  if (answer === 'yesterday') return { answer, day: yesterday(now) };
  return { answer, day };
}
export function readAnswer({ answer, day }: LastWatered, now = new Date()): LastWatered {
  if (answer !== 'today' && answer !== 'yesterday') return { answer, day };
  if (day === localDay(now)) return { answer: 'today', day: '' };
  if (day === yesterday(now)) return { answer: 'yesterday', day: '' };
  return { answer: 'other', day };
}

/** `current` is a page to return to after signing in. `unfinished` waits until Add a plant is opened again. */
export type Slot = 'current' | 'unfinished';
const WAIT_MS = 3000;
/** Gives up after a few seconds, so a stuck database can't hold up the app. Work that gave up never lands later. */
export async function store<T>(
  mode: IDBTransactionMode,
  task: (drafts: IDBObjectStore) => IDBRequest<T>,
  waitMs = WAIT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction | undefined;
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error('Draft storage took too long'));
      try {
        tx?.abort();
      } catch {
        // It had already finished.
      }
    }, waitMs);
    const fail = (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    };
    const open = indexedDB.open('plantcare-draft', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('drafts');
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (late) return db.close();
      tx = db.transaction('drafts', mode);
      const request = task(tx.objectStore('drafts'));
      tx.oncomplete = () => {
        clearTimeout(timer);
        db.close();
        resolve(request.result);
      };
      tx.onabort = () => {
        db.close();
        fail(tx!.error || new Error('Draft not saved'));
      };
    };
  });
}
export const saveDraft = (draft: Draft, slot: Slot = 'current') => store('readwrite', (drafts) => drafts.put(draft, slot));
export const readDraft = (slot: Slot = 'current', waitMs = WAIT_MS) =>
  store<Draft | undefined>('readonly', (drafts) => drafts.get(slot), waitMs);
/** Removes this draft only. Another tab may have kept a newer one. */
export const clearDraft = (id: string, slot: Slot = 'current') =>
  store('readwrite', (drafts) => {
    const request = drafts.get(slot);
    request.onsuccess = () => {
      if (request.result?.id === id) drafts.delete(slot);
    };
    return request;
  });
