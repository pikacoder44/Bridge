// The radar (docs/DISCOVERY_AND_TRUST.md). Mirrors the radar half of server/tests/signalling.rs.
import { evictDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { LIMITS } from "../src/config";
import { env, open, refuses, sleep, Socket, type Message, type Open } from "./helpers";

const CODE = "ABCD2345";
const SCOPE = () => env.RADAR.get(env.RADAR.idFromName("server"));

// Every test shares the one scope of `server`, so the last one's devices must be gone.
beforeEach(async () => {
  for (const socket of opened.splice(0)) socket.close();
  await sleep(50);
});
const opened: Socket[] = [];

interface Seen {
  socket: Socket;
  devices: Message[];
}

const announcement = (name: string, visible = true) => ({
  type: "announce",
  name,
  kind: "phone",
  visible,
});

async function radar(options?: Open) {
  const socket = await open("?radar", options);
  opened.push(socket);
  return socket;
}

async function appear(name: string, visible = true, options?: Open): Promise<Seen> {
  const socket = await radar(options);
  socket.send(announcement(name, visible));
  return { socket, devices: (await socket.expect("present")).devices };
}

const names = (devices: Message[]) => devices.map((d) => d.name).sort();
const idOf = (devices: Message[], name: string): string => devices.find((d) => d.name === name)!.id;
async function listed(seen: Seen) {
  return (seen.devices = (await seen.socket.expect("present")).devices);
}
async function two(): Promise<[Seen, string, Seen, string]> {
  const a = await appear("A");
  const b = await appear("B");
  return [a, idOf(b.devices, "A"), b, idOf(await listed(a), "B")];
}
const ring = ({ socket }: Seen, to: string) => socket.send({ type: "ring", to, code: CODE });
const answer = ({ socket }: Seen, from: string, accept: boolean) =>
  socket.send({ type: "answer-ring", from, accept });
const result = async ({ socket }: Seen, to: string, outcome: string) =>
  expect(await socket.next()).toEqual({ type: "ring-result", to, result: outcome });
async function quiet(seen: Seen, name: string, visible = true) {
  seen.socket.send(announcement(name, visible));
  await listed(seen);
}

it("visible devices are listed and leave with their socket", async () => {
  const watcher = await appear("Watcher", false);
  const a = await appear("A");
  expect(a.devices).toEqual([]);
  const list = await listed(watcher);
  expect(list).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: "A", kind: "phone" }]);
  const b = await appear("B");
  expect(names(b.devices)).toEqual(["A"]);
  expect(names(await listed(watcher))).toEqual(["A", "B"]);
  expect(names(await listed(a))).toEqual(["B"]);
  b.socket.close();
  expect(names(await listed(watcher))).toEqual(["A"]);
  a.socket.send(announcement("A", false));
  expect(await listed(watcher)).toEqual([]);
});

it("is off unless configured, whatever the browser asks for", async () => {
  for (const BRIDGE_DISCOVERY of ["off", "", undefined]) {
    const socket = await radar({ settings: { BRIDGE_DISCOVERY } });
    await socket.refused("discovery-off");
  }
});

it("is apart from sessions", async () => {
  const a = await appear("A");
  a.socket.send({ type: "create", name: "A" });
  await a.socket.refused("bad-message");
  for (const message of [
    { type: "ring", to: "x", code: CODE },
    { type: "join", code: CODE, name: "A" },
    { ...announcement("A"), kind: "toaster" },
  ])
    await refuses("?radar", message, "bad-message");
  const b = await appear("B");
  b.socket.send({ type: "ring", to: "x", code: "not a code" });
  await b.socket.refused("bad-message");
});

it("a presence socket outlives the entry deadline, a silent one does not", async () => {
  const a = await appear("A");
  LIMITS.enterWithin = 200;
  const idle = await radar();
  expect(await idle.next()).toBeNull();
  await sleep(100);
  await quiet(a, "A");
});

it("networks cannot see or ring each other", async () => {
  const settings = { BRIDGE_DISCOVERY: "network" };
  const from = (ip: string, name: string) => appear(name, true, { ip, settings });
  const home = await from("203.0.113.1", "Home");
  const other = await from("203.0.113.2", "Other");
  expect(other.devices).toEqual([]);
  const near = await from("203.0.113.1", "Near");
  expect(names(near.devices)).toEqual(["Home"]);
  expect(names(await listed(home))).toEqual(["Near"]);
  expect((await from("192.168.1.5", "Lan")).devices).toEqual([]);
  expect(names((await from("10.0.0.9", "Lan2")).devices)).toEqual(["Lan"]);
  // An id from elsewhere is answered exactly as one that does not exist.
  for (const target of [idOf(near.devices, "Home"), "0000"]) {
    ring(other, target);
    await result(other, target, "gone");
  }
  await quiet(home, "Home");
  // No address, no neighbours.
  await (await radar({ ip: null, settings })).refused("discovery-off");
});

