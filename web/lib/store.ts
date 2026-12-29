// What survives a reload: partly received files (IndexedDB) and the history list (localStorage).
// Either may be missing (Safari private mode, blocked storage, server rendering), so nothing here
// touches a browser global until called.
import type { HistoryEntry } from "./types";
import { z } from "./zod";

export const BLOCK_SIZE = 1024 * 1024;
const STALE_MS = 24 * 60 * 60 * 1000;
const HISTORY_KEY = "bridge.history";
const HISTORY_LIMIT = 100;

/** A file the user accepted and that is not complete yet. */
export interface PartialFile {
  /** Names the blocks. Stays the same when the file is offered again under a new id. */
  key: string;
  /** The latest transfer id and member it was accepted from. */
  id: string;
  peerId: string;
  fingerprint: string;
  name: string;
  size: number;
  at: number;
  /** Set when it was accepted without a click: only this identity may continue it unasked. */
  trustedAs?: string;
}

export interface PartialStore {
  list(): Promise<PartialFile[]>;
  put(partial: PartialFile): Promise<void>;
  /** Rejects if the partial has been removed. */
  writeBlock(key: string, index: number, data: ArrayBuffer): Promise<void>;
  readBlock(key: string, index: number): Promise<ArrayBuffer | undefined>;
  /** Number of blocks stored without a gap from the start. */
  blocks(key: string): Promise<number>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
}

/** Partials a transfer on this page is using; the purge leaves them alone. */
export const claimed = new Set<string>();

let opening: Promise<IDBDatabase> | undefined;

function database() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("bridge", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("partials", { keyPath: "key" });
      request.result.createObjectStore("blocks");
    };
    request.onsuccess = () => {
      const db = request.result;
      // The browser may close it (iOS does under pressure); the next call then reopens.
      db.onclose = db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      resolve(db);
    };
    request.onerror = request.onblocked = () => reject(request.error);
  }).catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

/** Runs `work` in one transaction and resolves with its request's result once committed. */
async function run<T>(
  mode: IDBTransactionMode,
  work: (partials: IDBObjectStore, blocks: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T> {
  const transaction = (await database()).transaction(["partials", "blocks"], mode);
  return new Promise<T>((resolve, reject) => {
    const request = work(transaction.objectStore("partials"), transaction.objectStore("blocks")) as
      IDBRequest<T> | undefined;
    transaction.oncomplete = () => resolve(request?.result as T);
    transaction.onabort = transaction.onerror = () => reject(transaction.error);
  });
}

const blocksOf = (key: string) => IDBKeyRange.bound([key, 0], [key, Infinity]);

export const idbStore: PartialStore = {
  list: () => run("readonly", (partials) => partials.getAll()),
  put: async (partial) => void (await run("readwrite", (partials) => partials.put(partial))),
  writeBlock: (key, index, data) =>
    run("readwrite", (partials, blocks) => {
      const owner = partials.getKey(key);
      owner.onsuccess = () => {
        if (owner.result === undefined) owner.transaction!.abort();
        else blocks.put(data, [key, index]);
      };
    }),
  readBlock: (key, index) => run("readonly", (_, blocks) => blocks.get([key, index])),
  blocks: async (key) => {
    const keys = await run("readonly", (_, blocks) => blocks.getAllKeys(blocksOf(key)));
    let count = 0;
    while (count < keys.length && (keys[count] as [string, number])[1] === count) count++;
    return count;
  },
  remove: (key) =>
    run("readwrite", (partials, blocks) => {
      partials.delete(key);
      blocks.delete(blocksOf(key));
    }),
  clear: () =>
    run("readwrite", (partials, blocks) => {
      partials.clear();
      blocks.clear();
    }),
};

export async function storageAvailable(): Promise<boolean> {
  try {
    await database();
    return true;
  } catch {
    return false;
  }
}

/** Deletes partial files older than 24 hours. Call on start. */
export async function purgeStale(): Promise<void> {
  try {
    for (const { key, at } of await idbStore.list())
      if (Date.now() - at > STALE_MS && !claimed.has(key)) await idbStore.remove(key);
  } catch {
    // No storage, so nothing is kept.
  }
}

export async function clearStoredData(): Promise<void> {
  // Without storage there is nothing to delete; a real failure to delete must be reported.
  if (await storageAvailable()) await idbStore.clear();
}

const historySchema = z.array(
  z.object({
    id: z.string(),
    direction: z.enum(["send", "receive"]),
    name: z.string(),
    size: z.number(),
    device: z.string(),
    outcome: z.enum(["done", "declined", "cancelled", "failed"]),
    at: z.number(),
  }),
);

export function loadHistory(): HistoryEntry[] {
  try {
    return historySchema.parse(JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

/** Newest first. Returns the new list even when it could not be saved. */
export function addHistory(entry: HistoryEntry): HistoryEntry[] {
  // Picks the fields, so nothing else a caller's object carries is ever written.
  const { id, direction, name, size, device, outcome, at } = entry;
  const history = [{ id, direction, name, size, device, outcome, at }, ...loadHistory()].slice(
    0,
    HISTORY_LIMIT,
  );
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    // Private mode or full: history lasts as long as the caller keeps it.
  }
  return history;
}

export function clearHistory(): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Nothing could have been saved either.
  }
}
