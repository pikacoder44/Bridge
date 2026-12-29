import { expect, it } from "vitest";
import { choose, select, type Selection } from "./selection";
import type { Device, LinkState } from "./types";

const device = (id: string, connectedAt?: number, link: LinkState = "connected"): Device => ({
  id,
  name: id,
  trust: "untrusted",
  link,
  connectedAt,
});
const run = (devices: Device[], from: Selection = { seen: 0 }, hold = false) =>
  select(from, devices, hold);

it("picks the newest connection, not the first or the alphabetically first", () => {
  expect(run([device("a", 1), device("c", 3), device("b", 2)]).id).toBe("c");
  // Both at once: the same answer whatever order they are listed in.
  expect(run([device("b", 5), device("a", 5)]).id).toBe("a");
  expect(run([device("a", 5), device("b", 5)]).id).toBe("a");
});

it("ends on the newest after a refresh, in whatever order they come back", () => {
  const first = run([device("new", 9, "connecting"), device("old", 1)]);
  expect(first.id).toBe("old");
  expect(run([device("new", 9), device("old", 1)], first).id).toBe("new");
});

it("keeps a manual choice until another device connects", () => {
  const two = [device("a", 1), device("b", 2)];
  const picked = choose(run(two), two[0]);
  expect(run(two, picked)).toBe(picked);
  expect(run([...two, device("c", 3, "connecting")], picked).id).toBe("a");
  expect(run([...two, device("c", 3)], picked).id).toBe("c");
});

it("does not let a reconnect take over", () => {
  const two = [device("a", 1), device("b", 2)];
  const picked = choose(run(two), two[0]);
  const away = run([two[0], device("b", 2, "interrupted")], picked);
  expect(run(two, away).id).toBe("a");
});

it("moves to the newest remaining device when the selected one drops or goes", () => {
  const all = [device("a", 1), device("b", 2), device("c", 3)];
  const on = run(all);
  expect(run([all[0], all[1], device("c", 3, "offline")], on).id).toBe("b");
  expect(run([all[0], all[1]], on).id).toBe("b");
  expect(run([device("c", 3, "offline")], on).id).toBe("c");
});

it("stays with an offline device the user picked to look at", () => {
  const list = [device("a", 1), device("b", 2, "offline")];
  const picked = choose(run(list), list[1]);
  expect(run(list, picked).id).toBe("b");
});

it("holds still during a transfer, and leaves a dropped device once it is over", () => {
  const one = run([device("a", 1)]);
  const held = run([device("a", 1), device("b", 2)], one, true);
  expect(held.id).toBe("a");
  // It connected while busy, so it does not jump in afterwards.
  expect(run([device("a", 1), device("b", 2)], held).id).toBe("a");
  const lost = [device("a", 1, "interrupted"), device("b", 2)];
  const waiting = run(lost, held, true);
  expect(waiting.id).toBe("a");
  expect(run(lost, waiting).id).toBe("b");
});
