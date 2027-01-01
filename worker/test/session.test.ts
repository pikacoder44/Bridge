// The signalling contract, message by message. Mirrors server/tests/signalling.rs.
import { expect, it } from "vitest";
import { LIMITS } from "../src/config";
import {
  create,
  invite,
  join,
  open,
  pair,
  refuses,
  refusesJoin,
  refusesResume,
  resume,
  roomOf,
  sleep,
} from "./helpers";

it("create and join welcome each side", async () => {
  const host = await create();
  expect(host.welcome).toMatchObject({
    peers: [],
    iceServers: [],
    invite: { expiresInSeconds: 600 },
    heartbeatSeconds: 25,
  });
  expect(host.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
  expect(host.token).toMatch(/^[0-9A-HJKMNP-TV-Z]{3}\.[0-9a-f]{32}$/);
  expect(roomOf(host.token)).toBe(roomOf(host.code));

  const guest = await join(host.code, "  Phone  ");
  expect(guest.welcome.invite).toBeNull();
  expect(guest.welcome.peers).toEqual([{ id: host.id, name: "Host", online: true }]);
  expect(guest.id).not.toBe(host.id);
  expect(guest.token).not.toBe(host.token);
  expect((await host.socket.expect("peer-joined")).peer).toEqual({
    id: guest.id,
    name: "Phone",
    online: true,
  });
  expect((await host.socket.expect("invite")).invite).toBeNull();
});

it("codes work once and invite replaces them", async () => {
  const [host, guest] = await pair();
  await refusesJoin(host.code);
  const first = await invite(host);
  expect((await guest.socket.expect("invite")).invite.code).toBe(first);
  const second = await invite(guest);
  await host.socket.expect("invite");
  expect(second).not.toBe(first);
  await refusesJoin(first);
  const third = await join(second, "Third");
  expect(third.welcome.peers).toHaveLength(2);
});

it("six members at most, and the code survives", async () => {
  const host = await create();
  const others = [];
  let { code } = host;
  for (let i = 0; i < 5; i++) {
    others.push(await join(code));
    await host.socket.expect("peer-joined");
    await host.socket.expect("invite");
    code = await invite(host);
  }
  // The socket stays open and the code still admits a member once there is room.
  const seventh = await refusesJoin(code, "session-full");
  others[0]!.socket.send({ type: "leave" });
  await host.socket.expect("peer-left");
  seventh.send({ type: "join", code, name: "Seventh" });
  await seventh.expect("welcome");
});

it("signals reach only the named member", async () => {
  const [host, guest] = await pair();
  const code = await invite(host);
  await guest.socket.expect("invite");
  const third = await join(code, "Third");
  for (const { socket } of [host, guest]) {
    await socket.expect("peer-joined");
    await socket.expect("invite");
  }
  const data = { conn: "c1", description: { type: "offer", sdp: "v=0" } };
  // A forged "from" is ignored.
  host.socket.send({ type: "signal", to: guest.id, from: third.id, data });
  expect(await guest.socket.expect("signal")).toEqual({ type: "signal", from: host.id, data });
  await third.socket.quiet();
  // Not to yourself, and the socket stays open.
  host.socket.send({ type: "signal", to: host.id, data: 1 });
  await host.socket.error("peer-unavailable");
  await host.socket.quiet();
});

it("relays every kind of signal unread and in order", async () => {
  const [host, guest] = await pair();
  const signals = [
    { conn: "c", description: { type: "offer", sdp: "x".repeat(20_000) } },
    { conn: "c", candidate: { candidate: "a", sdpMid: "0", sdpMLineIndex: 0 } },
    { restart: true, conn: "c" },
    null,
    { "\u2028": "é\u0000", nested: [[{ __proto__x: 1 }]] },
  ];
  for (const data of signals) host.socket.send({ type: "signal", to: guest.id, data });
  for (const data of signals) expect((await guest.socket.expect("signal")).data).toEqual(data);
});

it("sessions are isolated", async () => {
  const [[a, b], [c]] = await Promise.all([pair(), pair()]);
  a.socket.send({ type: "signal", to: c.id, data: 1 });
  await a.socket.error("peer-unavailable");
  await c.socket.quiet();
  a.socket.send({ type: "rename", name: "New" });
  await b.socket.expect("peer-updated");
  await c.socket.quiet();
});

it("many sessions at once keep to themselves", async () => {
  const pairs = await Promise.all(Array.from({ length: 25 }, pair));
  pairs.forEach(([host, guest], i) =>
    host.socket.send({ type: "signal", to: guest.id, data: { i } }),
  );
  await Promise.all(
    pairs.map(async ([host, guest], i) => {
      expect(await guest.socket.expect("signal")).toMatchObject({ from: host.id, data: { i } });
      await guest.socket.quiet();
    }),
  );
});

it("rename is validated and shared", async () => {
  const [host, guest] = await pair();
  guest.socket.send({ type: "rename", name: " Tablet " });
  expect((await host.socket.expect("peer-updated")).peer).toEqual({
    id: guest.id,
    name: "Tablet",
    online: true,
  });
  guest.socket.send({ type: "rename", name: "a\u202eb" });
  await guest.socket.refused("bad-message");
});

it("leaving is final", async () => {
  const [host, guest] = await pair();
  guest.socket.send({ type: "leave" });
  expect(await guest.socket.next()).toBeNull();
  expect((await host.socket.expect("peer-left")).peerId).toBe(guest.id);
  await refusesResume(guest.token);
});

it("a dropped socket can resume with a rotated token", async () => {
  const [host, guest] = await pair();
  guest.socket.close();
  expect((await host.socket.expect("peer-updated")).peer.online).toBe(false);
  host.socket.send({ type: "signal", to: guest.id, data: 1 });
  await host.socket.error("peer-unavailable");

  const back = await resume(guest.token);
  expect(back.id).toBe(guest.id);
  expect(back.token).not.toBe(guest.token);
  expect(back.welcome.peers[0].id).toBe(host.id);
  expect((await host.socket.expect("peer-updated")).peer.online).toBe(true);
  await refusesResume(guest.token);
});

it("resuming replaces an open socket", async () => {
  const [host, guest] = await pair();
  const second = await resume(guest.token);
  expect(await guest.socket.next()).toBeNull();
  expect((await host.socket.expect("peer-updated")).peer.online).toBe(true);
  // The replaced socket closing does not mark the member offline.
  await sleep(50);
  await host.socket.quiet();
  host.socket.send({ type: "signal", to: second.id, data: 1 });
  await second.socket.expect("signal");
});

it("grace runs out", async () => {
  LIMITS.grace = 200;
  const [host, guest] = await pair();
  guest.socket.close();
  await host.socket.expect("peer-updated");
  expect((await host.socket.expect("peer-left")).peerId).toBe(guest.id);
  await refusesResume(guest.token);
});

it("an abandoned session and its code disappear", async () => {
  LIMITS.grace = 100;
  const host = await create();
  host.socket.close();
  await sleep(300);
  await refusesJoin(host.code);
});

it("an unjoined session expires with its code", async () => {
  LIMITS.codeTtl = 200;
  const host = await create();
  await host.socket.refused("expired");
  await refusesJoin(host.code);
  await refusesResume(host.token);
});

it("a joined session outlives an expired code", async () => {
  LIMITS.codeTtl = 500;
  const [host, guest] = await pair();
  const code = await invite(host);
  await guest.socket.expect("invite");
  for (const { socket } of [host, guest]) {
    expect((await socket.expect("invite")).invite).toBeNull();
    await socket.quiet();
  }
  await refusesJoin(code);
});

it("an unjoined session gets only a short grace", async () => {
  LIMITS.unjoinedGrace = 300;
  // A reload resumes in time.
  const first = await create();
  first.socket.close();
  await sleep(50);
  const host = await resume(first.token);
  host.socket.close();
  await sleep(600);
  await refusesJoin(host.code);
  await refusesResume(host.token);
});

it("joining gives an offline first device the full grace", async () => {
  LIMITS.unjoinedGrace = 400;
  const host = await create();
  host.socket.close();
  await sleep(50);
  await join(host.code);
  await sleep(700);
  await resume(host.token);
});

it("renewing codes cannot keep an unjoined session forever", async () => {
  LIMITS.unjoinedLifetime = 800;
  const host = await create();
  for (let i = 0; i < 3; i++) {
    await sleep(100);
    await invite(host);
  }
  await host.socket.refused("expired");
});

it("a joined session has no lifetime", async () => {
  LIMITS.unjoinedLifetime = 300;
  const [host, guest] = await pair();
  await sleep(500);
  const code = await invite(host);
  await guest.socket.expect("invite");
  await join(code, "Third");
});

it("new codes are rate limited", async () => {
  LIMITS.invites = { burst: 1, perSecond: 0 };
  const [host, guest] = await pair();
  const code = await invite(host);
  await guest.socket.expect("invite");
  // The same code comes back, to the one who asked only.
  expect(await invite(guest)).toBe(code);
  await host.socket.quiet();
});

it("bad input closes the socket", async () => {
  const bad = [
    "nonsense",
    '{"type":"signal","to":"a","data":1}',
    '{"type":"invite"}',
    '{"type":"rename","name":"a"}',
    '{"type":"leave"}',
    '{"type":"create"}',
    '{"type":"create","name":"  "}',
    '{"type":"create","name":5}',
    '{"type":"join","code":"00000000","name":""}',
    `{"type":"create","name":"${"x".repeat(41)}"}`,
    "[]",
    "null",
    "",
    "[".repeat(30_000),
  ];
  await Promise.all(
    bad.map(async (text) => {
      const socket = await open();
      socket.ws.send(text);
      await socket.refused("bad-message");
    }),
  );
  const binary = await open();
  binary.ws.send(new Uint8Array(4));
  await binary.refused("bad-message");
  const long = await open();
  long.ws.send("x".repeat(64 * 1024));
  expect(await long.next()).toBeNull();
  expect(long.code).toBe(1009);
  // 32 KiB counts bytes, not characters.
  const wide = await open();
  wide.ws.send(JSON.stringify({ type: "create", name: "x", padding: "é".repeat(17_000) }));
  expect(await wide.next()).toBeNull();
});

it("members are cut off for messages that make no sense", async () => {
  for (const message of [
    { type: "create", name: "Again" },
    { type: "join", code: "00000000", name: "Again" },
    { type: "resume", resumeToken: "0" },
    { type: "announce", name: "A", kind: "phone", visible: true },
    { type: "ring", to: "x", code: "ABCD2345" },
    { type: "signal", to: "x" },
    { type: "nonsense" },
  ]) {
    const host = await create();
    host.socket.send(message);
    await host.socket.refused("bad-message");
  }
});

it("survives a signal nested deeper than any stack", async () => {
  const [host, guest] = await pair();
  const data = "[".repeat(16_000) + "]".repeat(16_000);
  host.socket.ws.send(`{"type":"signal","to":"${guest.id}","data":${data}}`);
  // Delivered or not, nobody else is hurt.
  await sleep(100);
  const back = host.socket.closed ? await resume(host.token) : host;
  back.socket.send({ type: "signal", to: guest.id, data: "after" });
  for (;;) {
    const message = await guest.socket.next();
    if (message?.data === "after") break;
    expect(message).not.toBeNull();
  }
});

it("a room chosen by the visitor cannot be created in", async () => {
  const socket = await refuses("?room=ABC", { type: "create", name: "Host" }, "bad-message");
  expect(await socket.next()).toBeNull();
});

it("sockets that never enter are closed", async () => {
  LIMITS.enterWithin = 200;
  const idle = await open();
  const host = await create();
  expect(await idle.next()).toBeNull();
  await host.socket.quiet();
});

it("messages sent before the welcome wait their turn", async () => {
  const socket = await open();
  socket.send({ type: "create", name: "Host" });
  socket.send({ type: "invite" });
  socket.send({ type: "leave" });
  const welcome = await socket.expect("welcome");
  expect((await socket.expect("invite")).invite.code).not.toBe(welcome.invite.code);
  expect(await socket.next()).toBeNull();
  await refusesResume(welcome.resumeToken);
});

it("a code admits one of many who use it at the same moment", async () => {
  const host = await create();
  const sockets = await Promise.all(
    Array.from({ length: 8 }, () => open(`?room=${roomOf(host.code)}`)),
  );
  for (const socket of sockets) socket.send({ type: "join", code: host.code, name: "Racer" });
  const answers = await Promise.all(sockets.map((socket) => socket.next()));
  expect(answers.filter((m) => m?.type === "welcome")).toHaveLength(1);
  expect(answers.filter((m) => m?.code === "not-found")).toHaveLength(7);
});

it("a token resumes one of many who use it at the same moment", async () => {
  const [, guest] = await pair();
  const sockets = await Promise.all(
    Array.from({ length: 5 }, () => open(`?room=${roomOf(guest.token)}`)),
  );
  for (const socket of sockets) socket.send({ type: "resume", resumeToken: guest.token });
  const answers = await Promise.all(sockets.map((socket) => socket.next()));
  expect(answers.filter((m) => m?.type === "welcome")).toHaveLength(1);
  expect(answers.filter((m) => m?.code === "resume-failed")).toHaveLength(4);
});
