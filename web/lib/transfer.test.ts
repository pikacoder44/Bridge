import "fake-indexeddb/auto";
import { sha256 } from "@noble/hashes/sha2.js";
import { beforeEach, expect, test, vi } from "vitest";
import type { Sink } from "./sink";
import {
  addHistory,
  claimed,
  clearHistory,
  clearStoredData,
  idbStore,
  loadHistory,
  purgeStale,
  storageAvailable,
  type PartialStore,
} from "./store";
import { isOpen, TransferEngine, type TextItem, type Transfer } from "./transfer";

const MB = 1024 * 1024;
type Data = string | ArrayBuffer;
type Open = () => Promise<Sink | undefined>;
type Side = ReturnType<typeof side>;

function side(peerId: string, options: { open?: Open; store?: PartialStore | null } = {}) {
  const state = {
    transfers: [] as Transfer[],
    texts: [] as TextItem[],
    settled: [] as Transfer[],
    wire: [] as Data[],
    sent: 0,
    engine: undefined as unknown as TransferEngine,
  };
  state.engine = new TransferEngine({
    peerId,
    onChange: (transfers, texts) => Object.assign(state, { transfers, texts }),
    onSettled: (t) => state.settled.push(t),
    ...options,
  });
  return state;
}

/** Joins two sides with an ordered, asynchronous channel. `tamper` may drop or alter a message. */
function link(a: Side, b: Side, tamper: (data: Data, from: Side) => Data[] = (d) => [d]) {
  let up = true;
  const to = (me: Side, other: Side) => ({
    maxMessageSize: 256 * 1024,
    send: (data: Data) => {
      me.wire.push(typeof data === "string" ? data : "");
      if (typeof data !== "string") me.sent += data.byteLength - 24;
      for (const each of tamper(data, me))
        setImmediate(() => {
          if (up) other.engine.receive(each);
        });
    },
  });
  a.engine.attach(to(a, b));
  b.engine.attach(to(b, a));
  return () => {
    up = false;
    a.engine.detach();
    b.engine.detach();
  };
}

const bytes = (size: number) =>
  Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 255);
const file = (content: Uint8Array<ArrayBuffer>, name = "photo.bin") =>
  new File([content], name, { lastModified: 1 });
const status = (s: Side) => s.transfers.map((t) => t.status);
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 2 });
const same = async (url: string, content: Uint8Array) =>
  expect(Buffer.from(await (await fetch(url)).arrayBuffer()).equals(content)).toBe(true);
/** A sink that takes its time, so a test can interrupt it. */
const slow = (abort = () => {}): Open => {
  return async () => ({
    write: () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
    close: async () => undefined,
    abort,
  });
};

async function offered(size: number, options: Parameters<typeof side>[1] = {}) {
  const [a, b] = [side("bob"), side("alice", options)];
  const cut = link(a, b);
  const content = bytes(size);
  a.engine.offer([file(content)]);
  await until(() => expect(status(b)).toEqual(["offered"]));
  return { a, b, cut, content, id: b.transfers[0].id };
}

vi.setConfig({ testTimeout: 30_000 });

beforeEach(async () => {
  claimed.clear(); // Engines of earlier tests are never disposed.
  await clearStoredData();
});

test.each([0, 1, 64 * 1024, 3 * MB + 17])("delivers %i bytes intact", async (size) => {
  const { a, b, content, id } = await offered(size);
  await b.engine.accept(id);
  await until(() => expect([...status(a), ...status(b)]).toEqual(["done", "done"]));
  await same(b.transfers[0].url!, content);
  expect(a.transfers[0]).toMatchObject({ bytes: size, peerId: "bob" });
  expect([a.settled.length, b.settled.length]).toEqual([1, 1]);
  expect(await idbStore.list()).toEqual([]);
});

test("frames fit the channel's message size", async () => {
  const [a, b] = [side("bob"), side("alice")];
  const sizes: number[] = [];
  link(a, b, (data, from) => {
    if (from === a && typeof data !== "string") sizes.push(data.byteLength);
    return [data];
  });
  a.engine.offer([file(bytes(MB))]);
  await until(() => expect(status(b)).toEqual(["offered"]));
  await b.engine.accept(b.transfers[0].id);
  await until(() => expect(status(a)).toEqual(["done"]));
  expect(Math.max(...sizes)).toBe(64 * 1024);
});

