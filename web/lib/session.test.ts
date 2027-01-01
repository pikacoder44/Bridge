import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeSession, deviceName, INITIAL } from "./session";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: { type: string; [key: string]: unknown }[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly url = "") {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const socket = () => FakeSocket.all.at(-1)!;
const welcome = (resumeToken: string) => ({
  type: "welcome",
  peerId: "b",
  resumeToken,
  peers: [],
  iceServers: [],
  invite: { code: "ABCDEFGH", expiresInSeconds: 600 },
});

function storage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

class FakeChannel {
  readyState = "connecting";
  binaryType = "";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  sent: { type: string; [key: string]: unknown }[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
}

/** A connection whose progress the test decides. */
class FakePC {
  static all: FakePC[] = [];
  connectionState = "new";
  signalingState = "stable";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  iceTransport: { onselectedcandidatepairchange: (() => void) | null } = {
    onselectedcandidatepairchange: null,
  };
  sctp = { maxMessageSize: 65536, transport: { iceTransport: this.iceTransport } };
  /** The selected pair's candidate types, local then remote. */
  route?: [string, string];
  channel = new FakeChannel();
  restarts = 0;
  /** Set to make setRemoteDescription hang, as it does on a connection closed meanwhile. */
  static hang = false;
  onicecandidate: ((event: object) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  constructor(public configured?: object) {
    FakePC.all.push(this);
  }
  createDataChannel() {
    return this.channel;
  }
  async setLocalDescription() {
    // A browser may report a candidate before the description has been sent.
    this.onicecandidate?.({ candidate: { candidate: "early" } });
    const type = this.signalingState === "have-remote-offer" ? "answer" : "offer";
    this.localDescription = { type, sdp: "v=0" };
    this.signalingState = type === "offer" ? "have-local-offer" : "stable";
  }
  async setRemoteDescription(description: { type: string; sdp: string }) {
    if (FakePC.hang) return new Promise<void>(() => {});
    this.remoteDescription = description;
    this.signalingState = description.type === "offer" ? "have-remote-offer" : "stable";
  }
  async addIceCandidate() {}
  restartIce() {
    this.restarts++;
  }
  async getStats() {
    if (!this.route) return new Map();
    const [local, remote] = this.route;
    return new Map<string, object>([
      [
        "p",
        {
          id: "p",
          type: "candidate-pair",
          nominated: true,
          state: "succeeded",
          localCandidateId: "l",
          remoteCandidateId: "r",
        },
      ],
      ["l", { id: "l", candidateType: local }],
      ["r", { id: "r", candidateType: remote }],
    ]);
  }
  close() {
    this.connectionState = "closed";
  }
  become(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  open() {
    this.signalingState = "stable";
    this.channel.readyState = "open";
    this.become("connected");
    this.channel.onopen?.();
  }
}

let events: Record<string, () => void>;
let page: { visibilityState: string };
let session: BridgeSession;
let tab: ReturnType<typeof storage>;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  tab = storage();
  const target = {
    addEventListener: (type: string, listener: () => void) => void (events[type] = listener),
  };
  events = {};
  FakePC.all = [];
  FakePC.hang = false;
  vi.stubGlobal("window", { ...target, localStorage: storage(), sessionStorage: tab });
  page = { ...target, visibilityState: "visible" };
  vi.stubGlobal("document", page);
  vi.stubGlobal("RTCPeerConnection", FakePC);
  vi.stubGlobal("location", { protocol: "http:", host: "bridge.test" });
  vi.stubGlobal("WebSocket", FakeSocket);
  session = new BridgeSession();
  session.subscribe(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("BridgeSession", () => {
  it("can be built without a browser", () => {
    vi.unstubAllGlobals();
    expect(new BridgeSession().getSnapshot()).toBe(INITIAL);
  });

  it("connects to its own host, or to the configured signalling server", () => {
    session.create();
    expect(socket().url).toBe("ws://bridge.test/ws");
    vi.stubEnv("NEXT_PUBLIC_BRIDGE_SERVER_URL", "https://signal.example");
    session.create();
    expect(socket().url).toBe("wss://signal.example/ws");
    vi.unstubAllEnvs();
  });

  it("tells the server which room a code or token belongs to, and nothing more", () => {
    session.join("ABCD2345");
    expect(socket().url).toBe("ws://bridge.test/ws?room=ABC");
    socket().onopen!();
    socket().receive(welcome("ABC.0123"));
    socket().onclose!();
    vi.advanceTimersByTime(1000);
    expect(socket().url).toBe("ws://bridge.test/ws?room=ABC");
    socket().onopen!();
    // The Rust server's tokens name no room.
    socket().receive(welcome("abc0123"));
    socket().onclose!();
    vi.advanceTimersByTime(1000);
    expect(socket().url).toBe("ws://bridge.test/ws");
  });

  it("pings only a server that asks for it, and stops with the socket", () => {
    const pings = (from: FakeSocket) => from.sent.filter((m) => m.type === "ping").length;
    session.create();
    socket().onopen!();
    socket().receive(welcome("t"));
    vi.advanceTimersByTime(120_000);
    expect(pings(socket())).toBe(0);

    session.create();
    const first = socket();
    first.onopen!();
    first.receive({ ...welcome("t"), heartbeatSeconds: 25 });
    vi.advanceTimersByTime(60_000);
    expect(pings(first)).toBe(2);
    first.receive({ type: "pong" });
    expect(session.getSnapshot()).toMatchObject({ server: "online", phase: { name: "session" } });
    first.onclose!();
    vi.advanceTimersByTime(60_000);
    expect(pings(first)).toBe(2);
  });

  it("explains an overloaded server, but never gives up a session for it", () => {
    session.create();
    socket().onopen!();
    socket().receive({ type: "error", code: "overloaded" });
    expect(session.getSnapshot().phase).toMatchObject({
      name: "idle",
      error: expect.stringContaining("too many visitors"),
    });

    session.create();
    socket().onopen!();
    socket().receive(welcome("t"));
    socket().onclose!();
    vi.advanceTimersByTime(1000);
    socket().onopen!();
    socket().receive({ type: "error", code: "overloaded" });
    socket().onclose!();
    expect(session.getSnapshot()).toMatchObject({
      phase: { name: "session" },
      server: "reconnecting",
    });
    vi.advanceTimersByTime(3000);
    expect(tab.getItem("bridge.resume")).toBe("t");
    socket().onopen!();
    expect(socket().sent[0]).toEqual({ type: "resume", resumeToken: "t" });
  });

  it("repeats a new name whenever it resumes, in case the server lost it", () => {
    const names = () =>
      socket()
        .sent.filter((m) => m.type === "rename")
        .map((m) => m.name);
    const drop = () => {
      socket().onclose!();
      vi.advanceTimersByTime(1000);
      socket().onopen!();
      socket().receive(welcome("t"));
    };
    session.create();
    socket().onopen!();
    socket().receive(welcome("t"));
    drop();
    expect(names()).toEqual([]);
    session.rename("Tablet");
    expect(names()).toEqual(["Tablet"]);
    for (let i = 0; i < 2; i++) {
      drop();
      expect(names()).toEqual(["Tablet"]);
    }
  });

  it("resumes with the latest token after the socket drops, and forgets it on leave", () => {
    session.create();
    socket().onopen!();
    socket().receive(welcome("first"));
    expect(session.getSnapshot().phase.name).toBe("session");

    socket().onclose!();
    expect(session.getSnapshot().server).toBe("reconnecting");
    vi.advanceTimersByTime(1000);
    socket().onopen!();
    expect(socket().sent).toEqual([{ type: "resume", resumeToken: "first" }]);
    socket().receive(welcome("second"));
    expect(session.getSnapshot().server).toBe("online");
    expect(tab.getItem("bridge.resume")).toBe("second");

    session.leave();
    expect(socket().sent.at(-1)).toEqual({ type: "leave" });
    expect(tab.getItem("bridge.resume")).toBeNull();
    expect(session.getSnapshot().phase).toEqual({ name: "idle" });
  });

  it("rejoins from a stored token after a reload", () => {
    tab.setItem("bridge.resume", "kept");
    const reloaded = new BridgeSession();
    reloaded.subscribe(() => {});
    socket().onopen!();
    expect(socket().sent).toEqual([{ type: "resume", resumeToken: "kept" }]);
    socket().receive({ type: "error", code: "resume-failed" });
    expect(reloaded.getSnapshot().phase.name).toBe("idle");
    expect(tab.getItem("bridge.resume")).toBeNull();
  });

  it("explains a wrong code and an unreachable server", () => {
    session.join("nope");
    expect(session.getSnapshot().phase).toMatchObject({ name: "idle", error: expect.any(String) });
    session.join("ABCD-EFGH");
    socket().receive({ type: "error", code: "not-found" });
    expect(session.getSnapshot().phase).toMatchObject({
      error: expect.stringContaining("does not match"),
    });
    session.create();
    vi.advanceTimersByTime(120_000);
    expect(session.getSnapshot().phase).toMatchObject({
      error: expect.stringContaining("Could not reach"),
    });
  });

  it("keeps trying while a sleeping server starts, and says so", () => {
    session.create();
    socket().onclose!();
    expect(session.getSnapshot().phase).toEqual({ name: "creating", slow: true });
    vi.advanceTimersByTime(45_000);
    socket().onopen!();
    expect(socket().sent).toMatchObject([{ type: "create" }]);
    socket().receive(welcome("awake"));
    expect(session.getSnapshot().phase.name).toBe("session");
    const opened = FakeSocket.all.length;
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(opened);
  });

  it("stops trying after a bounded wait, or when cancelled", () => {
    session.join("ABCD-EFGH");
    vi.advanceTimersByTime(120_000);
    expect(session.getSnapshot().phase).toMatchObject({
      name: "idle",
      error: expect.stringContaining("Could not reach"),
    });
    const gaveUp = FakeSocket.all.length;
    vi.advanceTimersByTime(600_000);
    expect(FakeSocket.all).toHaveLength(gaveUp);
    expect(gaveUp).toBeLessThan(15);

    session.create();
    socket().onclose!();
    session.leave();
    const cancelled = FakeSocket.all.length;
    vi.advanceTimersByTime(600_000);
    expect(FakeSocket.all).toHaveLength(cancelled);
    expect(session.getSnapshot().phase).toEqual({ name: "idle" });
  });

  it("names a device from its user agent", () => {
    expect(deviceName("Mozilla/5.0 (iPhone) Version/17 Safari/604.1")).toBe("Safari on iPhone");
  });
});

// Our id is "b": we make the offers to "c" and wait for those of "a".
describe("BridgeSession recovery", () => {
  const settle = () => vi.advanceTimersByTimeAsync(100);
  const member = (id: string, online = true) => ({ id, name: id, online });
  const peers = (...ids: string[]) => ids.map((id) => member(id));
  const signals = () =>
    socket()
      .sent.filter((m) => m.type === "signal")
      .map((m) => m.data as Record<string, unknown>);
  const pc = () => FakePC.all.at(-1)!;
  const link = () => session.getSnapshot().devices.map((d) => d.link);
  const relay = [{ urls: ["turn:relay.test"] }];

  async function enter(id: string, extra: object = {}) {
    session.create();
    socket().onopen!();
    socket().receive({ ...welcome("token"), peers: peers(id), ...extra });
    await settle();
  }
  async function resume(id: string, extra: object = {}) {
    socket().onopen!();
    socket().receive({ ...welcome("next"), peers: peers(id), ...extra });
    await settle();
  }

  it("sends candidates after the description they belong to", async () => {
    await enter("c");
    expect(signals().map((s) => Object.keys(s)[1])).toEqual(["description", "candidate"]);
  });

  const offer = (conn: string) =>
    socket().receive({
      type: "signal",
      from: "a",
      data: { conn, description: { type: "offer", sdp: "v=0" } },
    });
  const ask = (conn?: string) =>
    socket().receive({ type: "signal", from: "c", data: { restart: true, conn } });
  const conns = () => signals().flatMap((s) => (s.description ? [s.conn as string] : []));

  it("replaces a failed connection with a new one, never restarting ICE", async () => {
    await enter("c");
    const first = pc();
    first.open();
    await settle();
    const stale = first.channel.onclose!;
    first.become("failed");
    await settle();
    expect(FakePC.all).toHaveLength(2);
    expect(first.connectionState).toBe("closed");
    expect([first.channel.onopen, first.channel.onmessage, first.onicecandidate]).toEqual([
      null,
      null,
      null,
    ]);
    expect(new Set(conns()).size).toBe(2);
    // Not connected until the new channel is open, and the old one no longer counts.
    expect(link()).toEqual(["interrupted"]);
    stale();
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakePC.all).toHaveLength(2);
    pc().open();
    await settle();
    expect(link()).toEqual(["connected"]);
  });

  it("gives a disconnected link time to heal before replacing it", async () => {
    await enter("c");
    pc().open();
    pc().become("disconnected");
    await vi.advanceTimersByTimeAsync(4000);
    pc().become("connected");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakePC.all).toHaveLength(1);
    pc().become("disconnected");
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakePC.all).toHaveLength(2);
  });

  it("asks for a new connection when the other side makes the offers", async () => {
    await enter("a");
    offer("1");
    await settle();
    const first = pc();
    first.open();
    first.become("failed");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signals().at(-1)).toEqual({ restart: true, conn: "1" });
    // Nothing more goes into the old one.
    expect(first.connectionState).toBe("closed");
    expect(link()).toEqual(["interrupted"]);
    // An offer for the attempt that was given up on changes nothing.
    offer("1");
    await settle();
    expect(FakePC.all).toHaveLength(1);
    offer("2");
    await settle();
    pc().open();
    await settle();
    expect(link()).toEqual(["connected"]);
  });

  it("ignores a request for a new connection that a newer attempt has answered", async () => {
    await enter("c");
    pc().open();
    ask(conns()[0]);
    await settle();
    expect(FakePC.all).toHaveLength(2);
    pc().open();
    // Both sides noticed at once: the other's request arrives after the replacement.
    ask(conns()[0]);
    await settle();
    expect(FakePC.all).toHaveLength(2);
    ask(conns()[1]);
    await settle();
    expect(FakePC.all).toHaveLength(3);
  });

  it("makes the replacement with the latest relay credentials", async () => {
    await enter("c");
    pc().open();
    socket().onclose!();
    await vi.advanceTimersByTimeAsync(1000);
    await resume("c", { iceServers: relay });
    pc().become("failed");
    await settle();
    expect(pc().configured).toEqual({ iceServers: relay });
  });

  const devices = () => session.getSnapshot().devices;
  const update = (online: boolean) =>
    socket().receive({ type: "peer-updated", peer: { id: "c", name: "Cy", online } });
  async function connectThenDrop() {
    await enter("c");
    pc().open();
    await settle();
    pc().connectionState = "disconnected";
    update(false);
  }

  it("keeps the time of the first connection through replacements and a reload", async () => {
    await enter("c");
    expect(devices()[0].connectedAt).toBeUndefined();
    pc().open();
    const at = devices()[0].connectedAt;
    expect(at).toBeDefined();
    await vi.advanceTimersByTimeAsync(5000);
    pc().become("failed");
    await settle();
    pc().open();
    expect(devices()[0].connectedAt).toBe(at);
    session = new BridgeSession();
    session.subscribe(() => {});
    await resume("c");
    expect(devices()[0].connectedAt).toBe(at);
  });

  it("removes only a disconnected device, and does nothing the second time", async () => {
    await enter("c");
    pc().open();
    session.removeDevice("c");
    expect(devices()).toHaveLength(1);
    pc().connectionState = "disconnected";
    update(false);
    session.removeDevice("c");
    expect(devices()).toEqual([]);
    session.removeDevice("c");
    session.removeDevice("nobody");
    expect(devices()).toEqual([]);
  });

  it("keeps a removed device away after a reload, until it comes back", async () => {
    await connectThenDrop();
    session.removeDevice("c");
    session = new BridgeSession();
    session.subscribe(() => {});
    const gone = [{ id: "c", name: "Cy", online: false }];
    await resume("c", { peers: gone });
    expect(devices()).toEqual([]);
    update(true);
    await settle();
    expect(devices().map((d) => d.id)).toEqual(["c"]);
  });

  it("lists a removed device again when it signals", async () => {
    await connectThenDrop();
    session.removeDevice("c");
    socket().receive({ type: "signal", from: "c", data: { restart: true } });
    await settle();
    expect(devices()).toHaveLength(1);
  });

  it("removes a device without touching who is trusted", async () => {
    await connectThenDrop();
    window.localStorage.setItem("bridge.trusted", "[]x");
    session.removeDevice("c");
    expect(window.localStorage.getItem("bridge.trusted")).toBe("[]x");
  });

  it("is not stalled by a connection closed while applying a description", async () => {
    await enter("a");
    FakePC.hang = true;
    offer("1");
    await settle();
    FakePC.hang = false;
    session.reconnect("a");
    offer("2");
    await settle();
    expect(FakePC.all).toHaveLength(2);
    expect(pc().remoteDescription).not.toBeNull();
    expect(signals().at(-2)).toMatchObject({ conn: "2", description: { type: "answer" } });
  });

  it("starts again when the signalling socket drops during negotiation", async () => {
    await enter("c");
    socket().onclose!();
    await vi.advanceTimersByTimeAsync(1000);
    await resume("c");
    expect(FakePC.all).toHaveLength(2);
    expect(signals()[0]).toHaveProperty("description");
  });

  it("keeps working links when the server has forgotten the session", async () => {
    await enter("c");
    pc().open();
    pc().become("disconnected");
    socket().onclose!();
    await vi.advanceTimersByTimeAsync(1000);
    socket().onopen!();
    socket().receive({ type: "error", code: "resume-failed" });
    await settle();
    expect(session.getSnapshot().phase.name).toBe("session");
    pc().become("connected");
    await settle();
    expect(link()).toEqual(["connected"]);
    session.reconnect("c");
    expect(link()).toEqual(["connected"]);
    pc().become("failed");
    await settle();
    expect(session.getSnapshot().phase.name).toBe("ended");
  });

  it("leaves an attempt under way alone when the page becomes visible", async () => {
    await enter("c");
    events.visibilitychange();
    events.visibilitychange();
    await settle();
    expect(FakePC.all).toHaveLength(1);
  });

  it("tries again on a new network after giving up", async () => {
    await enter("c");
    await vi.advanceTimersByTimeAsync(70_000);
    expect(link()).toEqual(["failed"]);
    const made = FakePC.all.length;
    events.online();
    await resume("c");
    expect(FakePC.all.length).toBe(made + 1);
    expect(link()).toEqual(["connecting"]);
  });

  it("resumes before relay credentials expire", async () => {
    await enter("c", { iceServers: relay });
    const first = socket();
    await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000);
    expect(socket()).not.toBe(first);
    socket().onopen!();
    expect(socket().sent).toEqual([{ type: "resume", resumeToken: "token" }]);
  });

  it.each(["c", "a"])(
    "says within 30 s that %s is not connecting, and keeps trying",
    async (id) => {
      await enter(id);
      const problem = () => session.getSnapshot().devices[0].problem;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(problem()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(link()).toEqual(["connecting"]);
      expect(problem()).toContain("Still trying");
      if (id === "a") {
        socket().receive({
          type: "signal",
          from: id,
          data: { conn: "1", description: { type: "offer", sdp: "v=0" } },
        });
        await settle();
      }
      pc().open();
      await settle();
      expect(problem()).toBeUndefined();
    },
  );

  it.each([
    ["host", "prflx"],
    ["prflx", "host"],
  ] as [string, string][])("does not claim direct for %s to %s", async (local, remote) => {
    await enter("c");
    pc().route = [local, remote];
    pc().open();
    await settle();
    expect(link()).toEqual(["connected"]);
    pc().route = ["host", "relay"];
    await vi.advanceTimersByTimeAsync(1000);
    expect(link()).toEqual(["relay"]);
  });

  it("follows a route that changes later", async () => {
    await enter("c");
    pc().route = ["host", "srflx"];
    pc().open();
    await settle();
    expect(link()).toEqual(["direct"]);
    pc().route = ["relay", "host"];
    pc().iceTransport.onselectedcandidatepairchange?.();
    await settle();
    expect(link()).toEqual(["relay"]);
  });
});

describe("BridgeSession trusted devices", () => {
  const print = (byte: string) => Array(32).fill(byte).join(":");
  const sdp = (byte: string) => `v=0\r\na=fingerprint:sha-256 ${print(byte)}\r\n`;
  const settle = () => vi.advanceTimersByTimeAsync(100);
  const channel = () => FakePC.all.at(-1)!.channel;
  const say = (message: object) => channel().onmessage!({ data: JSON.stringify(message) });
  const device = () => session.getSnapshot().devices[0];
  const transfer = (n: number) => session.getSnapshot().transfers[n];
  const accepted = () => channel().sent.filter((m) => m.type === "accept").length;

  beforeEach(() => vi.stubGlobal("localStorage", window.localStorage));

  /** Member "a" offers us a connection with this certificate, under this connection id. */
  async function connect(byte: string, conn = "1") {
    socket().receive({
      type: "signal",
      from: "a",
      data: { conn, description: { type: "offer", sdp: sdp(byte) } },
    });
    await settle();
    FakePC.all.at(-1)!.open();
    say({ type: "hello", version: 2, kind: "phone" });
    await settle();
  }

  async function enter(byte = "AA") {
    session.create();
    socket().onopen!();
    socket().receive({ ...welcome("t"), peers: [{ id: "a", name: "Phone", online: true }] });
    await connect(byte);
  }

  async function offer(n: number, size = 10) {
    const id = String(n).repeat(32);
    say({ type: "offer", id, name: "f.bin", size, fingerprint: "0".repeat(64) });
    await settle();
  }

  it("asks for every file from an untrusted device", async () => {
    await enter();
    expect(device()).toMatchObject({ kind: "phone", trust: "untrusted" });
    expect(device()).not.toHaveProperty("trustedId");
    await offer(1);
    expect(transfer(0)).toMatchObject({ status: "offered" });
    expect(transfer(0).auto).toBeUndefined();
    expect(accepted()).toBe(0);
  });

  it("accepts from a trusted device until revoked", async () => {
    await enter();
    session.trust("a");
    expect(device()).toMatchObject({ trust: "trusted", trustedId: print("aa") });
    expect(session.getSnapshot().trusted).toMatchObject([
      { id: print("aa"), name: "Phone", kind: "phone" },
    ]);
    await offer(1);
    expect(transfer(0).auto).toBe(true);
    expect(accepted()).toBe(1);

    session.revokeTrust(device().trustedId!);
    expect(device().trust).toBe("untrusted");
    expect(device()).not.toHaveProperty("trustedId");
    await offer(2);
    expect(transfer(1).auto).toBeUndefined();
    expect(accepted()).toBe(1);
    // What was already accepted carries on.
    expect(transfer(0).status).not.toBe("offered");
  });

  it("remembers trust across reloads, and not by name", async () => {
    await enter();
    session.trust("a");
    session = new BridgeSession();
    session.subscribe(() => {});
    await enter("AA");
    expect(device().trust).toBe("trusted");
    await offer(1);
    expect(accepted()).toBe(1);

    session = new BridgeSession();
    session.subscribe(() => {});
    await enter("BB"); // Same name, another certificate.
    expect(device().trust).toBe("untrusted");
    await offer(2);
    expect(accepted()).toBe(0);
  });

  it("stops accepting when the identity becomes void", async () => {
    await enter();
    session.trust("a");
    await connect("BB"); // The same connection, described again with another certificate.
    expect(device().trust).toBe("unavailable");
    await offer(1);
    expect(accepted()).toBe(0);
    session.revokeTrust(print("aa"));
    session.trust("a");
    expect(session.getSnapshot().trusted).toEqual([]);
  });

  it("never accepts the same id unasked a second time", async () => {
    await enter();
    session.trust("a");
    await offer(1);
    say({ type: "error", id: "1".repeat(32), reason: "integrity" });
    await offer(1);
    expect(transfer(0)).toMatchObject({ status: "offered", auto: false });
    expect(accepted()).toBe(1);
  });

  it("does not carry an unasked transfer over to another identity", async () => {
    await enter();
    session.trust("a");
    await offer(1);
    await connect("BB", "2");
    await offer(1);
    expect(transfer(0)).toMatchObject({ status: "offered", auto: false });
    expect(accepted()).toBe(0); // On the new channel.
  });

  it("carries an unasked transfer over to the same identity", async () => {
    await enter();
    session.trust("a");
    await offer(1);
    await connect("AA", "2");
    await offer(1);
    expect(transfer(0).auto).toBe(true);
    expect(accepted()).toBe(1);
  });

  it("asks again when trust is revoked before a transfer resumes", async () => {
    await enter();
    session.trust("a");
    await offer(1);
    session.revokeTrust(print("aa"));
    await connect("AA", "2");
    await offer(1);
    expect(transfer(0)).toMatchObject({ status: "offered", auto: false });
    expect(accepted()).toBe(0); // On the new channel.
  });

  it("still asks for a file too large to hold", async () => {
    await enter();
    session.trust("a");
    await offer(1, 2 * 1024 ** 3);
    expect(transfer(0).auto).toBeUndefined();
    expect(accepted()).toBe(0);
  });

  it("forgets trusted devices with the stored data", async () => {
    await enter();
    session.trust("a");
    await session.clearStoredData();
    expect(session.getSnapshot().trusted).toEqual([]);
    expect(device().trust).toBe("untrusted");
    expect(window.localStorage.getItem("bridge.trusted")).toBeNull();
  });
});
