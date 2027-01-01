import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceKindOf } from "./nearby";
import { BridgeSession } from "./session";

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

function storage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

let session: BridgeSession;
const socket = () => FakeSocket.all.at(-1)!;
const radar = () => session.getSnapshot().radar;
const phone = { id: "p", name: "Phone", kind: "phone" };
const welcome = (code: string) => ({
  type: "welcome",
  peerId: "b",
  resumeToken: "t",
  peers: [],
  iceServers: [],
  invite: { code, expiresInSeconds: 600 },
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  const local = storage();
  const target = { addEventListener() {} };
  vi.stubGlobal("window", { ...target, localStorage: local, sessionStorage: storage() });
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("document", { ...target, visibilityState: "visible" });
  vi.stubGlobal("location", { protocol: "http:", host: "bridge.test" });
  vi.stubGlobal("WebSocket", FakeSocket);
  session = new BridgeSession();
  session.subscribe(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Turns visibility on and puts the phone on the radar. */
function appear() {
  session.setDiscoverable(true);
  const presence = socket();
  presence.onopen!();
  presence.receive({ type: "present", devices: [phone] });
  return presence;
}

const announced = (from: FakeSocket) =>
  from.sent.filter((m) => m.type === "announce").map((m) => m.visible);
const rings = (from: FakeSocket) => from.sent.filter((m) => m.type === "ring");

/** Rings from idle, up to the server's "delivered". */
function invite(code = "AAAAAAAA") {
  const presence = appear();
  session.ring("p");
  const own = socket();
  own.onopen!();
  own.receive(welcome(code));
  presence.receive({ type: "ring-result", to: "p", result: "delivered" });
  return { presence, own };
}

describe("radar", () => {
  it("opens no socket until the user turns it on, and remembers the choice", () => {
    expect(FakeSocket.all).toHaveLength(0);
    const presence = appear();
    expect(presence.sent[0]).toMatchObject({ type: "announce", visible: true, kind: "computer" });
    expect(radar()).toMatchObject({ visible: true, status: "on", devices: [phone] });
    session = new BridgeSession();
    session.subscribe(() => {});
    expect(radar().visible).toBe(true);
    session.setDiscoverable(false);
    expect(socket().readyState).toBe(3);
    expect(radar()).toEqual({ visible: false, status: "off", devices: [] });
  });

  it("connects to the configured signalling server", () => {
    vi.stubEnv("NEXT_PUBLIC_BRIDGE_SERVER_URL", "https://signal.example");
    session.setDiscoverable(true);
    expect(socket().url).toBe("wss://signal.example/ws?radar");
    vi.unstubAllEnvs();
  });

  it("is listed only while idle, and announces a new name", () => {
    const presence = appear();
    session.create();
    expect(announced(presence)).toEqual([true, false]);
    session.rename("Desk");
    expect(presence.sent.at(-1)).toMatchObject({ name: "Desk", visible: false });
    session.leave();
    expect(announced(presence)).toEqual([true, false, false, true]);
    expect(radar().devices).toEqual([phone]);
  });

  it("creates a session, rings once with its code and reports the answer", () => {
    const presence = appear();
    session.ring("p");
    session.ring("p");
    expect(radar().sent).toMatchObject({ id: "p", state: "sending" });
    expect(FakeSocket.all).toHaveLength(2);
    const own = socket();
    own.onopen!();
    own.receive(welcome("AAAAAAAA"));
    expect(rings(presence)).toEqual([{ type: "ring", to: "p", code: "AAAAAAAA" }]);
    presence.receive({ type: "ring-result", to: "p", result: "delivered" });
    expect(radar().sent?.state).toBe("pending");
    session.ring("p");
    expect(rings(presence)).toHaveLength(1);
    presence.receive({ type: "ring-result", to: "p", result: "accepted" });
    expect(radar().sent?.state).toBe("accepted");
    expect(own.sent.filter((m) => m.type === "invite")).toEqual([]);
  });

  it.each([
    ["declined", "declined"],
    ["busy", "failed"],
    ["gone", "failed"],
    ["limited", "failed"],
  ])("replaces the code after %s and rings again only with the new one", (result, state) => {
    const { presence, own } = invite();
    presence.receive({ type: "ring-result", to: "p", result });
    expect(radar().sent?.state).toBe(state);
    expect(own.sent.at(-1)).toEqual({ type: "invite" });
    session.ring("p");
    expect(rings(presence)).toHaveLength(1);
    own.receive({ type: "invite", invite: { code: "BBBBBBBB", expiresInSeconds: 600 } });
    expect(rings(presence).at(-1)).toMatchObject({ code: "BBBBBBBB" });
  });

  it("replaces a spent code once the server is back", () => {
    const { presence, own } = invite();
    own.onclose!(); // The session socket drops; the radar's stays.
    presence.receive({ type: "ring-result", to: "p", result: "declined" });
    vi.advanceTimersByTime(1000);
    const again = socket();
    again.onopen!();
    again.receive(welcome("AAAAAAAA"));
    expect(again.sent.filter((m) => m.type === "invite")).toHaveLength(1);
  });

  it("expires an unanswered invitation", () => {
    const { own } = invite();
    vi.advanceTimersByTime(60_000);
    expect(radar().sent?.state).toBe("expired");
    expect(own.sent.at(-1)).toEqual({ type: "invite" });
    session.dismissInvitation();
    expect(radar().sent).toBeUndefined();
  });

  it("takes an invitation back by dropping the socket", () => {
    const { presence, own } = invite();
    session.dismissInvitation();
    expect(presence.readyState).toBe(3);
    expect(own.sent.at(-1)).toEqual({ type: "invite" });
    expect(radar().sent).toBeUndefined();

    socket().onopen!();
    socket().receive({ type: "present", devices: [phone] });
    session.ring("p");
    own.receive({ type: "invite", invite: { code: "BBBBBBBB", expiresInSeconds: 600 } });
    session.leave();
    expect(radar().sent).toBeUndefined();
  });

  it("says why when no session can be made", () => {
    appear();
    session.ring("p");
    vi.advanceTimersByTime(15_000);
    expect(radar().sent).toMatchObject({ state: "failed", reason: expect.any(String) });
  });

  it("never accepts by itself, and joins only when told to", () => {
    const presence = appear();
    presence.receive({ type: "ringing", from: phone, code: "CCCCCCCC" });
    expect(radar().received).toEqual(phone);
    expect(FakeSocket.all).toHaveLength(1);
    expect(session.getSnapshot().phase.name).toBe("idle");
    session.answerRing("p", true);
    socket().onopen!();
    expect(presence.sent).toContainEqual({ type: "answer-ring", from: "p", accept: true });
    expect(socket().sent[0]).toMatchObject({ type: "join", code: "CCCCCCCC" });
    expect(radar().received).toBeUndefined();
  });

  it("declines, and drops invitations that ended or ran out", () => {
    const presence = appear();
    const ringing = { type: "ringing", from: phone, code: "CCCCCCCC" };
    presence.receive(ringing);
    session.answerRing("p", false);
    expect(presence.sent.at(-1)).toEqual({ type: "answer-ring", from: "p", accept: false });
    presence.receive(ringing);
    presence.receive({ type: "ring-ended", from: "p" });
    expect(radar().received).toBeUndefined();
    presence.receive(ringing);
    vi.advanceTimersByTime(60_000);
    expect(radar().received).toBeUndefined();
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("does not pull the user out of a session with other devices", () => {
    const presence = appear();
    session.create();
    const own = socket();
    own.onopen!();
    own.receive({ ...welcome("AAAAAAAA"), peers: [{ id: "c", name: "c", online: false }] });
    presence.receive({ type: "ringing", from: phone, code: "CCCCCCCC" });
    session.answerRing("p", true);
    expect(session.getSnapshot().notice).toContain("Leave the session first");
    expect(radar().received).toEqual(phone);
    expect(presence.sent.filter((m) => m.type === "answer-ring")).toEqual([]);
    expect(session.getSnapshot().phase.name).toBe("session");
  });

  it.each(["discovery-off", "bad-message"])("gives up on a server that says %s", (code) => {
    session.setDiscoverable(true);
    socket().onopen!();
    socket().receive({ type: "error", code });
    expect(radar()).toMatchObject({ visible: true, status: "unavailable" });
    vi.advanceTimersByTime(120_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("reconnects with backoff and ignores the old socket", () => {
    const first = appear();
    const late = first.onmessage!;
    first.onclose!();
    expect(radar()).toMatchObject({ status: "connecting", devices: [] });
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(2);
    late({ data: JSON.stringify({ type: "present", devices: [phone] }) });
    expect(radar().devices).toEqual([]);
    socket().onopen!();
    expect(announced(socket())).toEqual([true]);
  });

  it("tells a phone, a tablet and a computer apart", () => {
    expect(deviceKindOf("(iPhone) Mobile")).toBe("phone");
    expect(deviceKindOf("(Linux; Android 14) Safari")).toBe("tablet");
    expect(deviceKindOf("(Macintosh)", 5)).toBe("tablet");
    expect(deviceKindOf("(Macintosh)")).toBe("computer");
  });
});