test("sends nothing until accepted, and nothing after a decline", async () => {
  const { a, b, id } = await offered(MB);
  expect(a.sent).toBe(0);
  b.engine.decline(id);
  await until(() => expect(status(a)).toEqual(["declined"]));
  await b.engine.accept(id);
  expect(a.sent).toBe(0);
});

test("a slow disk holds the sender to the window", async () => {
  const release: (() => void)[] = [];
  const { a, b, id } = await offered(20 * MB, {
    open: async () => ({
      write: () => new Promise<void>((resolve) => release.push(resolve)),
      close: async () => undefined,
      abort: () => {},
    }),
  });
  await b.engine.accept(id);
  await until(() => expect(a.sent).toBe(8 * MB));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(a.sent).toBe(8 * MB);
  const drain = setInterval(() => release.splice(0).forEach((resolve) => resolve()), 0);
  await until(() => expect(status(a)).toEqual(["done"]));
  clearInterval(drain);
});

test.each(["sender", "receiver"] as const)(
  "%s cancelling stops both sides; the next file still works",
  async (who) => {
    const abort = vi.fn();
    const { a, b, id } = await offered(20 * MB, { open: slow(abort) });
    await b.engine.accept(id);
    await until(() => expect(b.transfers[0].bytes).toBeGreaterThan(0));
    (who === "sender" ? a : b).engine.cancel(id);
    a.engine.offer([new File(["next"], "next.txt")]);
    await until(() => expect(status(b)).toEqual(["cancelled", "offered"]));
    expect(abort).toHaveBeenCalledOnce();
    await b.engine.accept(b.transfers[1].id);
    await until(() => expect(status(a)).toEqual(["cancelled", "done"]));
    await until(() => expect(b.transfers[1]).toMatchObject({ status: "done", bytes: 4 }));
  },
);

test("a failing disk fails both sides, and the sender can retry", async () => {
  let fail = true;
  const { a, b, id } = await offered(MB, {
    open: async () => ({
      write: () => (fail ? Promise.reject(new Error("full")) : undefined),
      close: async () => undefined,
      abort: () => {},
    }),
  });
  await b.engine.accept(id);
  await until(() => expect([...status(a), ...status(b)]).toEqual(["failed", "failed"]));
  expect(a.transfers[0].canRetry).toBe(true);
  fail = false;
  a.engine.retry(id);
  await until(() => expect([...status(a), ...status(b)]).toEqual(["done", "done"]));
});

test("a dismissed save dialog leaves the offer open", async () => {
  const { b, id } = await offered(1, { open: async () => undefined });
  await b.engine.accept(id);
  expect(status(b)).toEqual(["offered"]);
});

test.each([
  ["with storage", undefined],
  ["without storage", null],
])("resumes after a disconnect, %s", async (_, store) => {
  const { a, b, cut, content, id } = await offered(20 * MB, { store });
  await b.engine.accept(id);
  await until(() => expect(b.transfers[0].bytes).toBeGreaterThan(2 * MB));
  cut();
  await until(() => expect([...status(a), ...status(b)]).toEqual(["paused", "paused"]));
  const first = a.sent;
  link(a, b);
  await until(() => expect([...status(a), ...status(b)]).toEqual(["done", "done"]));
  expect(b.transfers[0].resumedFrom).toBeGreaterThan(2 * MB);
  expect(a.sent - first).toBeLessThan(content.length - 2 * MB);
  await same(b.transfers[0].url!, content);
});

test("resumes after the receiver reloads, without asking again", async () => {
  const { a, b, cut, content, id } = await offered(20 * MB);
  await b.engine.accept(id);
  await until(() => expect(b.transfers[0].bytes).toBeGreaterThan(3 * MB));
  cut();
  await new Promise((resolve) => setTimeout(resolve, 50));
  b.engine.dispose();
  const again = side("alice");
  link(a, again);
  await until(() => expect([...status(a), ...status(again)]).toEqual(["done", "done"]));
  const from = again.transfers[0].resumedFrom!;
  expect(from).toBeGreaterThan(0);
  expect(from % MB).toBe(0);
  await same(again.transfers[0].url!, content);
});

