// Where received bytes go. Files are collected in 1 MiB blocks, kept in IndexedDB when it is
// available, and become a download; large ones stream to disk where the browser allows it
// (Chromium on desktop, over HTTPS or localhost).
import { BLOCK_SIZE, type PartialStore } from "./store";

export interface Sink {
  write(chunk: ArrayBuffer): void | Promise<void>;
  /** Finishes the file. Returns a blob URL if the user still has to download it. */
  close(): Promise<string | undefined>;
  /** Discards everything written, including anything stored. */
  abort(): void;
  /** True if stored data may outlive this object, so leaving it alone is enough to keep it. */
  readonly keeps?: boolean;
}

type SavePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;

const MB = 1024 * 1024;
const PREFER_DISK_ABOVE = 256 * MB;
const MEMORY_LIMIT = 1024 * MB;

const savePicker = () =>
  (globalThis as { showSaveFilePicker?: SavePicker }).showSaveFilePicker?.bind(globalThis);

export const canSaveToDisk = () => !!savePicker();

/** Whether accepting opens a save dialog, which the browser allows once per click. */
export const needsDialog = (size: number) => size > PREFER_DISK_ABOVE && canSaveToDisk();

export const isTooLarge = (size: number) => size > MEMORY_LIMIT && !canSaveToDisk();

/** A file written through a save dialog. Undefined if the user dismissed it. */
export async function openSink(name: string): Promise<Sink | undefined> {
  try {
    const handle = await savePicker()!({ suggestedName: name });
    const file = await handle.createWritable();
    return {
      write: (chunk) => file.write(chunk),
      close: async () => void (await file.close()),
      abort: () => void file.abort().catch(() => {}),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return undefined;
    throw error;
  }
}

/**
 * A file that becomes a download. With a store, full blocks are persisted so a reload can resume;
 * `stored` is the number already there. If storing fails, the rest is held in memory.
 */
export function blockSink(kept?: { store: PartialStore; key: string; stored: number }): Sink {
  let stored = kept?.stored ?? 0;
  let storing = !!kept;
  let memory: Blob[] = [];
  const block = new Uint8Array(BLOCK_SIZE);
  let filled = 0;

  const flush = async () => {
    if (storing) {
      try {
        await kept!.store.writeBlock(kept!.key, stored, block.slice().buffer);
        stored++;
        return;
      } catch {
        storing = false; // Quota, or the data was cleared.
      }
    }
    memory.push(new Blob([block]));
  };
  const remove = () => kept?.store.remove(kept.key).catch(() => {});

  return {
    keeps: true,
    async write(chunk) {
      for (let at = 0; at < chunk.byteLength;) {
        const part = new Uint8Array(
          chunk,
          at,
          Math.min(BLOCK_SIZE - filled, chunk.byteLength - at),
        );
        block.set(part, filled);
        filled += part.length;
        at += part.length;
        if (filled < BLOCK_SIZE) continue;
        await flush();
        filled = 0;
      }
    },
    async close() {
      const parts: Blob[] = [];
      for (let index = 0; index < stored; index++) {
        const data = await kept!.store.readBlock(kept!.key, index);
        if (!data) throw new Error("stored data is gone");
        parts.push(new Blob([data]));
      }
      parts.push(...memory, new Blob([block.subarray(0, filled)]));
      // octet-stream: a received HTML file must never open as a page on this origin.
      const url = URL.createObjectURL(new Blob(parts, { type: "application/octet-stream" }));
      await remove();
      return url;
    },
    abort() {
      memory = [];
      void remove();
    },
  };
}
