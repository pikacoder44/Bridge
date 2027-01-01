// Hibernation, restarts, lost events and what is left behind afterwards.
import {
  abortAllDurableObjects,
  evictAllDurableObjects,
  evictDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { expect, it } from "vitest";
import { LIMITS } from "../src/config";
import {
  create,
  env,
  inside,
  invite,
  join,
  open,
  pair,
  refusesJoin,
  refusesResume,
  resume,
  room,
  sleep,
  visitor,
  visitorOf,
} from "./helpers";

type Any = any;

const stored = (stub: object) =>
  inside(stub, async (_: unknown, { storage }: DurableObjectState) => ({
    data: Object.fromEntries(storage.kv.list()) as Any,
    alarm: await storage.getAlarm(),
  }));
const held = async (ip: string) => {
  const { data } = await stored(visitorOf(ip));
  const { sockets = {}, sessions = {} } = data.state ?? {};
  return [Object.keys(sockets).length, Object.keys(sessions).length];
};

it("a session survives hibernation at every step", async () => {
  const host = await create();
  const sleepNow = () => evictDurableObject(room(host.code));
  await sleepNow();
  const guest = await join(host.code);
  expect(guest.welcome.peers).toEqual([{ id: host.id, name: "Host", online: true }]);
  expect((await host.socket.expect("peer-joined")).peer.id).toBe(guest.id);
  await host.socket.expect("invite");

  await sleepNow();
  host.socket.send({ type: "signal", to: guest.id, data: { n: 1 } });
  expect(await guest.socket.expect("signal")).toMatchObject({ from: host.id, data: { n: 1 } });

  // A new name is not written to storage, and must still be known.
  guest.socket.send({ type: "rename", name: "Tablet" });
  await host.socket.expect("peer-updated");
  await sleepNow();
  const code = await invite(host);
  await guest.socket.expect("invite");
  await sleepNow();
  const third = await join(code, "Third");
  expect(third.welcome.peers.map((p: Any) => p.name)).toEqual(["Host", "Tablet"]);
  await host.socket.expect("peer-joined");
  await host.socket.expect("invite");

  await sleepNow();
  guest.socket.close();
  expect((await host.socket.expect("peer-updated")).peer).toEqual({
    id: guest.id,
    name: "Tablet",
    online: false,
  });
  await sleepNow();
  const back = await resume(guest.token);
  expect(back.id).toBe(guest.id);
  expect((await host.socket.expect("peer-updated")).peer.online).toBe(true);
  await sleepNow();
  back.socket.send({ type: "leave" });
  expect((await host.socket.expect("peer-left")).peerId).toBe(guest.id);
});

it("limits kept with a socket survive hibernation", async () => {
  LIMITS.messages = { burst: 4, perSecond: 0 };
  LIMITS.failedJoins = 3;
  const host = await create();
  for (let i = 0; i < 3; i++) {
    await evictDurableObject(room(host.code));
    await host.socket.quiet();
  }
  await evictDurableObject(room(host.code));
  host.socket.send({ type: "invite" });
  await host.socket.refused("too-many-attempts");

  const other = await create();
  const guesser = await open(`?room=${other.code.slice(0, 3)}`);
  const guess = { type: "resume", resumeToken: "0" };
  for (let i = 0; i < 2; i++) {
    guesser.send(guess);
    await guesser.error("resume-failed");
    await evictDurableObject(room(other.code));
  }
  guesser.send(guess);
  await guesser.refused("too-many-attempts");
});

it("deadlines pass while the object sleeps", async () => {
  LIMITS.codeTtl = 500;
  const host = await create();
  await evictDurableObject(room(host.code));
  // The alarm wakes it.
  await host.socket.refused("expired");
});

it("sessions resume after a restart that cut every socket", async () => {
  const [host, guest] = await pair();
  await evictAllDurableObjects({ webSockets: "close" });
  const back = await resume(host.token);
  expect(back.id).toBe(host.id);
  expect(back.welcome.peers).toEqual([{ id: guest.id, name: "Guest", online: false }]);
  const other = await resume(guest.token);
  expect((await back.socket.expect("peer-updated")).peer).toMatchObject({
    id: guest.id,
    online: true,
  });
  other.socket.send({ type: "signal", to: host.id, data: 1 });
  await back.socket.expect("signal");
});

it("sessions resume after the object crashed", async () => {
  const [host] = await pair();
  await abortAllDurableObjects();
  expect((await resume(host.token)).id).toBe(host.id);
});

it("a restart nobody comes back from is cleaned up by the alarm", async () => {
  LIMITS.grace = 100;
  const ip = visitor();
  const host = await create({ ip });
  const guest = await join(host.code, "Guest", { ip });
  expect(await held(ip)).toEqual([2, 1]);
  await evictDurableObject(room(host.code), { webSockets: "close" });
  await runDurableObjectAlarm(room(host.code));
  await sleep(400);
  await refusesResume(guest.token);
  expect(await held(ip)).toEqual([0, 0]);
});

it("a device that vanished without a word goes offline", async () => {
  LIMITS.silentAfter = 600;
  LIMITS.sweep = 300;
  const [host, guest] = await pair();
  const pings = setInterval(() => host.socket.ws.send('{"type":"ping"}'), 100);
  try {
    for (;;) {
      const message = await host.socket.next();
      if (message?.type === "pong") continue;
      expect(message).toMatchObject({
        type: "peer-updated",
        peer: { id: guest.id, online: false },
      });
      break;
    }
  } finally {
    clearInterval(pings);
  }
});

it("pings are answered without waking the object", async () => {
  const host = await create();
  await evictDurableObject(room(host.code));
  host.socket.ws.send('{"type":"ping"}');
  expect(await host.socket.next()).toEqual({ type: "pong" });
  // Evicting fails for an object that is not running.
  await expect(evictDurableObject(room(host.code))).rejects.toThrow();
});

it("nothing is stored once a session has ended", async () => {
  const [host, guest] = await pair();
  guest.socket.send({ type: "leave" });
  await host.socket.expect("peer-left");
  host.socket.send({ type: "leave" });
  expect(await host.socket.next()).toBeNull();
  await sleep(50);
  expect(await stored(room(host.code))).toEqual({ data: {}, alarm: null });
});

it("nothing is stored for wrong guesses at empty rooms", async () => {
  const socket = await refusesJoin("ZZZ00000");
  socket.close();
  await sleep(50);
  expect(await stored(room("ZZZ"))).toEqual({ data: {}, alarm: null });
});

it("resume tokens are stored as hashes only, and signals not at all", async () => {
  const [host, guest] = await pair();
  host.socket.send({ type: "signal", to: guest.id, data: "the handshake" });
  await guest.socket.expect("signal");
  const text = JSON.stringify(await stored(room(host.code)));
  expect(text).toContain(host.id);
  for (const secret of [host.token, guest.token, host.token.slice(4), "the handshake"])
    expect(text).not.toContain(secret);
});

it("an idle visitor is forgotten", async () => {
  const ip = visitor();
  const host = await create({ ip });
  host.socket.send({ type: "leave" });
  await host.socket.next();
  await sleep(50);
  LIMITS.upgrades.visitor.perSecond = LIMITS.attempts.visitor.perSecond = 1000;
  await runDurableObjectAlarm(visitorOf(ip));
  expect(await stored(visitorOf(ip))).toEqual({ data: {}, alarm: null });
});

it("places whose release was lost are found again", async () => {
  const ip = visitor();
  const host = await create({ ip });
  const stub = visitorOf(ip);
  await inside(stub, (_: Any, { storage }: DurableObjectState) => {
    // As if two sockets and a session had ended without a word, long ago.
    const state: Any = storage.kv.get("state");
    for (const place of Object.values<Any>({ ...state.sockets, ...state.sessions }))
      place.since = 0;
    state.sockets.lost = { at: host.code.slice(0, 3), since: 0 };
    state.sockets.radar = { at: "radar:server", since: 0 };
    state.sessions.lost = { at: "YYY", since: 0 };
    storage.kv.put("state", state);
  });
  await evictDurableObject(stub);
  expect(await held(ip)).toEqual([3, 2]);
  await runDurableObjectAlarm(stub);
  expect(await held(ip)).toEqual([1, 1]);
  await host.socket.quiet();
});

it("a full visitor is checked before it is refused for good", async () => {
  LIMITS.sessionsPerVisitor = 1;
  const ip = visitor();
  const host = await create({ ip });
  await inside(visitorOf(ip), (_: Any, { storage }: DurableObjectState) => {
    const state: Any = storage.kv.get("state");
    state.sessions = { lost: { at: "YYY", since: 0 } };
    storage.kv.put("state", state);
  });
  await evictDurableObject(visitorOf(ip));
  await create({ ip });
  await host.socket.quiet();
});

it("the worker and its objects are backed by SQLite", async () => {
  for (const stub of [env.ROOM, env.VISITOR, env.RADAR].map((n: Any) => n.get(n.idFromName("X"))))
    await inside(stub, (_: unknown, { storage }: DurableObjectState) =>
      expect(storage.sql.exec("SELECT 1 AS one").one()).toEqual({ one: 1 }),
    );
});
