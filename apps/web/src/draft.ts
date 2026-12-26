import { localDay, yesterday } from './garden';

/** What someone was entering when they had to sign in again. Kept apart from the garden and its backups. */
export type Draft = {
  /** The page to return to, such as "/add". */
  page: string;
  photo: ArrayBuffer | null;
  plant?: {
    name: string;
    species: string;
    label: string;
    /** The species came from the photo, so a new photo clears it. */
    fromPhoto: boolean;
    outdoors: boolean;
    watered: LastWatered;
  };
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

const KEY = 'current';
async function store<T>(mode: IDBTransactionMode, task: (drafts: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('plantcare-draft', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('drafts', mode);
      const request = task(tx.objectStore('drafts'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || new Error('Draft not saved'));
    });
  } finally {
    db.close();
  }
}
export const saveDraft = (draft: Draft) => store('readwrite', (drafts) => drafts.put(draft, KEY));
export const readDraft = () => store<Draft | undefined>('readonly', (drafts) => drafts.get(KEY));
export const clearDraft = () => store('readwrite', (drafts) => drafts.delete(KEY));
