// The radar's side of the browser (docs/DISCOVERY_AND_TRUST.md): the presence socket and the one
// invitation each way. Nothing is ever accepted here without a call from the user.
import {
  heartbeat,
  parse,
  presenceMessageSchema,
  readName,
  type PresenceMessage,
  type PresenceRequest,
} from "./protocol";
import { websocketUrl } from "./server-url";
import type { DeviceKind, InvitationState, Radar, RadarDevice, Snapshot } from "./types";

const VISIBLE_KEY = "bridge.discoverable";
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000];
/** After the server says there is no room. */
const CROWDED_MS = 60_000;
const ANSWER_TIMEOUT_MS = 10_000;
/** How long a session, its code and the server's answer may take. */
const SEND_TIMEOUT_MS = 15_000;
const INVITATION_MS = 60_000;
/** A session holds six; five others leave no room to invite. */
const OTHERS_AT_MOST = 5;

/** What the radar needs of the session. */
export interface NearbyHost {
  snapshot(): Snapshot;
  change(radar: Radar): void;
  create(): void;
  /** Asks for a new pairing code. */
  invite(): void;
}

export const OFF: Radar = { visible: false, status: "off", devices: [] };

export class Nearby {
  #radar = OFF;
  #host: NearbyHost;
  #socket?: WebSocket;
  #retry?: ReturnType<typeof setTimeout>;
  #answerTimer?: ReturnType<typeof setTimeout>;
  #sentTimer?: ReturnType<typeof setTimeout>;
  #receivedTimer?: ReturnType<typeof setTimeout>;
  #heartbeat?: ReturnType<typeof setInterval>;
  #attempts = 0;
  /** The announcement the server has from the current socket. */
  #announced?: string;
  /** The code of the invitation that came in. */
  #receivedCode?: string;
  /** The code the outgoing invitation went out with. */
  #sentCode?: string;
  /** A code another device may still hold, and that must not be handed out again. */
  #spent?: string;
  #wasMember = false;
  /** A spent code could not be replaced yet, with the server out of reach. */
  #stale = false;

  constructor(host: NearbyHost) {
    this.#host = host;
  }

  start() {
    let visible = false;
    try {
      visible = localStorage.getItem(VISIBLE_KEY) === "true";
    } catch {
      // Blocked storage: off, the default.
    }
    if (!visible) return;
    this.#set({ visible });
    this.#connect();
  }

