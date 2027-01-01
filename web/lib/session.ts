// The session: the signalling socket, one WebRTC connection per other member, and what the UI sees.
import { currentCertificate, forgetIdentity, prepareCertificate } from "./identity";
import { deviceKindOf, Nearby, OFF } from "./nearby";
import { Peer, safetyCodeFor, selectedPair, type PeerEvents } from "./peer";
import {
  heartbeat,
  parse,
  readCode,
  readName,
  serverMessageSchema,
  type ClientMessage,
  type ServerMessage,
  type Signal,
} from "./protocol";
import { roomQuery, websocketUrl } from "./server-url";
import { canSaveToDisk } from "./sink";
import {
  addHistory,
  clearHistory,
  clearStoredData,
  loadHistory,
  purgeStale,
  storageAvailable,
} from "./store";
import { isOpen, TransferEngine } from "./transfer";
import { clearTrusted, loadTrusted, saveTrusted, TRUSTED_KEY } from "./trust";
import type {
  Bridge,
  Device,
  DeviceKind,
  Diagnostics,
  HistoryEntry,
  LinkState,
  Snapshot,
  TextItem,
  Transfer,
} from "./types";
import { z } from "./zod";

const TOKEN_KEY = "bridge.resume";
/** Per member of this tab's session: when it connected, and whether the user removed it. */
const MEMBERS_KEY = "bridge.members";
const savedSchema = z.record(
  z.string(),
  z.object({ at: z.number().optional(), removed: z.boolean().optional() }),
);
const NAME_KEY = "bridge.name";
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000];
const WELCOME_TIMEOUT_MS = 10_000;
/** How long to keep trying for a first answer. A sleeping free host takes about a minute to start. */
const WAKE_MS = 90_000;
/** How long one connection attempt may take before the next one. */
const ATTEMPT_MS = 15_000;
/** "disconnected" often heals by itself within this. */
const DISCONNECT_GRACE_MS = 5_000;
const MAX_TRIES = 4;
/** Say that something is wrong once a whole attempt has passed, while still trying. */
const HINT_AFTER_MS = ATTEMPT_MS - 1000;
const HINT =
  "Still trying to connect. Check that both devices are on the same Wi-Fi, not a guest network or VPN.";
/** A socket that was in the background this long may be dead without knowing it. */
const STALE_AFTER_MS = 30_000;
/** A route the browser cannot name yet is read again after these pauses. */
const ROUTE_RETRY_MS = [500, 1000, 2000, 4000, 8000];
/** Relay credentials last six hours; resuming before then fetches new ones. */
const TURN_REFRESH_MS = 5 * 60 * 60 * 1000;

const UNREACHABLE = "Could not reach the Bridge server. Check your connection and try again.";
const ENDED = "Your session has ended. Pair the devices again.";
const ERRORS = {
  "bad-message": "Something went wrong while pairing. Reload the page and try again.",
  "not-found": "That code does not match a waiting device. Check it, or ask for a new one.",
  "session-full": "That session already has six devices. Disconnect one and try again.",
  "resume-failed": ENDED,
  expired: "The code expired before anyone used it. Create a new one.",
  "too-many-attempts": "Too many attempts. Wait a minute and try again.",
  overloaded: "Bridge has too many visitors right now. Try again later.",
};

export const INITIAL: Snapshot = {
  phase: { name: "idle" },
  server: "online",
  self: { name: "" },
  devices: [],
  transfers: [],
  texts: [],
  history: [],
  radar: OFF,
  trusted: [],
};

interface Member {
  id: string;
  name: string;
  /** Whether the server has a socket for it. */
  online: boolean;
  kind?: DeviceKind;
  /** No longer in the session. Kept so that its transfers stay listed. */
  gone: boolean;
  engine: TransferEngine;
  transfers: Transfer[];
  texts: TextItem[];
  peer?: Peer;
  /** The latest connection attempt, kept after `peer` is discarded. */
  conn?: string;
  /** Keeps this member's signals in order. */
  queue: Promise<unknown>;
  timer?: ReturnType<typeof setTimeout>;
  tries: number;
  wasConnected: boolean;
  connectedAt?: number;
  /** Removed from the list by the user. Still in the session, so it returns if it makes contact. */
  hidden?: boolean;
  /** When the first attempt of the current trouble began. */
  downSince?: number;
  route?: "direct" | "relay";
  routeTimer?: ReturnType<typeof setTimeout>;
  safetyCode?: string;
  /** Set when no further attempts are made without the user. */
  failure?: string;
  incompatible?: boolean;
}

