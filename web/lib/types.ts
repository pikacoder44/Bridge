// The public interface of web/lib, which the UI renders. Owned by the lead.

export type Phase =
  | { name: "idle"; error?: string }
  | { name: "creating"; slow?: boolean }
  | { name: "joining"; slow?: boolean }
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

export type DeviceKind = "phone" | "tablet" | "computer";

/** Whether files from a device are accepted without asking. */
export type TrustState =
  | "trusted"
  | "untrusted"
  /** Its identity cannot be verified on this connection, so it cannot be trusted. */
  | "unavailable";

export interface TrustedDevice {
  /** The certificate fingerprint. Not the device id of a session, which changes. */
  id: string;
  name: string;
  kind?: DeviceKind;
  trustedAt: number;
}

export interface RadarDevice {
  /** Lasts as long as that device stays on the radar. */
  id: string;
  name: string;
  kind: DeviceKind;
}

export type InvitationState =
  "sending" | "pending" | "accepted" | "declined" | "expired" | "failed";

export interface Invitation extends RadarDevice {
  state: InvitationState;
  /** Why it failed, in plain words. */
  reason?: string;
}

export interface Radar {
  /** The user's choice to appear on other radars. Off by default, remembered. */
  visible: boolean;
  /** `unavailable`: this server does not offer discovery. */
  status: "off" | "connecting" | "on" | "unavailable";
  devices: RadarDevice[];
  /** The latest invitation sent from here, if any. */
  sent?: Invitation;
  /** An invitation waiting for an answer here. */
  received?: RadarDevice;
}

export interface Device {
  kind?: DeviceKind;
  trust: TrustState;
  /** The `TrustedDevice.id` of this member; set exactly when `trust` is "trusted". */
  trustedId?: string;
  id: string;
  name: string;
  link: LinkState;
  /** When it first connected in this session, in epoch milliseconds. Survives a reload. */
  connectedAt?: number;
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
  /** Accepted without a click, because the sender is trusted. Never show these as a request. */
  readonly auto?: boolean;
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
  radar: Radar;
  /** Devices whose files are accepted without asking. Kept in this browser only. */
  trusted: TrustedDevice[];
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
  /** Takes a device that is offline or could not be reached off this list, until it returns. */
  removeDevice(peerId: string): void;
  offer(peerId: string, files: Iterable<File>): void;
  sendText(peerId: string, body: string): void;
  accept(transferId: string): void;
  decline(transferId: string): void;
  cancel(transferId: string): void;
  retry(transferId: string): void;
  /** Turns "Visible on radar" on or off. */
  setDiscoverable(on: boolean): void;
  /** Invites a radar device into this session, creating one if there is none. */
  ring(radarId: string): void;
  answerRing(radarId: string, accept: boolean): void;
  dismissInvitation(): void;
  /** Accept this member's files without asking, from now on. No effect if `unavailable`. */
  trust(peerId: string): void;
  revokeTrust(trustedId: string): void;
  dismissNotice(): void;
  diagnostics(): Promise<Diagnostics>;
  clearHistory(): void;
  /** Deletes partial and received file data kept by the browser. */
  clearStoredData(): Promise<void>;
  /** True while leaving would interrupt a transfer. */
  readonly busy: boolean;
}