test("another member offering the same id after a reload has to ask", async () => {
  const { a, b, cut, id } = await offered(20 * MB);
  await b.engine.accept(id);
  await until(() => expect(b.transfers[0].bytes).toBeGreaterThan(MB));
  cut();
  b.engine.dispose();
  const stranger = side("mallory");
  link(a, stranger);
  await until(() => expect(status(stranger)).toEqual(["offered"]));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(status(stranger)).toEqual(["offered"]);
});

test.each(["reloaded", "same page"])(
  "a re-chosen file resumes after the user accepts (receiver %s)",
  async (receiver) => {
    const { a, b, cut, content, id } = await offered(20 * MB);
    await b.engine.accept(id);
    await until(() => expect(b.transfers[0].bytes).toBeGreaterThan(3 * MB));
    cut();
    await new Promise((resolve) => setTimeout(resolve, 50));
    a.engine.dispose();
    let next = b;
    if (receiver === "reloaded") {
      b.engine.dispose();
      next = side("alice");
    }
    const sender = side("bob");
    link(sender, next);
    sender.engine.offer([file(content)]);
    await until(() => expect(next.transfers.at(-1)?.status).toBe("offered"));
    await next.engine.accept(next.transfers.at(-1)!.id);
    await until(() => expect(status(sender)).toEqual(["done"]));
    await until(() => expect(status(next)).toEqual(["done"]));
    expect(next.transfers[0].resumedFrom).toBeGreaterThan(0);
    expect(sender.sent).toBeLessThan(content.length);
    await same(next.transfers[0].url!, content);
  },
);

test("corrupted data fails the integrity check and is deleted", async () => {
  const [a, b] = [side("bob"), side("alice")];
  let spoiled = false;
  link(a, b, (data) => {
    if (typeof data !== "string" && !spoiled) {
      spoiled = true;
      new Uint8Array(data)[100] ^= 1;
    }
    return [data];
  });
  a.engine.offer([file(bytes(3 * MB))]);
  await until(() => expect(status(b)).toEqual(["offered"]));
  await b.engine.accept(b.transfers[0].id);
  await until(() => expect([...status(a), ...status(b)]).toEqual(["failed", "failed"]));
  expect(b.transfers[0].url).toBeUndefined();
  await until(() => expect(b.transfers[0].error).toMatch("damaged"));
  expect(await idbStore.list()).toEqual([]);
  expect(await idbStore.blocks("anything")).toBe(0);
});

test.each([
  ["duplicated", "done"],
  ["gapped", "failed"],
])("%s frames: transfer ends %s", async (kind, expected) => {
  const [a, b] = [side("bob"), side("alice")];
  let count = 0;
  link(a, b, (data) => {
    if (typeof data === "string") return [data];
    if (kind === "duplicated") return [data, data.slice(0)];
    return ++count === 3 ? [] : [data];
  });
  const content = bytes(2 * MB);
  a.engine.offer([file(content)]);
  await until(() => expect(status(b)).toEqual(["offered"]));
  await b.engine.accept(b.transfers[0].id);
  await until(() => expect([...status(a), ...status(b)]).toEqual([expected, expected]));
  if (expected === "done") await same(b.transfers[0].url!, content);
});

test("two engines receive at once from the same store", async () => {
  const one = await offered(5 * MB);
  const two = await offered(5 * MB);
  await Promise.all([one.b.engine.accept(one.id), two.b.engine.accept(two.id)]);
  await until(() => expect([...status(one.b), ...status(two.b)]).toEqual(["done", "done"]));
  await same(one.b.transfers[0].url!, one.content);
  await same(two.b.transfers[0].url!, two.content);
});

test("storage failing part way keeps the rest in memory", async () => {
  const full: PartialStore = {
    ...idbStore,
    writeBlock: (key, index, data) =>
      index < 2 ? idbStore.writeBlock(key, index, data) : Promise.reject(new Error("quota")),
  };
  const { b, content, id } = await offered(5 * MB, { store: full });
  await b.engine.accept(id);
  await until(() => expect(status(b)).toEqual(["done"]));
  await same(b.transfers[0].url!, content);
});

