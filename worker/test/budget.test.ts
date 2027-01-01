// What one pairing costs of the free plan's daily allowance (docs/PRODUCTION_DEPLOYMENT.md). Counts
// what Cloudflare bills: calls to objects, alarms, one request for 20 messages, and rows written.
import { runDurableObjectAlarm } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { Room, Visitor } from "../src/index";
import { create, inside, join, room, sleep, visitor, visitorOf } from "./helpers";

it("a pairing stays within its budget", async () => {
  const [one, two] = [visitor(), visitor()];
  let rows = 0;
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
  const calls = [
    vi.spyOn(Visitor.prototype, "admit"),
    vi.spyOn(Visitor.prototype, "attempt"),
    vi.spyOn(Visitor.prototype, "release"),
    vi.spyOn(Visitor.prototype, "alarm"),
    vi.spyOn(Room.prototype, "fetch"),
    vi.spyOn(Room.prototype, "alarm"),
    vi.spyOn(Room.prototype, "webSocketClose"),
  ];
  const messages = vi.spyOn(Room.prototype, "webSocketMessage");

  const host = await create({ ip: one });
  const guest = await join(host.code, "Guest", { ip: two });
  // A description and a dozen candidates each way.
  for (let i = 0; i < 13; i++) {
    host.socket.send({ type: "signal", to: guest.id, data: i });
    guest.socket.send({ type: "signal", to: host.id, data: i });
  }
  for (let i = 0; i < 13; i++) await guest.socket.expect("signal");
  // One look for silent sockets, in a session of about five minutes.
  await runDurableObjectAlarm(room(host.code));
  for (const { socket } of [guest, host]) {
    socket.send({ type: "leave" });
    while (await socket.next());
  }
  await sleep(100);
  for (const ip of [one, two]) await runDurableObjectAlarm(visitorOf(ip));

  const requests =
    calls.reduce((sum, spy) => sum + spy.mock.calls.length, 0) + messages.mock.calls.length / 20;
  console.log(`one pairing: 2 Worker requests, ${requests} object requests, ${rows} rows written`);
  expect(requests).toBeGreaterThan(8);
  expect(requests).toBeLessThan(20);
  expect(rows).toBeGreaterThan(8);
  expect(rows).toBeLessThan(35);
  vi.restoreAllMocks();
});