  setVisible(on: boolean) {
    try {
      if (on) localStorage.setItem(VISIBLE_KEY, "true");
      else localStorage.removeItem(VISIBLE_KEY);
    } catch {
      // It just does not survive a reload.
    }
    this.#attempts = 0;
    if (on) {
      this.#set({ visible: true });
      // Also a fresh try on a server that offered nothing last time.
      if (!this.#socket) this.#connect();
      return;
    }
    const abandoned = this.#outstanding;
    this.#close();
    this.#forget();
    this.#set({ ...OFF, sent: undefined, received: undefined });
    if (abandoned) this.#rotate();
  }

  /** The page came back, or the network changed. */
  wake(stale: boolean) {
    const { visible, status } = this.#radar;
    if (!visible || status === "unavailable") return;
    this.#attempts = 0;
    if (stale || !this.#socket) {
      this.#lost(0);
    }
  }

  ring(id: string) {
    const { status, devices, sent } = this.#radar;
    const device = devices.find((d) => d.id === id);
    if (status !== "on" || !device) return;
    // One invitation at a time.
    if (sent?.state === "sending" || sent?.state === "pending") return;
    const { phase, devices: members, invite } = this.#host.snapshot();
    if (phase.name === "joining") return;
    this.#clearSent();
    if (members.length >= OTHERS_AT_MOST) {
      const reason = "This session already has six devices. Disconnect one first.";
      return this.#set({ sent: { ...device, state: "failed", reason } });
    }
    this.#sentTimer = setTimeout(
      () => this.#finish("failed", "Could not send the invitation. Try again."),
      SEND_TIMEOUT_MS,
    );
    this.#set({ sent: { ...device, state: "sending" } });
    if (phase.name === "idle" || phase.name === "ended") this.#host.create();
    else if (phase.name === "session" && !this.#usable(invite)) this.#host.invite();
    this.sync();
  }

  /** The code to join with, if the user accepted an invitation that is still there. */
  answer(id: string, accept: boolean): string | undefined {
    if (this.#radar.received?.id !== id) return;
    const code = this.#receivedCode;
    this.#send({ type: "answer-ring", from: id, accept });
    this.#clearReceived();
    return accept ? code : undefined;
  }

  dismiss() {
    const abandoned = this.#outstanding;
    this.#clearSent();
    if (!abandoned) return;
    // Closing the socket is how an invitation is taken back.
    this.#lost(0);
    this.#rotate();
  }

  /** Follows the session: its phase, name and pairing code. */
  sync() {
    this.#announce();
    const { phase, invite } = this.#host.snapshot();
    const member = phase.name === "session" || phase.name === "creating";
    const left = this.#wasMember && !member;
    this.#wasMember = member;
    // A new or ended session has no use for the old code.
    if (phase.name !== "session") this.#stale = false;
    else if (this.#stale && this.#host.snapshot().server === "online") {
      this.#stale = false;
      this.#rotate();
    }
    const { sent, status } = this.#radar;
    if (!sent) return;
    if (sent.state === "sending" && phase.name === "idle" && phase.error)
      return this.#finish("failed", phase.error);
    // The invitation was into the session that is now gone, or being replaced.
    if (left || (sent.state === "pending" && phase.name === "creating")) return this.dismiss();
    if (sent.state !== "sending" || this.#sentCode || status !== "on") return;
    if (phase.name !== "session" || !this.#usable(invite)) return;
    if (this.#send({ type: "ring", to: sent.id, code: invite!.code }))
      this.#sentCode = invite!.code;
  }

  get #outstanding() {
    const state = this.#radar.sent?.state;
    return this.#sentCode !== undefined && (state === "sending" || state === "pending");
  }

  #usable(invite?: { code: string; expiresAt: number }) {
    return !!invite && invite.code !== this.#spent && invite.expiresAt > Date.now() + 5000;
  }

  /** The other device may hold this code: make it useless. */
  #rotate() {
    const { phase, server, invite } = this.#host.snapshot();
    if (phase.name !== "session" || !invite) return;
    if (server === "online") this.#host.invite();
    else this.#stale = true;
  }

  #finish(state: InvitationState, reason?: string) {
    const { sent } = this.#radar;
    if (!sent) return;
    clearTimeout(this.#sentTimer);
    const delivered = this.#sentCode !== undefined;
    if (delivered && state !== "accepted") this.#spent = this.#sentCode;
    this.#sentCode = undefined;
    this.#set({ sent: { ...sent, state, reason } });
    if (delivered && state !== "accepted") this.#rotate();
  }

  #clearSent() {
    clearTimeout(this.#sentTimer);
    if (this.#outstanding) this.#spent = this.#sentCode;
    this.#sentCode = undefined;
    if (this.#radar.sent) this.#set({ sent: undefined });
  }

  #clearReceived() {
    clearTimeout(this.#receivedTimer);
    this.#receivedCode = undefined;
    if (this.#radar.received) this.#set({ received: undefined });
  }

  #forget() {
    this.#clearSent();
    this.#clearReceived();
  }

  #connect() {
    this.#close();
    this.#set({ status: "connecting" });
    const socket = new WebSocket(websocketUrl("/ws", "?radar"));
    this.#socket = socket;
    this.#answerTimer = setTimeout(() => this.#lost(), ANSWER_TIMEOUT_MS);
    socket.onopen = () => this.#announce();
    socket.onclose = () => {
      if (socket === this.#socket) this.#lost();
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.#socket) return;
      const message = parse(presenceMessageSchema, data);
      if (message) this.#onMessage(message);
    };
  }

  #close() {
    clearTimeout(this.#retry);
    clearTimeout(this.#answerTimer);
    clearInterval(this.#heartbeat);
    const socket = this.#socket;
    this.#socket = this.#announced = undefined;
    if (socket) {
      socket.onopen = socket.onclose = socket.onmessage = null;
      socket.close();
    }
  }

  /** Drops the socket and tries again. What depended on it is over. */
  #lost(delay?: number) {
    this.#close();
    this.#clearReceived();
    if (this.#outstanding)
      this.#finish("failed", "Lost the connection to the server. Invite the device again.");
    this.#set({ status: "connecting", devices: [] });
    const backoff = BACKOFF_MS[Math.min(this.#attempts, BACKOFF_MS.length - 1)];
    if (delay === 0) return this.#connect();
    this.#attempts++;
    this.#retry = setTimeout(() => this.#connect(), delay ?? backoff * (0.8 + Math.random() * 0.4));
  }

  /** This server has no discovery: say so, and do not keep asking. */
  #unavailable() {
    this.#close();
    this.#forget();
    this.#set({ status: "unavailable", devices: [] });
  }

  #send(message: PresenceRequest) {
    if (this.#socket?.readyState !== WebSocket.OPEN) return false;
    this.#socket.send(JSON.stringify(message));
    return true;
  }

  #announce() {
    if (!this.#socket) return;
    const { self, phase } = this.#host.snapshot();
    const message: PresenceRequest = {
      type: "announce",
      name: self.name,
      kind: deviceKindOf(navigator.userAgent, navigator.maxTouchPoints),
      // Listed only while free to be invited.
      visible: phase.name === "idle" || phase.name === "ended",
    };
    const text = JSON.stringify(message);
    if (text !== this.#announced && this.#send(message)) this.#announced = text;
  }

  #onMessage(message: PresenceMessage) {
    switch (message.type) {
      case "present": {
        clearTimeout(this.#answerTimer);
        this.#attempts = 0;
        clearInterval(this.#heartbeat);
        this.#heartbeat = heartbeat(this.#socket!, message.heartbeatSeconds);
        const devices = message.devices.flatMap((d) => named(d) ?? []);
        this.#set({ status: "on", devices });
        // An invitation that was waiting for the socket can go now.
        return this.sync();
      }
      case "ringing": {
        const from = named(message.from);
        if (!from) return;
        this.#clearReceived();
        this.#receivedCode = message.code;
        this.#receivedTimer = setTimeout(() => this.#clearReceived(), INVITATION_MS);
        return this.#set({ received: from });
      }
      case "ring-ended":
        if (this.#radar.received?.id === message.from) this.#clearReceived();
        return;
      case "ring-result": {
        const { sent } = this.#radar;
        if (!this.#outstanding || sent!.id !== message.to) return;
        switch (message.result) {
          case "delivered":
            clearTimeout(this.#sentTimer);
            this.#sentTimer = setTimeout(() => this.#finish("expired"), INVITATION_MS);
            return this.#set({ sent: { ...sent!, state: "pending" } });
          case "accepted":
            return this.#finish("accepted");
          case "declined":
            return this.#finish("declined");
          case "busy":
            return this.#finish(
              "failed",
              "That device is answering another invitation. Try again in a minute.",
            );
          case "gone":
            return this.#finish("failed", "That device is no longer on the radar.");
          case "limited":
            return this.#finish("failed", "Too many invitations. Wait a minute, then try again.");
        }
        return;
      }
      case "error":
        if (message.code === "too-many-attempts" || message.code === "overloaded")
          return this.#lost(CROWDED_MS);
        // A server without discovery says so, or does not know the message at all.
        return this.#unavailable();
    }
  }

  #set(change: Partial<Radar>) {
    this.#radar = { ...this.#radar, ...change };
    this.#host.change(this.#radar);
  }
}

/** Names from the server are peer input too. */
function named(device: RadarDevice): RadarDevice | undefined {
  const name = readName(device.name);
  return name ? { id: device.id, name, kind: device.kind } : undefined;
}

export function deviceKindOf(userAgent: string, touchPoints = 0): DeviceKind {
  // An iPad says it is a Mac, but Macs have no touch screen.
  if (/iPad|Tablet/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1))
    return "tablet";
  if (/iPhone|iPod|Mobi/.test(userAgent)) return "phone";
  return /Android/.test(userAgent) ? "tablet" : "computer";
}