export class BridgeSession implements Bridge {
  #snapshot = INITIAL;
  #listeners = new Set<() => void>();
  #started = false;
  #members = new Map<string, Member>();
  #saved: z.infer<typeof savedSchema> = {};
  #iceServers: RTCIceServer[] = [];
  #socket?: WebSocket;
  /** True once the current socket has been welcomed. */
  #welcomed = false;
  #token?: string;
  #retry?: ReturnType<typeof setTimeout>;
  #welcomeTimer?: ReturnType<typeof setTimeout>;
  #turnTimer?: ReturnType<typeof setTimeout>;
  #heartbeat?: ReturnType<typeof setInterval>;
  #attempts = 0;
  /** When to stop waiting for the server's first answer. */
  #giveUpAt = 0;
  #joining?: string;
  #renamed = false;
  #hiddenAt = 0;
  #nearby = new Nearby({
    snapshot: () => this.#snapshot,
    change: (radar) => this.#set({ radar }),
    create: () => this.create(),
    invite: () => this.invite(),
  });

  // Nothing here may touch a browser global: this also runs during server rendering.

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    this.#start();
    return () => void this.#listeners.delete(listener);
  };

  getSnapshot = () => this.#snapshot;

  create = () => {
    this.#start();
    this.#teardown("You disconnected.", true);
    this.#set({ phase: { name: "creating" } });
    this.#giveUpAt = Date.now() + WAKE_MS;
    this.#open({ type: "create", name: this.#snapshot.self.name });
  };

  join = (input: string) => {
    this.#start();
    const code = readCode(input);
    const { phase } = this.#snapshot;
    if (phase.name === "session" && this.#present().length)
      return this.#set({
        notice: code
          ? "Leave the session first, then join with the new code."
          : "That is not a pairing code. Check the eight characters.",
      });
    if (!code) {
      const error = "That is not a pairing code. Check the eight characters.";
      return phase.name === "session"
        ? this.#set({ notice: error })
        : this.#set({ phase: { name: "idle", error } });
    }
    if (phase.name === "joining" && this.#joining === code) return;
    this.#teardown("You disconnected.", true);
    this.#joining = code;
    this.#set({ phase: { name: "joining" } });
    this.#giveUpAt = Date.now() + WAKE_MS;
    this.#open({ type: "join", code, name: this.#snapshot.self.name });
  };

  leave = () => {
    this.#teardown("You disconnected.", true);
    this.#set({ phase: { name: "idle" }, server: "online", notice: undefined });
  };

  invite = () => {
    if (!this.#send({ type: "invite" }))
      this.#set({ notice: "Cannot reach the Bridge server. Try again in a moment." });
  };

  rename = (input: string) => {
    this.#start();
    const name = readName(input);
    if (!name) return;
    write("localStorage", NAME_KEY, name);
    this.#send({ type: "rename", name });
    this.#renamed = true;
    this.#set({ self: { ...this.#snapshot.self, name } });
  };

  reconnect = (peerId: string) => {
    const member = this.#members.get(peerId);
    // Without a token the server has forgotten us, and nothing could replace the connection.
    if (!member || member.gone || member.incompatible || !this.#token) return;
    member.tries = 0;
    member.failure = member.downSince = undefined;
    this.#discard(member);
    if (this.#welcomed) this.#check(member);
    else this.#reconnectSocket();
    this.#publish();
  };

  removeDevice = (peerId: string) => {
    const member = this.#members.get(peerId);
    if (!member || member.gone || member.hidden) return;
    const link = this.#linkOf(member);
    if (link !== "offline" && link !== "failed") return;
    for (const { id } of member.transfers.filter(isOpen)) member.engine.cancel(id);
    this.#discard(member);
    member.hidden = true;
    this.#remember(member);
    this.#publish();
  };

  offer = (peerId: string, files: Iterable<File>) => this.#members.get(peerId)?.engine.offer(files);
  sendText = (peerId: string, body: string) => this.#members.get(peerId)?.engine.sendText(body);
  accept = (id: string) => void this.#engineFor(id)?.accept(id);
  decline = (id: string) => this.#engineFor(id)?.decline(id);
  cancel = (id: string) => this.#engineFor(id)?.cancel(id);
  retry = (id: string) => this.#engineFor(id)?.retry(id);

  setDiscoverable = (on: boolean) => {
    this.#start();
    this.#nearby.setVisible(on);
  };

  ring = (radarId: string) => this.#nearby.ring(radarId);

  answerRing = (radarId: string, accept: boolean) => {
    // join() would refuse; say so while the invitation is still there to be accepted.
    if (accept && this.#snapshot.phase.name === "session" && this.#present().length)
      return this.#set({ notice: "Leave the session first, then accept the invitation." });
    const code = this.#nearby.answer(radarId, accept);
    if (code) this.join(code);
  };

  dismissInvitation = () => this.#nearby.dismiss();

  trust = (peerId: string) => {
    const member = this.#members.get(peerId);
    const id = member?.peer?.identity;
    if (!member || member.gone || !id) return;
    const { name, kind } = member;
    const others = loadTrusted().filter((device) => device.id !== id);
    this.#set({ trusted: saveTrusted([{ id, name, kind, trustedAt: Date.now() }, ...others]) });
    this.#publish();
  };

  revokeTrust = (trustedId: string) => {
    const others = loadTrusted().filter((device) => device.id !== trustedId);
    this.#set({ trusted: saveTrusted(others) });
    this.#publish();
  };

  dismissNotice = () => this.#set({ notice: undefined });

  clearHistory = () => {
    clearHistory();
    this.#set({ history: [] });
  };

  clearStoredData = async () => {
    // Trust first: it must go even if something else cannot be deleted.
    clearTrusted();
    this.#set({ trusted: [] });
    this.#publish();
    await forgetIdentity();
    await clearStoredData();
    void prepareCertificate();
  };

  get busy() {
    return this.#snapshot.transfers.some(isOpen);
  }

  diagnostics = async (): Promise<Diagnostics> => {
    const urls = this.#iceServers.flatMap((server) => server.urls);
    const devices = this.#present().map(async (member) => {
      const pc = member.peer?.pc;
      const pair = pc && (await selectedPair(pc));
      // Candidate kind and transport only: addresses are nobody's business, even in a bug report.
      const kind = (c?: Record<string, unknown>) =>
        c && [c.candidateType, c.protocol].filter(Boolean).join(" ");
      return {
        name: member.name,
        link: this.#linkOf(member),
        connectionState: pc?.connectionState,
        localCandidate: kind(pair?.local),
        remoteCandidate: kind(pair?.remote),
        roundTripMs:
          pair?.roundTripTime === undefined ? undefined : Math.round(pair.roundTripTime * 1000),
      };
    });
    return {
      secureContext: window.isSecureContext,
      server:
        this.#snapshot.phase.name === "idle" || this.#snapshot.phase.name === "ended"
          ? "idle"
          : this.#welcomed
            ? "online"
            : "reconnecting",
      relayConfigured: urls.some((url) => url.startsWith("turn")),
      stunConfigured: urls.some((url) => url.startsWith("stun")),
      storage: (await storageAvailable()) ? "available" : "unavailable",
      saveToDisk: canSaveToDisk(),
      devices: await Promise.all(devices),
    };
  };

  // Start-up and browser events

  #start() {
    if (this.#started || typeof window === "undefined") return;
    this.#started = true;
    const name = readName(read("localStorage", NAME_KEY) ?? "") ?? deviceName(navigator.userAgent);
    this.#set({ self: { name }, trusted: loadTrusted() });
    void prepareCertificate();
    this.#nearby.start();
    window.addEventListener("storage", this.#onStorage);
    void (async () => this.#set({ history: await loadHistory() }))();
    void purgeStale();
    window.addEventListener("online", this.#onOnline);
    document.addEventListener("visibilitychange", this.#onVisibility);

    // A reload, or a tab the system threw away: take our place back.
    this.#token = read("sessionStorage", TOKEN_KEY);
    if (this.#token) {
      this.#saved = parse(savedSchema, read("sessionStorage", MEMBERS_KEY) ?? "") ?? {};
      this.#set({ phase: { name: "joining" } });
      this.#giveUpAt = Date.now() + WAKE_MS;
      this.#reconnectSocket();
    }
  }

  /** Another tab of this browser changed the list. */
  #onStorage = ({ key }: StorageEvent) => {
    if (key !== TRUSTED_KEY && key !== null) return;
    this.#set({ trusted: loadTrusted() });
    this.#publish();
  };

  #onOnline = () => {
    this.#attempts = 0;
    this.#nearby.wake(true);
    // A different network is a reason to try again what failed on the last one.
    for (const member of this.#present()) {
      if (member.incompatible) continue;
      member.tries = 0;
      member.failure = member.downSince = undefined;
    }
    this.#reconnectSocket();
  };

  #onVisibility = () => {
    if (document.visibilityState !== "visible") {
      this.#hiddenAt = Date.now();
      return;
    }
    this.#attempts = 0;
    void purgeStale();
    const stale = !!this.#hiddenAt && Date.now() - this.#hiddenAt > STALE_AFTER_MS;
    this.#nearby.wake(stale);
    if (!this.#welcomed || stale) this.#reconnectSocket();
    else
      for (const member of this.#present()) {
        const { peer } = member;
        // Switching tabs must not restart an attempt that is still under way.
        if (!peer || peer.opened || Date.now() - peer.startedAt >= ATTEMPT_MS) this.#check(member);
      }
  };

  // Signalling socket

  #open(first: ClientMessage) {
    this.#closeSocket();
    const secret = first.type === "join" || first.type === "resume" ? roomQuery(first) : "";
    const socket = new WebSocket(websocketUrl("/ws", secret));
    this.#socket = socket;
    this.#welcomeTimer = setTimeout(() => this.#onSocketLost(first), WELCOME_TIMEOUT_MS);
    const greet = () => {
      if (socket === this.#socket) socket.send(JSON.stringify(first));
    };
    // The welcome starts connections, which need the certificate, so it is loaded first.
    socket.onopen = () => {
      const preparing = prepareCertificate();
      if (preparing) void preparing.then(greet);
      else greet();
    };
    socket.onclose = () => this.#onSocketLost(first);
    socket.onmessage = ({ data }) => {
      if (socket !== this.#socket) return;
      const message = parse(serverMessageSchema, data);
      if (message) this.#onServerMessage(message);
      else console.warn("Ignored an unreadable message from the server.");
    };
  }

  #closeSocket() {
    clearTimeout(this.#retry);
    clearTimeout(this.#welcomeTimer);
    clearInterval(this.#heartbeat);
    const socket = this.#socket;
    this.#socket = undefined;
    this.#welcomed = false;
    if (socket) {
      socket.onopen = socket.onclose = socket.onmessage = null;
      socket.close();
    }
  }

  #reconnectSocket() {
    // Never a second resume while one is unanswered: the first may already have rotated the token.
    if (this.#socket && !this.#welcomed) return;
    if (this.#token) this.#open({ type: "resume", resumeToken: this.#token });
  }

  #onSocketLost(first: ClientMessage) {
    this.#closeSocket();
    const { phase } = this.#snapshot;
    const late = Date.now() >= this.#giveUpAt;
    const retryIn = (again: () => void) => {
      const delay = BACKOFF_MS[Math.min(this.#attempts++, BACKOFF_MS.length - 1)];
      this.#retry = setTimeout(again, delay * (0.8 + Math.random() * 0.4));
    };
    if (this.#token && (phase.name === "session" || phase.name === "joining")) {
      // After a reload with no server, stop waiting; the token stays for the next try.
      if (phase.name === "joining" && late)
        return this.#set({ phase: { name: "idle", error: UNREACHABLE } });
      retryIn(() => this.#reconnectSocket());
      this.#set(
        phase.name === "session"
          ? { server: "reconnecting" }
          : { phase: { name: "joining", slow: true } },
      );
    } else if (phase.name === "creating" || phase.name === "joining") {
      if (late) return this.#fail(UNREACHABLE);
      // The same request again. If only the answer was lost, the server drops that session itself.
      retryIn(() => this.#open(first));
      this.#set({ phase: { name: phase.name, slow: true } });
    }
  }

  /** False if there is no welcomed socket to send on. */
  #send(message: ClientMessage) {
    if (!this.#welcomed || this.#socket?.readyState !== WebSocket.OPEN) return false;
    this.#socket.send(JSON.stringify(message));
    return true;
  }

  #onServerMessage(message: ServerMessage) {
    switch (message.type) {
      case "welcome":
        return this.#onWelcome(message);
      case "invite":
        return this.#set({ invite: toInvite(message.invite) });
      case "peer-joined": {
        const member = this.#upsert(message.peer);
        // The side that offers starts now; the other waits for the offer.
        if (this.#offers(member)) this.#check(member);
        else this.#arm(member, ATTEMPT_MS);
        return this.#publish();
      }
      case "peer-updated": {
        const known = this.#members.get(message.peer.id);
        const cameBack = message.peer.online && !known?.online;
        const member = this.#upsert(message.peer);
        if (known && cameBack) this.#restore(member);
        if (!member.online) {
          // Gone from the server and not answering: WebRTC would take 30 s to notice.
          if (member.peer && !member.peer.healthy) this.#discard(member);
        } else if (cameBack && !member.peer?.healthy) {
          member.tries = 0;
          member.failure = undefined;
          if (this.#offers(member)) this.#check(member);
          else this.#arm(member, DISCONNECT_GRACE_MS);
        }
        return this.#publish();
      }
      case "peer-left": {
        const member = this.#members.get(message.peerId);
        if (member) this.#remove(member, "The other device left the session.");
        return this.#publish();
      }
      case "signal": {
        const member = this.#members.get(message.from);
        if (!member || member.gone) return;
        this.#restore(member);
        member.queue = member.queue
          .then(() => this.#onSignal(member, message.data))
          // The attempt timer replaces a connection that could not be set up. Only the error's name
          // is logged: a browser may quote the SDP or a candidate address in its message.
          .catch((error) => console.warn("Connection setup failed.", (error as Error)?.name));
        return;
      }
      case "error":
        return this.#onServerError(message.code);
    }
  }

  #onWelcome(message: Extract<ServerMessage, { type: "welcome" }>) {
    clearTimeout(this.#welcomeTimer);
    clearInterval(this.#heartbeat);
    this.#heartbeat = heartbeat(this.#socket!, message.heartbeatSeconds);
    const resumed = this.#token !== undefined;
    this.#welcomed = true;
    this.#attempts = 0;
    this.#joining = undefined;
    this.#token = message.resumeToken;
    this.#iceServers = message.iceServers;
    write("sessionStorage", TOKEN_KEY, message.resumeToken);
    clearTimeout(this.#turnTimer);
    if (message.iceServers.some((server) => server.urls.some((url) => url.startsWith("turn"))))
      this.#turnTimer = setTimeout(() => this.#reconnectSocket(), TURN_REFRESH_MS);
    // Also if it was sent before: a server on Cloudflare forgets a new name when it restarts.
    if (this.#renamed) this.#send({ type: "rename", name: this.#snapshot.self.name });

    // Before the members: who makes the offer depends on our id.
    this.#set({
      phase: { name: "session" },
      server: "online",
      self: { ...this.#snapshot.self, id: message.peerId },
      invite: toInvite(message.invite),
    });

    const present = new Set(message.peers.map((peer) => peer.id));
    for (const member of this.#present())
      if (!present.has(member.id)) this.#remove(member, "The other device left the session.");

    for (const peer of message.peers) {
      const member = this.#upsert(peer);
      if (member.hidden || member.peer?.healthy) continue;
      member.tries = 0;
      // Someone who just joined is told about by the server, so they make the first offer.
      if (this.#offers(member) || resumed) this.#check(member);
      else this.#arm(member, ATTEMPT_MS);
    }
    this.#publish();
  }

  #onServerError(code: Extract<ServerMessage, { type: "error" }>["code"]) {
    // The member went offline under our feet; peer-updated says so.
    if (code === "peer-unavailable") return;
    if (code === "resume-failed") return this.#onForgotten();
    if (code === "expired") return this.#fail(ERRORS.expired);
    // The session may well still be there: keep the token, and keep trying.
    if (code === "overloaded" && this.#token) return;
    const { name } = this.#snapshot.phase;
    if (name === "creating" || name === "joining") return this.#fail(ERRORS[code]);
    // In a session the server closes the socket and we resume.
    console.warn(`Server error: ${code}`);
  }

  /** The server no longer knows us, for example because it restarted. */
  #onForgotten() {
    if (this.#snapshot.phase.name !== "session") return this.#fail(ENDED);
    this.#closeSocket();
    this.#token = undefined;
    write("sessionStorage", TOKEN_KEY);
    // Connections that work carry on without the server.
    // A connection that is only "disconnected" may still heal.
    for (const member of this.#present()) {
      const state = member.peer?.pc.connectionState;
      if (!member.peer?.opened || state === "failed" || state === "closed")
        this.#remove(member, ENDED);
    }
    if (!this.#present().length) return this.#end(ENDED);
    this.#set({
      server: "online",
      invite: undefined,
      notice:
        "The server no longer knows this session. Connected devices still work. To add a device, leave the session and pair again.",
    });
    this.#publish();
  }

  /** Back to the start with an explanation. */
  #fail(error: string) {
    this.#teardown(error, true);
    this.#set({ phase: { name: "idle", error } });
  }

  /** The session is over but its transfers and texts stay readable. */
  #end(message: string) {
    this.#teardown(message, false);
    this.#set({ phase: { name: "ended", message } });
    this.#publish();
  }

  /** Leaves whatever is going on. `forget` also drops transfers, texts and received files. */
  #teardown(reason: string, forget: boolean) {
    this.#send({ type: "leave" });
    this.#closeSocket();
    clearTimeout(this.#turnTimer);
    this.#token = this.#joining = undefined;
    this.#attempts = 0;
    this.#iceServers = [];
    write("sessionStorage", TOKEN_KEY);
    this.#saved = {};
    write("sessionStorage", MEMBERS_KEY);
    for (const member of this.#members.values()) {
      if (!member.gone) this.#remove(member, reason);
      if (forget) member.engine.dispose();
    }
    if (!forget) return;
    this.#members.clear();
    const { self, history, radar, trusted } = this.#snapshot;
    this.#snapshot = { ...INITIAL, self: { name: self.name }, history, radar, trusted };
  }

  // Members and their connections

  #present() {
    return [...this.#members.values()].filter((member) => !member.gone && !member.hidden);
  }

  #remember({ id, connectedAt, hidden }: Member) {
    this.#saved[id] = { at: connectedAt, removed: hidden };
    write("sessionStorage", MEMBERS_KEY, JSON.stringify(this.#saved));
  }

  /** A removed device that makes contact is listed again. */
  #restore(member: Member) {
    if (!member.hidden) return;
    member.hidden = false;
    member.tries = 0;
    member.failure = member.downSince = undefined;
    this.#remember(member);
  }

  /** The member with the smaller id makes the offers. */
  #offers(member: Member) {
    return this.#snapshot.self.id !== undefined && this.#snapshot.self.id < member.id;
  }

  #upsert({ id, name, online }: { id: string; name: string; online: boolean }) {
    const known = this.#members.get(id);
    if (known) return Object.assign(known, { name, online });
    const member: Member = {
      id,
      name,
      online,
      gone: false,
      transfers: [],
      texts: [],
      queue: Promise.resolve(),
      tries: 0,
      wasConnected: false,
      connectedAt: this.#saved[id]?.at,
      hidden: this.#saved[id]?.removed,
      engine: new TransferEngine({
        peerId: id,
        onChange: (transfers, texts) => {
          if (this.#members.get(id) !== member) return;
          Object.assign(member, { transfers, texts });
          this.#publish();
        },
        onSettled: (transfer) => void this.#record(member, transfer),
        onReceived: download,
        sender: () => {
          const identity = member.peer?.identity;
          // Read at the moment of the offer, so that revoking counts at once.
          const trusted = loadTrusted().some((device) => device.id === identity);
          return { identity, trusted };
        },
        kind: deviceKindOf(navigator.userAgent, navigator.maxTouchPoints),
        onKind: (kind) => {
          member.kind = kind;
          this.#publish();
        },
        onIncompatible: () => {
          member.incompatible = true;
          member.failure = "The other device runs a different version of Bridge. Reload both.";
          this.#discard(member);
          this.#publish();
        },
      }),
    };
    this.#members.set(id, member);
    return member;
  }

  #remove(member: Member, reason: string) {
    member.gone = true;
    clearTimeout(member.timer);
    member.engine.close(reason);
    member.peer?.close();
    member.peer = undefined;
  }

  /** Drops the connection but not the member; its transfers pause. */
  #discard(member: Member) {
    clearTimeout(member.timer);
    if (!member.peer) return;
    member.peer.close();
    member.peer = undefined;
    member.route = member.safetyCode = undefined;
    member.engine.detach();
  }

  #arm(member: Member, delay: number) {
    clearTimeout(member.timer);
    member.timer = setTimeout(() => this.#check(member), delay);
  }

  /** Works on a member that is not connected: the offerer connects, the other side asks for it. */
  #check(member: Member) {
    clearTimeout(member.timer);
    if (member.gone || member.hidden || member.failure || !member.online || member.peer?.healthy)
      return;
    // Without the server nothing can be exchanged; the next welcome comes back here.
    if (!this.#welcomed) return;
    member.downSince ??= Date.now();
    if (++member.tries > MAX_TRIES) {
      this.#discard(member);
      member.failure =
        "Could not connect. The networks may block it. Try the same Wi-Fi, then reconnect.";
      return this.#publish();
    }
    // Always a new connection, never an ICE restart: after one, a channel can carry nothing while
    // both ends still report "connected" (seen with Chromium offering to Firefox).
    if (this.#offers(member)) this.#offer(member);
    else this.#askForOffer(member);
    this.#arm(member, ATTEMPT_MS);
    this.#publish();
  }

  /** Drops our end at once, so that nothing more is sent into it, and asks for a new one. */
  #askForOffer(member: Member) {
    if (this.#send({ type: "signal", to: member.id, data: { restart: true, conn: member.conn } }))
      this.#discard(member);
  }

  #offer(member: Member) {
    this.#connect(member, newId())
      .offer()
      .catch((error) => console.warn("Connection setup failed.", (error as Error)?.name));
  }

  #connect(member: Member, conn: string) {
    this.#discard(member);
    member.conn = conn;
    const current = () => member.peer === peer;
    const events: PeerEvents = {
      signal: (data) => {
        if (current()) this.#signal(member, data);
      },
      open: (link) => {
        if (!current()) return;
        member.engine.attach(link);
        this.#onPeerChange(member);
      },
      message: (data) => {
        if (current()) member.engine.receive(data);
      },
      lost: () => {
        if (current()) this.#onLost(member);
      },
      change: () => {
        if (current()) this.#onPeerChange(member);
      },
    };
    const peer: Peer = new Peer(conn, this.#iceServers, events, currentCertificate());
    member.peer = peer;
    return peer;
  }

  #onLost(member: Member) {
    this.#discard(member);
    if (this.#token) {
      // The server's "left" or "offline" may be on its way; ask again only after it.
      this.#arm(member, 1000);
    } else {
      // Nothing can restore a connection once the server has forgotten the session.
      this.#remove(member, ENDED);
      if (!this.#present().length) return this.#end(ENDED);
    }
    this.#publish();
  }

  #onPeerChange(member: Member) {
    const peer = member.peer!;
    const { connectionState } = peer.pc;
    if (peer.healthy) {
      clearTimeout(member.timer);
      member.tries = 0;
      member.wasConnected = true;
      if (member.connectedAt === undefined) {
        member.connectedAt = Date.now();
        this.#remember(member);
      }
      member.downSince = undefined;
      member.failure = undefined;
      void this.#inspect(member, peer);
    } else if (connectionState === "failed" && !this.#token) {
      return this.#onLost(member);
    } else if (connectionState === "disconnected" || connectionState === "failed") {
      if (!member.online) this.#discard(member);
      else if (connectionState === "failed" && this.#offers(member)) {
        this.#publish();
        return this.#check(member);
      }
      // The other side waits longer, so that the offerer's replacement usually arrives first.
      else this.#arm(member, DISCONNECT_GRACE_MS * (this.#offers(member) ? 1 : 2));
    }
    this.#publish();
  }

  /** Finds out what the open connection looks like. */
  async #inspect(member: Member, peer: Peer, retry = 0) {
    if (member.peer !== peer) return; // A retry that outlived its connection.
    clearTimeout(member.routeTimer);
    let pair, safetyCode;
    try {
      [pair, safetyCode] = await Promise.all([selectedPair(peer.pc), safetyCodeFor(peer.pc)]);
    } catch {
      return; // Closed while we were asking.
    }
    if (member.peer !== peer) return;
    member.safetyCode = safetyCode;
    // "prflx" is an address learnt from the connection itself, which may turn out to be a relay.
    // Only say direct when both ends are known not to be one.
    const kinds = [pair?.local?.candidateType, pair?.remote?.candidateType];
    member.route = kinds.includes("relay")
      ? "relay"
      : kinds.every((kind) => kind === "host" || kind === "srflx")
        ? "direct"
        : undefined;
    if (!member.route && retry < ROUTE_RETRY_MS.length)
      member.routeTimer = setTimeout(
        () => void this.#inspect(member, peer, retry + 1),
        ROUTE_RETRY_MS[retry],
      );
    this.#publish();
  }

  #signal(member: Member, data: Signal) {
    this.#send({ type: "signal", to: member.id, data });
  }

  async #onSignal(member: Member, signal: Signal) {
    if (member.gone || member.incompatible) return;
    if ("restart" in signal) {
      const { peer } = member;
      // Already on it: an attempt that just started answers this request, and so does any attempt
      // made since the one the request is about.
      if (!this.#offers(member) || (peer && signal.conn && signal.conn !== peer.conn)) return;
      if (peer && !peer.opened && Date.now() - peer.startedAt < 3000) return;
      member.failure = undefined;
      this.#offer(member);
      this.#arm(member, ATTEMPT_MS);
      return this.#publish();
    }
    if ("candidate" in signal) {
      if (member.peer?.conn === signal.conn) await member.peer.candidate(signal.candidate);
      return;
    }
    const { conn, description } = signal;
    if (description.type === "answer") {
      if (member.peer?.conn === conn) {
        await member.peer.describe(description);
        // A changed fingerprint takes the identity away.
        this.#publish();
      }
      return;
    }
    if (this.#offers(member)) return;
    // A late offer for an attempt that was given up on must not bring it back.
    if (!member.peer && member.conn === conn) return;
    // A repeated description is still applied: a changed fingerprint has to take the identity away.
    const peer = member.peer?.conn === conn ? member.peer : this.#connect(member, conn);
    member.failure = undefined;
    this.#arm(member, ATTEMPT_MS);
    this.#publish();
    await peer.describe(description);
    this.#publish();
  }

  // What the UI sees

  #linkOf(member: Member): LinkState {
    if (member.failure) return "failed";
    if (member.peer?.healthy) return member.route ?? "connected";
    if (!member.online) return "offline";
    return member.wasConnected ? "interrupted" : "connecting";
  }

  #engineFor(transferId: string) {
    for (const member of this.#members.values())
      if (member.transfers.some((t) => t.id === transferId)) return member.engine;
  }

  async #record(member: Member, transfer: Transfer) {
    const entry: HistoryEntry = {
      id: transfer.id,
      direction: transfer.direction,
      name: transfer.name,
      size: transfer.size,
      device: member.name,
      outcome: transfer.status as HistoryEntry["outcome"],
      at: Date.now(),
    };
    this.#set({ history: await addHistory(entry) });
  }

  #publish() {
    const members = [...this.#members.values()];
    const devices = this.#present().map((member): Device => {
      const link = this.#linkOf(member);
      const identity = member.peer?.identity;
      const trustedId = this.#snapshot.trusted.find((device) => device.id === identity)?.id;
      return {
        id: member.id,
        name: member.name,
        kind: member.kind,
        trust: !identity ? "unavailable" : trustedId ? "trusted" : "untrusted",
        ...(trustedId && { trustedId }),
        link,
        connectedAt: member.connectedAt,
        safetyCode: member.safetyCode,
        problem:
          member.failure ??
          (link === "offline"
            ? "Not reachable. Open Bridge on that device."
            : !member.peer?.healthy &&
                Date.now() - (member.downSince ?? Date.now()) >= HINT_AFTER_MS
              ? HINT
              : undefined),
      };
    });
    this.#set({
      devices,
      transfers: members.flatMap((member) => member.transfers),
      texts: members.flatMap((member) => member.texts).sort((a, b) => a.at - b.at),
    });
  }

  #set(change: Partial<Snapshot>) {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) listener();
    // What the radar announces and invites with.
    if ("phase" in change || "self" in change || "invite" in change) this.#nearby.sync();
  }
}