it("an invitation is delivered and answered", async () => {
  const [a, aId, b, bId] = await two();
  ring(a, bId);
  await result(a, bId, "delivered");
  expect(await b.socket.next()).toEqual({
    type: "ringing",
    from: { id: aId, name: "A", kind: "phone" },
    code: CODE,
  });
  // A duplicate, someone else, and a second outgoing invitation.
  ring(a, bId);
  await result(a, bId, "busy");
  const c = await appear("C");
  const cId = idOf(await listed(a), "C");
  await listed(b);
  ring(c, bId);
  await result(c, bId, "busy");
  ring(a, cId);
  await result(a, cId, "limited");
  // Only the invited device can answer.
  answer(c, aId, true);
  expect((await c.socket.expect("ring-ended")).from).toBe(aId);
  answer(b, aId, true);
  await result(a, bId, "accepted");
  answer(b, aId, true);
  await b.socket.expect("ring-ended");
});

it("a decline quiets the pair, and only for a while", async () => {
  LIMITS.declineCooldown = 700;
  const [a, aId, b, bId] = await two();
  ring(a, bId);
  await result(a, bId, "delivered");
  await b.socket.expect("ringing");
  answer(b, aId, false);
  await result(a, bId, "declined");
  ring(a, bId);
  await result(a, bId, "limited");
  ring(b, aId);
  await result(b, aId, "limited");
  await sleep(900);
  ring(a, bId);
  await result(a, bId, "delivered");
});

it("reconnecting does not undo a decline", async () => {
  const options = { ip: "2.2.2.2" };
  const b = await appear("B", true, { ip: "1.1.1.1" });
  const a = await appear("A", true, options);
  const [bId, aId] = [idOf(a.devices, "B"), idOf(await listed(b), "A")];
  ring(a, bId);
  await result(a, bId, "delivered");
  await b.socket.expect("ringing");
  answer(b, aId, false);
  await result(a, bId, "declined");
  a.socket.close();
  const again = await appear("A", true, options);
  ring(again, bId);
  await result(again, bId, "limited");
});

it("a socket cannot flood its scope with changes", async () => {
  const a = await appear("A");
  for (let turn = 0; turn < 10; turn++) await quiet(a, `A${turn}`);
  a.socket.send(announcement("A"));
  await a.socket.refused("too-many-attempts");
});

it("invitations end with the inviter, the invited or time", async () => {
  LIMITS.ringTtl = 400;
  const [a, aId, b, bId] = await two();
  ring(a, bId);
  await result(a, bId, "delivered");
  await b.socket.expect("ringing");
  expect((await b.socket.expect("ring-ended")).from).toBe(aId);
  ring(a, bId);
  await result(a, bId, "delivered");
  await b.socket.expect("ringing");
  a.socket.close();
  expect((await b.socket.expect("ring-ended")).from).toBe(aId);
  await listed(b);
  const c = await appear("C", false);
  ring(c, bId);
  await result(c, bId, "delivered");
  b.socket.close();
  await result(c, bId, "gone");
});

it("invitations are rate limited even across reconnects", async () => {
  LIMITS.rings = { burst: 1, perSecond: 0 };
  LIMITS.ringAttempts.visitor = { burst: 2, perSecond: 0 };
  const options = { ip: "3.3.3.3" };
  const a = await appear("A", true, options);
  ring(a, "x");
  await result(a, "x", "gone");
  ring(a, "y");
  await result(a, "y", "limited");
  // The address has used its two; a new socket does not help.
  const again = await appear("A", false, options);
  ring(again, "x");
  await result(again, "x", "limited");
});

it("one scope lists at most fifty", async () => {
  for (let i = 0; i < 50; i++) await appear(`D${i}`);
  const more = await radar();
  more.send(announcement("One more"));
  await more.refused("too-many-attempts");
  const watcher = await appear("Watcher", false);
  expect(watcher.devices).toHaveLength(50);
  watcher.socket.send(announcement("Watcher"));
  await watcher.socket.refused("too-many-attempts");
});

it("devices, invitations and declines survive hibernation", async () => {
  const [a, aId, b, bId] = await two();
  ring(a, bId);
  await result(a, bId, "delivered");
  await b.socket.expect("ringing");
  await evictDurableObject(SCOPE());
  answer(b, aId, false);
  await result(a, bId, "declined");
  await evictDurableObject(SCOPE());
  ring(a, bId);
  await result(a, bId, "limited");
  const c = await appear("C");
  expect(names(c.devices)).toEqual(["A", "B"]);
});
