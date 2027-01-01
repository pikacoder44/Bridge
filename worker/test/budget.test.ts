// What people and attackers cost of the free plan's daily allowance. The numbers in
// docs/PRODUCTION_DEPLOYMENT.md, "Free limits", come from here. Counts what Cloudflare's price list
// says it counts: calls to objects, alarms, one request for 20 messages, and a row for each write,
// delete and alarm set. Not read from Cloudflare's own meters.
import { runDurableObjectAlarm } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import { Room, Visitor } from "../src/index";
import {
  create,
  inside,
  invite,
  join,
  open,
  resume,
  room,
  sleep,
  visitor,
  visitorOf,
  type Device,
} from "./helpers";

const DAY = 100_000;
const lines: string[] = [];
let rows = 0;
let calls: Pick<Mock, "mock" | "mockClear">[] = [];
let messages: Pick<Mock, "mock" | "mockClear">;

beforeEach(async () => {
  await inside(visitorOf("anyone"), (_, { storage }) => {
    const count = (target: object, method: string) => {
      const holder = Object.getPrototypeOf(target);
      const original = holder[method];
      vi.spyOn(holder, method).mockImplementation(function (this: unknown, ...args: unknown[]) {
        rows += 1;
        return original.apply(this, args);
      });
    };
    count(storage.kv, "put");
    count(storage.kv, "delete");
    count(storage, "setAlarm");
    count(storage, "deleteAlarm");
    count(storage, "deleteAll");
  });
  rows = 0;
  calls = [
    vi.spyOn(Visitor.prototype, "admit"),
    vi.spyOn(Visitor.prototype, "attempt"),
    vi.spyOn(Visitor.prototype, "release"),
    vi.spyOn(Visitor.prototype, "alarm"),
    vi.spyOn(Room.prototype, "fetch"),
    vi.spyOn(Room.prototype, "alarm"),
    vi.spyOn(Room.prototype, "audit"),
    vi.spyOn(Room.prototype, "webSocketClose"),
  ];
  messages = vi.spyOn(Room.prototype, "webSocketMessage");
});
afterEach(() => void vi.restoreAllMocks());
afterAll(() => console.log(lines.join("\n")));

function report(what: string, times = 1) {
  const requests =
    (calls.reduce((sum, spy) => sum + spy.mock.calls.length, 0) + messages.mock.calls.length / 20) /
    times;
  const each = rows / times;
  const day = Math.floor(DAY / Math.max(requests, each));
  lines.push(`${what}: ${requests.toFixed(1)} object requests, ${each} rows, ${day} a day`);
  return { requests, rows: each, day };
}

/** A description and a dozen candidates each way. */
async function signals(a: Device, b: Device) {
  for (let i = 0; i < 13; i++) {
    a.socket.send({ type: "signal", to: b.id, data: i });
    b.socket.send({ type: "signal", to: a.id, data: i });
  }
  for (const { socket } of [a, b]) for (let i = 0; i < 13;) i += Number(await isSignal(socket));
}
const isSignal = async (socket: Device["socket"]) => (await socket.next())?.type === "signal";

async function leave(devices: Device[], addresses: string[]) {
  for (const { socket } of devices) {
    socket.send({ type: "leave" });
    while (await socket.next());
  }
  await sleep(100);
  for (const ip of addresses) await runDurableObjectAlarm(visitorOf(ip));
}

it("the least a pairing can cost", async () => {
  const [one, two] = [visitor(), visitor()];
  const host = await create({ ip: one });
  const guest = await join(host.code, "Guest", { ip: two });
  await signals(host, guest);
  // One look for silent sockets, in a session of about five minutes.
  await runDurableObjectAlarm(room(host.code));
  await leave([guest, host], [one, two]);
  const cost = report("quick pairing");
  expect(cost.rows).toBeGreaterThan(8);
  expect(cost.day).toBeGreaterThan(3_000);
});

it("an ordinary session: half an hour, a phone that locks twice, one more code", async () => {
  const [one, two] = [visitor(), visitor()];
  const host = await create({ ip: one });
  let guest = await join(host.code, "Guest", { ip: two });
  await signals(host, guest);
  for (let i = 0; i < 6; i++) await runDurableObjectAlarm(room(host.code));
  for (let i = 0; i < 2; i++) {
    guest.socket.close();
    await sleep(50);
    guest = { ...(await resume(guest.token, { ip: two })) };
    // The devices connect to each other anew.
    await signals(host, guest);
  }
  await invite(host);
  await leave([guest, host], [one, two]);
  const cost = report("ordinary session");
  expect(cost.day).toBeGreaterThan(1_200);
});

it("a stranger who only connects, and one who guesses", async () => {
  const ip = visitor();
  for (let i = 0; i < 10; i++) {
    (await open("?room=QQQ", { ip })).close();
    await sleep(20);
  }
  report("bare connection", 10);

  rows = 0;
  for (const spy of [...calls, messages]) spy.mockClear();
  const guesser = await open("?room=QQQ", { ip: visitor() });
  for (let i = 0; i < 5; i++) {
    guesser.send({ type: "join", code: "QQQ00000", name: "Guest" });
    await guesser.next();
  }
  await sleep(50);
  const guess = report("wrong guess", 5);
  // What the odds in docs/SECURITY.md rest on: no guess is free.
  expect(guess.requests).toBeGreaterThan(1);
});