const toInvite = (invite: { code: string; expiresInSeconds: number } | null) =>
  invite
    ? { code: invite.code, expiresAt: Date.now() + invite.expiresInSeconds * 1000 }
    : undefined;

/** crypto.randomUUID is missing on plain-HTTP pages. */
const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

type Area = "localStorage" | "sessionStorage";

// Storage throws in some private modes and when blocked.
function read(area: Area, key: string) {
  try {
    return window[area].getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Removes the key when there is no value. */
function write(area: Area, key: string, value?: string) {
  try {
    if (value === undefined) window[area].removeItem(key);
    else window[area].setItem(key, value);
  } catch {
    // It just does not survive a reload.
  }
}

/** Hands a received file held by the browser to its downloads. */
function download({ url, name }: Transfer) {
  if (!url) return;
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}

export function deviceName(userAgent: string): string {
  const pick = (names: [RegExp, string][]) => names.find(([test]) => test.test(userAgent))?.[1];
  const browser = pick([
    [/Edg/, "Edge"],
    [/OPR/, "Opera"],
    [/Firefox|FxiOS/, "Firefox"],
    [/Chrome|CriOS/, "Chrome"],
    [/Safari/, "Safari"],
  ]);
  const system = pick([
    [/iPhone/, "iPhone"],
    [/iPad/, "iPad"],
    [/Android/, "Android"],
    [/Windows/, "Windows"],
    [/Mac OS/, "Mac"],
    [/CrOS/, "ChromeOS"],
    [/Linux/, "Linux"],
  ]);
  return [browser ?? "Browser", system].filter(Boolean).join(" on ");
}