test("closing fails unfinished transfers only", async () => {
  const { a, b, id } = await offered(1);
  await b.engine.accept(id);
  await until(() => expect(status(a)).toEqual(["done"]));
  a.engine.offer([new File(["x"], "late.txt")]);
  a.engine.close("gone");
  await until(() => expect(status(a)).toEqual(["done", "failed"]));
  expect(a.transfers.some(isOpen)).toBe(false);
});

test("texts are delivered once, also when the confirmation is lost", async () => {
  const [a, b] = [side("bob"), side("alice")];
  const cut = link(a, b, (data) => (String(data).includes("text-ack") ? [] : [data]));
  a.engine.sendText("hello");
  await until(() => expect(b.texts).toMatchObject([{ body: "hello", status: "received" }]));
  expect(a.texts[0].status).toBe("sending");
  cut();
  link(a, b);
  await until(() => expect(a.texts[0].status).toBe("delivered"));
  expect(b.texts).toHaveLength(1);
});

test("a different protocol version ends the connection", async () => {
  const onIncompatible = vi.fn();
  const engine = new TransferEngine({ peerId: "x", onChange: () => {}, onIncompatible });
  engine.attach({ maxMessageSize: 1024, send: () => {} });
  engine.receive(JSON.stringify({ type: "hello", version: 1 }));
  expect(onIncompatible).toHaveBeenCalledOnce();
});

/** An engine fed by hand, as a hostile device would. */
function victim(open?: Open) {
  const me = side("mallory", { open });
  const sent: string[] = [];
  me.engine.attach({ maxMessageSize: 65536, send: (data) => sent.push(String(data)) });
  const say = (message: object) => me.engine.receive(JSON.stringify(message));
  say({ type: "hello", version: 2 });
  const id = (n: number) => n.toString(16).padStart(32, "0");
  const offer = (n: number, size: number) =>
    say({ type: "offer", id: id(n), name: "x", size, fingerprint: "0".repeat(64) });
  const frame = (n: number, offset: number, length: number) => {
    const data = new Uint8Array(24 + length);
    new DataView(data.buffer).setUint32(12, n);
    new DataView(data.buffer).setUint32(20, offset);
    me.engine.receive(data.buffer);
  };
  const start = (n: number) => say({ type: "start", id: id(n), offset: 0 });
  const end = (n: number, length = 0) =>
    say({
      type: "end",
      id: id(n),
      sha256: Buffer.from(sha256(new Uint8Array(length))).toString("hex"),
    });
  return { me, sent, say, id, offer, frame, start, end };
}

test("a hostile sender cannot push unaccepted, oversized or short files", async () => {
  const { me, sent, offer, frame, start, end, id } = victim();
  for (const n of [1, 2, 3]) offer(n, 2);
  start(3);
  frame(3, 0, 2);
  end(3, 2);
  await me.engine.accept(id(1));
  start(1);
  frame(1, 0, 3);
  await me.engine.accept(id(2));
  start(2);
  frame(2, 0, 1);
  end(2, 1);
  await until(() => expect(status(me)).toEqual(["failed", "failed", "offered"]));
  expect(sent.some((message) => message.includes('"done"'))).toBe(false);
});

test("a hostile sender cannot flood memory or the offer list", async () => {
  const { me, sent, offer, frame, start, id } = victim(async () => ({
    write: () => new Promise(() => {}), // A disk that never finishes.
    close: async () => undefined,
    abort: () => {},
  }));
  offer(1, 1000 * MB);
  await me.engine.accept(id(1));
  start(1);
  for (let i = 0; i < 17; i++) frame(1, i * MB, MB);
  await until(() => expect(me.transfers[0].status).toBe("failed"));

  for (let i = 2; i <= 1002; i++) offer(i, 1);
  await until(() => expect(me.transfers).toHaveLength(1001));
  expect(sent.at(-1)).toBe(JSON.stringify({ type: "decline", id: id(1002) }));
});

