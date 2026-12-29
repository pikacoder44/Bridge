// The public interface of web/lib, which the UI renders. Owned by the lead.

export type Phase =
  | { name: "idle"; error?: string }
  | { name: "creating" }
  | { name: "joining" }
  | { name: "session" }
  | { name: "ended"; message: string };

/** Our connection to the signalling server while in a session. */
export type ServerState = "online" | "reconnecting";

export type LinkState =
  | "connecting"
  | "direct"
  | "relay"
  /** Connected, but the route is not known yet. */
  | "connected"
  /** Lost and being restored. */
  | "interrupted"
  | "offline"
  | "failed";

export interface Device {
  id: string;
  name: string;
  link: LinkState;
  /** Equal on both devices unless something is in between. Missing on plain-HTTP pages. */
  safetyCode?: string;
  /** Why it is not connected and what to do, in plain words. */
  problem?: string;
}

export type TransferStatus =
  | "offered"
  | "queued"
  | "active"
  | "paused"
  | "resuming"
  | "verifying"
  | "done"
  | "declined"
  | "cancelled"
  | "failed";

export interface Transfer {
  readonly id: string;
  readonly peerId: string;
  readonly direction: "send" | "receive";
  readonly name: string;
  readonly size: number;
  readonly status: TransferStatus;
  /** Bytes the receiving side has stored. */
  readonly bytes: number;
  /** Set when this transfer continued from earlier data. */
  readonly resumedFrom?: number;
  readonly error?: string;
  /** True for a failed send that `retry` can start again. */
  readonly canRetry?: boolean;
  /** Blob URL of a received file held by the browser. */
  readonly url?: string;
}

export interface TextItem {
  readonly id: string;
  readonly peerId: string;
  readonly direction: "send" | "receive";
  readonly body: string;
  readonly status: "sending" | "delivered" | "received" | "failed";
  readonly at: number;
}

export interface HistoryEntry {
  id: string;
  direction: "send" | "receive";
  name: string;
  size: number;
  device: string;
  outcome: "done" | "declined" | "cancelled" | "failed";
  at: number;
}

export interface Snapshot {
  phase: Phase;
  server: ServerState;
  self: { id?: string; name: string };
  /** Other members of the session. */
  devices: Device[];
  /** The live pairing code, if any. `expiresAt` is epoch milliseconds. */
  invite?: { code: string; expiresAt: number };
  transfers: Transfer[];
  texts: TextItem[];
  history: HistoryEntry[];
  /** A passing problem to show, such as a wrong code while already in a session. */
  notice?: string;
}

export interface Diagnostics {
  secureContext: boolean;
  server: "online" | "reconnecting" | "idle";
  relayConfigured: boolean;
  stunConfigured: boolean;
  storage: "available" | "unavailable";
  saveToDisk: boolean;
  devices: {
    name: string;
    link: LinkState;
    connectionState?: string;
    localCandidate?: string;
    remoteCandidate?: string;
    roundTripMs?: number;
  }[];
}

export interface Bridge {
  subscribe(listener: () => void): () => void;
  getSnapshot(): Snapshot;
  create(): void;
  join(code: string): void;
  /** Leaves the session for good. */
  leave(): void;
  /** Asks for a new pairing code to add another device. */
  invite(): void;
  rename(name: string): void;
  reconnect(peerId: string): void;
  offer(peerId: string, files: Iterable<File>): void;
  sendText(peerId: string, body: string): void;
  accept(transferId: string): void;
  decline(transferId: string): void;
  cancel(transferId: string): void;
  retry(transferId: string): void;
  dismissNotice(): void;
  diagnostics(): Promise<Diagnostics>;
  clearHistory(): void;
  /** Deletes partial and received file data kept by the browser. */
  clearStoredData(): Promise<void>;
  /** True while leaving would interrupt a transfer. */
  readonly busy: boolean;
}
