// The session: the signalling socket, one WebRTC connection per other member, and what the UI sees.
import { Peer, safetyCodeFor, selectedPair } from "./peer";
import {
  parse,
  readCode,
  readName,
  serverMessageSchema,
  type ClientMessage,
  type ServerMessage,
  type Signal,
} from "./protocol";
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
import type {
  Bridge,
  Device,
  Diagnostics,
  HistoryEntry,
  LinkState,
  Snapshot,
  TextItem,
  Transfer,
} from "./types";

const TOKEN_KEY = "bridge.resume";
const NAME_KEY = "bridge.name";
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000];
const WELCOME_TIMEOUT_MS = 10_000;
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
};

export const INITIAL: Snapshot = {
  phase: { name: "idle" },
  server: "online",
  self: { name: "" },
  devices: [],
  transfers: [],
  texts: [],
  history: [],
};

interface Member {
  id: string;
  name: string;
  /** Whether the server has a socket for it. */
  online: boolean;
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
  #iceServers: RTCIceServer[] = [];
  #socket?: WebSocket;
  /** True once the current socket has been welcomed. */
  #welcomed = false;
  #token?: string;
  #retry?: ReturnType<typeof setTimeout>;
  #welcomeTimer?: ReturnType<typeof setTimeout>;
  #turnTimer?: ReturnType<typeof setTimeout>;
  #attempts = 0;
  #joining?: string;
  #renamed = false;
  #hiddenAt = 0;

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
    if (!this.#send({ type: "rename", name })) this.#renamed = true;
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

  offer = (peerId: string, files: Iterable<File>) => this.#members.get(peerId)?.engine.offer(files);
  sendText = (peerId: string, body: string) => this.#members.get(peerId)?.engine.sendText(body);
  accept = (id: string) => void this.#engineFor(id)?.accept(id);
  decline = (id: string) => this.#engineFor(id)?.decline(id);
  cancel = (id: string) => this.#engineFor(id)?.cancel(id);
  retry = (id: string) => this.#engineFor(id)?.retry(id);

  dismissNotice = () => this.#set({ notice: undefined });

  clearHistory = () => {
    clearHistory();
    this.#set({ history: [] });
  };

  clearStoredData = async () => {
    await clearStoredData();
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
    this.#set({ self: { name } });
    void (async () => this.#set({ history: await loadHistory() }))();
    void purgeStale();
    window.addEventListener("online", this.#onOnline);
    document.addEventListener("visibilitychange", this.#onVisibility);

    // A reload, or a tab the system threw away: take our place back.
    this.#token = read("sessionStorage", TOKEN_KEY);
    if (this.#token) {
      this.#set({ phase: { name: "joining" } });
      this.#reconnectSocket();
    }
  }

  #onOnline = () => {
    this.#attempts = 0;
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
    const stale = this.#hiddenAt && Date.now() - this.#hiddenAt > STALE_AFTER_MS;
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
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/ws`);
    this.#socket = socket;
    this.#welcomeTimer = setTimeout(() => this.#onSocketLost(), WELCOME_TIMEOUT_MS);
    socket.onopen = () => socket.send(JSON.stringify(first));
    socket.onclose = () => this.#onSocketLost();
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

  #onSocketLost() {
    this.#closeSocket();
    const { phase } = this.#snapshot;
    if (this.#token && (phase.name === "session" || phase.name === "joining")) {
      // After a reload with no server, stop waiting; the token stays for the next try.
      if (phase.name === "joining" && this.#attempts >= 3)
        return this.#set({ phase: { name: "idle", error: UNREACHABLE } });
      const delay = BACKOFF_MS[Math.min(this.#attempts++, BACKOFF_MS.length - 1)];
      this.#retry = setTimeout(() => this.#reconnectSocket(), delay * (0.8 + Math.random() * 0.4));
      if (phase.name === "session") this.#set({ server: "reconnecting" });
    } else if (phase.name === "creating" || phase.name === "joining") {
      this.#fail(UNREACHABLE);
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
        member.queue = member.queue
          .then(() => this.#onSignal(member, message.data))
          // The attempt timer replaces a connection that could not be set up.
          .catch((error) => console.warn("Connection setup failed.", error));
        return;
      }
      case "error":
        return this.#onServerError(message.code);
    }
  }

  #onWelcome(message: Extract<ServerMessage, { type: "welcome" }>) {
    clearTimeout(this.#welcomeTimer);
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
    if (this.#renamed) this.#send({ type: "rename", name: this.#snapshot.self.name });
    this.#renamed = false;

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
      if (member.peer?.healthy) continue;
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
    for (const member of this.#members.values()) {
      if (!member.gone) this.#remove(member, reason);
      if (forget) member.engine.dispose();
    }
    if (!forget) return;
    this.#members.clear();
    const { self, history } = this.#snapshot;
    this.#snapshot = { ...INITIAL, self: { name: self.name }, history };
  }

  // Members and their connections

  #present() {
    return [...this.#members.values()].filter((member) => !member.gone);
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
      engine: new TransferEngine({
        peerId: id,
        onChange: (transfers, texts) => {
          if (this.#members.get(id) !== member) return;
          Object.assign(member, { transfers, texts });
          this.#publish();
        },
        onSettled: (transfer) => void this.#record(member, transfer),
        onReceived: download,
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
    if (member.gone || member.failure || !member.online || member.peer?.healthy) return;
    // Without the server nothing can be exchanged; the next welcome comes back here.
    if (!this.#welcomed) return;
    member.downSince ??= Date.now();
    if (++member.tries > MAX_TRIES) {
      this.#discard(member);
      member.failure =
        "Could not connect. The networks may block it. Try the same Wi-Fi, then reconnect.";
      return this.#publish();
    }
    const { peer } = member;
    if (!this.#offers(member)) {
      this.#signal(member, { restart: true });
    } else if (peer?.opened && !peer.restarted && peer.pc.signalingState === "stable") {
      peer.restarted = true;
      peer.pc.setConfiguration({ iceServers: this.#iceServers });
      peer.offer(true).catch((error) => console.warn("ICE restart failed.", error));
    } else {
      this.#offer(member);
    }
    this.#arm(member, ATTEMPT_MS);
    this.#publish();
  }

  #offer(member: Member) {
    this.#connect(member, newId())
      .offer()
      .catch((error) => console.warn("Connection setup failed.", error));
  }

  #connect(member: Member, conn: string) {
    this.#discard(member);
    member.conn = conn;
    const current = () => member.peer === peer;
    const peer: Peer = new Peer(conn, this.#iceServers, {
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
    });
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
      member.downSince = undefined;
      member.failure = undefined;
      peer.restarted = false;
      void this.#inspect(member, peer);
    } else if (connectionState === "failed" && !this.#token) {
      return this.#onLost(member);
    } else if (connectionState === "disconnected" || connectionState === "failed") {
      if (!member.online) this.#discard(member);
      else if (connectionState === "failed" && this.#offers(member)) {
        this.#publish();
        return this.#check(member);
      }
      // The other side waits longer, to let the offerer's ICE restart work first.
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
      // Already on it: an attempt that just started answers this request.
      if (!this.#offers(member) || (peer && !peer.opened && Date.now() - peer.startedAt < 3000))
        return;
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
      if (member.peer?.conn === conn) await member.peer.describe(description);
      return;
    }
    if (this.#offers(member)) return;
    // An ICE restart of a connection we already threw away cannot work.
    if (!member.peer && member.conn === conn) return this.#signal(member, { restart: true });
    const peer = member.peer?.conn === conn ? member.peer : this.#connect(member, conn);
    // An ICE restart must use the relay credentials of the latest welcome.
    peer.pc.setConfiguration({ iceServers: this.#iceServers });
    member.failure = undefined;
    this.#arm(member, ATTEMPT_MS);
    this.#publish();
    await peer.describe(description);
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
      return {
        id: member.id,
        name: member.name,
        link,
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