test("history keeps names and sizes, and survives blocked storage", () => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  });
  const entry = {
    id: "1",
    direction: "send",
    name: "a.txt",
    size: 1,
    device: "Phone",
    outcome: "done",
    at: 1,
  } as const;
  addHistory({ ...entry, body: "secret" } as typeof entry);
  expect(loadHistory()).toEqual([entry]);
  expect([...items.values()].join()).not.toContain("secret");
  clearHistory();
  expect(loadHistory()).toEqual([]);
  vi.stubGlobal("localStorage", undefined);
  expect(addHistory(entry)).toEqual([entry]);
  expect(loadHistory()).toEqual([]);
  clearHistory();
  vi.unstubAllGlobals();
});

test("partial files expire after a day", async () => {
  const meta = { id: "i", peerId: "p", fingerprint: "f", name: "n", size: 1 };
  await idbStore.put({ ...meta, key: "old", at: Date.now() - 25 * 3600_000 });
  await idbStore.put({ ...meta, key: "new", at: Date.now() });
  await idbStore.writeBlock("old", 0, new ArrayBuffer(1));
  await purgeStale();
  expect((await idbStore.list()).map((p) => p.key)).toEqual(["new"]);
  expect(await idbStore.blocks("old")).toBe(0);
  await expect(idbStore.writeBlock("old", 0, new ArrayBuffer(1))).rejects.toBeDefined();
  expect(await storageAvailable()).toBe(true);
});

test("another member's stored partial is never reused or touched", async () => {
  const { b, cut, content, id } = await offered(20 * MB);
  await b.engine.accept(id);
  await until(() => expect(b.transfers[0].bytes).toBeGreaterThan(3 * MB));
  cut();
  await new Promise((resolve) => setTimeout(resolve, 50));
  b.engine.dispose();
  const [theirs] = await idbStore.list();
  const stored = await idbStore.blocks(theirs.key);

  // Another member with the very same file, so the same fingerprint.
  const [mallory, victimSide] = [side("alice"), side("mallory")];
  link(mallory, victimSide);
  mallory.engine.offer([file(content)]);
  await until(() => expect(status(victimSide)).toEqual(["offered"]));
  await victimSide.engine.accept(victimSide.transfers[0].id);
  await until(() => expect(status(victimSide)).toEqual(["done"]));
  expect(victimSide.transfers[0].resumedFrom).toBeUndefined();
  expect(mallory.sent).toBe(content.length);
  expect(await idbStore.list()).toEqual([theirs]);
  expect(await idbStore.blocks(theirs.key)).toBe(stored);
});

test("tiny frames cannot pile up behind a stuck disk", async () => {
  const { me, offer, frame, start, id } = victim(async () => ({
    write: () => new Promise(() => {}),
    close: async () => undefined,
    abort: () => {},
  }));
  offer(1, 100 * MB);
  await me.engine.accept(id(1));
  start(1);
  for (let i = 0; i < 16 * 1024; i++) frame(1, i, 1);
  await until(() => expect(status(me)).toEqual(["active"]));
  frame(1, 16 * 1024, 1);
  await until(() => expect(status(me)).toEqual(["failed"]));
});

test("offers nobody answered never reach history", async () => {
  const { me, say, id, offer } = victim();
  for (let n = 0; n < 3000; n++) {
    offer(n, 1);
    say(n % 2 ? { type: "cancel", id: id(n) } : { type: "error", id: id(n), reason: "storage" });
  }
  offer(5000, 1);
  me.engine.close("gone");
  await until(() => expect(me.transfers.length).toBeLessThanOrEqual(2000));
  expect(me.settled).toEqual([]);
});

test("a failed file restarts by itself only a few times", async () => {
  const { me, sent, say, id, offer } = victim();
  offer(1, 5);
  await me.engine.accept(id(1));
  for (let i = 0; i < 20; i++) {
    say({ type: "error", id: id(1), reason: "storage" });
    offer(1, 5);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(sent.filter((m) => m.includes('"accept"'))).toHaveLength(4);
  expect(me.settled).toHaveLength(4);
  await until(() => expect(status(me)).toEqual(["offered"]));
});

test("a flood of texts is bounded and keeps the ones still being sent", async () => {
  const { me, say, id } = victim();
  me.engine.sendText("mine");
  for (let n = 0; n < 1000; n++) say({ type: "text", id: id(n), body: "x".repeat(16_000) });
  await until(() => expect(me.texts).toHaveLength(200));
  expect(me.texts[0]).toMatchObject({ body: "mine", status: "sending" });
});

test("a dismissed save dialog after a reconnect asks for nothing", async () => {
  let dismiss!: (sink: undefined) => void;
  const { a, b, cut, id } = await offered(5, {
    open: () => new Promise((resolve) => (dismiss = resolve)),
  });
  void b.engine.accept(id);
  cut();
  link(a, b);
  await until(() => expect(status(b)).toEqual(["resuming"]));
  dismiss(undefined);
  await until(() => expect(status(b)).toEqual(["offered"]));
  expect(b.wire.some((m) => String(m).includes('"accept"'))).toBe(false);
});

/** A hostile receiver: takes the sender's offer and answers whatever it likes. */
async function greedy(size: number) {
  const hostile = victim();
  hostile.me.engine.offer([file(bytes(size))]);
  await until(() => expect(hostile.sent.some((m) => m.includes('"offer"'))).toBe(true));
  const { id } = JSON.parse(hostile.sent.find((m) => m.includes('"offer"'))!);
  return { ...hostile, target: id as string };
}

test("an accept offset beyond the file fails the send", async () => {
  const { me, say, target } = await greedy(100);
  say({ type: "accept", id: target, offset: 101 });
  await until(() => expect(status(me)).toEqual(["failed"]));
});

test.each([1, MB - 1, MB + 7, 2 * MB])("honours a resume offset of %i", async (offset) => {
  const { me, sent, say, target } = await greedy(2 * MB);
  say({ type: "accept", id: target, offset });
  await until(() => expect(status(me)).toEqual(["verifying"]));
  const end = JSON.parse(sent.find((m) => m.includes('"end"'))!);
  // The digest covers the whole file, including the part that was not sent.
  expect(end.sha256).toBe(Buffer.from(sha256(bytes(2 * MB))).toString("hex"));
});

test("an ack for bytes never sent does not open the window", async () => {
  const { me, say, target } = await greedy(20 * MB);
  say({ type: "accept", id: target, offset: 0 });
  say({ type: "ack", id: target, bytes: 20 * MB });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(me.transfers[0].bytes).toBe(0);
  expect(me.sent).toBe(0);
  expect(status(me)).toEqual(["active"]);
});

test("many files over several channels at once", async () => {
  const pairs = [0, 1, 2, 3, 4].map((n) => {
    const [a, b] = [side(`r${n}`), side(`s${n}`)];
    link(a, b);
    const contents = [0, 1, 70_000, MB + 1, 3 * MB].map((size) => bytes(size + n));
    a.engine.offer(contents.map((c) => file(c)));
    return { a, b, contents };
  });
  await until(() => pairs.forEach(({ b }) => expect(b.transfers).toHaveLength(5)));
  pairs.forEach(({ b }) => b.transfers.forEach((t) => void b.engine.accept(t.id)));
  await until(() => pairs.forEach(({ a }) => expect(status(a)).toEqual(Array(5).fill("done"))));
  for (const { b, contents } of pairs)
    for (const [i, t] of b.transfers.entries()) await same(t.url!, contents[i]);
  expect(claimed.size).toBe(0);
});

/** Seeded, so a failure can be repeated. */
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
}

test.each([1, 2, 3, 4, 5, 6, 7, 8])(
  "random actions, disconnects and hostile messages, seed %i",
  async (seed) => {
    const pick = random(seed);
    const [a, b] = [side("bob"), side("alice")];
    let cut = link(a, b);
    const content = bytes(3 * MB);
    const ids = ["0".repeat(32)];
    const print = () => {
      const offer = a.wire.find((m) => String(m).includes('"offer"'));
      return offer ? JSON.parse(String(offer)).fingerprint : "0".repeat(64);
    };
    const offsets = () => [0, 1, MB, 3 * MB, 3 * MB + 1, 2 ** 53 - 1][pick(6)];
    const forged = () => {
      const id = ids[pick(ids.length)];
      const type = [
        ...["hello", "offer", "accept", "decline", "start", "ack", "end"],
        ...["done", "error", "cancel", "text", "text-ack"],
      ][1 + pick(11)];
      const all = {
        type,
        id,
        name: "../x",
        size: [3 * MB, 1][pick(2)],
        fingerprint: print(),
        offset: offsets(),
        bytes: offsets(),
        sha256: "0".repeat(64),
        reason: "storage",
        body: "b",
      };
      if (pick(10) === 0) return ["{", "null", "[]", '{"type":"accept"}', "1e999"][pick(5)];
      if (pick(5) === 0) {
        const frame = new Uint8Array(pick(100));
        frame.set(Buffer.from(id, "hex").subarray(0, frame.length));
        return frame.buffer;
      }
      return JSON.stringify(all);
    };

    for (let step = 0; step < 150; step++) {
      for (const s of [a, b])
        for (const t of s.transfers) {
          if (!ids.includes(t.id)) ids.push(t.id);
          expect(t.bytes).toBeGreaterThanOrEqual(0);
          expect(t.bytes).toBeLessThanOrEqual(t.size);
        }
      const s = [a, b][pick(2)];
      const id = ids[pick(ids.length)];
      const action = pick(20);
      if (step === 0 || action === 0) a.engine.offer([file(content)]);
      else if (action < 5) void b.engine.accept(id);
      else if (action === 5) b.engine.decline(id);
      else if (action === 6) s.engine.cancel(id);
      else if (action === 7) a.engine.retry(id);
      else if (action === 8) {
        cut();
        cut = link(a, b);
      } else if (action === 9) s.engine.receive(forged());
      await new Promise((resolve) => setTimeout(resolve, pick(8)));
    }
    for (const t of b.transfers) if (t.url) await same(t.url, content);
    cut();
    a.engine.dispose();
    b.engine.dispose();
    await until(() => expect(claimed.size).toBe(0));
  },
);

/** BIG_MB=512 for a real measurement; the file is generated as it is read. */
test("a large file, with throughput", { timeout: 120_000 }, async () => {
  const size = Number(process.env.BIG_MB ?? 32) * MB;
  const big = {
    name: "big.bin",
    size,
    lastModified: 1,
    slice: (from: number, to = size) => ({
      arrayBuffer: async () => new ArrayBuffer(Math.min(to, size) - from),
    }),
  } as unknown as File;
  let written = 0;
  const [a, b] = [
    side("bob"),
    side("alice", {
      open: async () => ({
        write: (chunk) => void (written += chunk.byteLength),
        close: async () => undefined,
        abort: () => {},
      }),
    }),
  ];
  link(a, b);
  a.engine.offer([big]);
  await until(() => expect(status(b)).toEqual(["offered"]));
  const began = performance.now();
  await b.engine.accept(b.transfers[0].id);
  await vi.waitFor(() => expect(status(a)).toEqual(["done"]), { timeout: 110_000, interval: 10 });
  const seconds = (performance.now() - began) / 1000;
  expect(written).toBe(size);
  console.log(
    `${size / MB} MiB in ${seconds.toFixed(2)} s: ${(size / MB / seconds).toFixed(0)} MiB/s`,
  );
});

test.each([
  ["idA", true, 1],
  ["idA", false, 0], // Revoked before the reload.
  ["idB", false, 0],
  [undefined, false, 0],
])(
  "after a reload, %s (trusted: %s) continues idA's file %i time(s)",
  async (identity, trusted, times) => {
    await idbStore.clear();
    const id = "a".repeat(32);
    const offer = { id, name: "f.bin", size: 10, fingerprint: "0".repeat(64) };
    await idbStore.put({ ...offer, key: "k", peerId: "p", at: Date.now(), trustedAs: "idA" });
    const sent: string[] = [];
    const engine = new TransferEngine({
      peerId: "p",
      onChange: () => {},
      sender: () => ({ identity, trusted }),
    });
    engine.attach({ send: (data) => void sent.push(String(data)), maxMessageSize: 1024 });
    engine.receive(JSON.stringify({ type: "hello", version: 2 }));
    engine.receive(JSON.stringify({ type: "offer", ...offer }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent.filter((data) => data.includes('"accept"'))).toHaveLength(times);
    // It stays marked, so a second reload cannot hand it to someone else.
    expect((await idbStore.list())[0].trustedAs).toBe("idA");
  },
);
