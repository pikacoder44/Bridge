// Who may connect, how much, and what happens when there is nothing left to give.
import { expect, it, vi } from "vitest";
import { LIMITS, type Env } from "../src/config";
import worker from "../src/index";
import {
  create,
  env,
  inside,
  invite,
  join,
  open,
  ORIGIN,
  pair,
  refuses,
  refusesJoin,
  resume,
  room,
  sleep,
  upgrade,
  visitor,
  type Open,
} from "./helpers";

type Any = any;

const refusesCreate = (options?: Open) =>
  refuses("", { type: "create", name: "Host" }, "too-many-attempts", options);
const http = (path: string, init?: RequestInit, settings?: Partial<Env>) =>
  worker.fetch(
    new Request(`https://signalling.test${path}`, init as Any) as Any,
    { ...env, ...settings },
    { waitUntil() {}, passThroughOnException() {} } as Any,
  );

it("answers HTTP", async () => {
  const health = await http("/health");
  expect([health.status, await health.json()]).toEqual([200, { status: "ok" }]);
  for (const [path, init, status] of [
    ["/", {}, 404],
    ["/ws/", {}, 404],
    ["/ws", {}, 426],
    ["/ws", { method: "POST" }, 405],
    ["/health", { method: "DELETE" }, 405],
  ] as const)
    expect((await http(path, init)).status, path).toBe(status);
});

it("only exact origins may connect", async () => {
  for (const origin of [
    "https://evil.example",
    "http://bridge.test",
    "https://bridge.test:8443",
    "https://bridge.test.evil.example",
    "https://sub.bridge.test",
    "https://bridge.test/",
    "HTTPS://BRIDGE.TEST",
    "null",
    "*",
    "",
  ])
    expect((await upgrade("", { headers: { origin } })).status, origin).toBe(403);
  for (const origin of [ORIGIN, "http://localhost:3000"])
    expect((await upgrade("", { headers: { origin } })).status, origin).toBe(101);
  // No Origin: not a browser.
  expect((await http("/ws", { headers: { upgrade: "websocket" } })).status).toBe(403);
  // Nothing configured lets nobody in.
  for (const BRIDGE_ALLOWED_ORIGINS of ["", undefined, "https://YOUR-PROJECT.vercel.app", "*"])
    expect((await upgrade("", { settings: { BRIDGE_ALLOWED_ORIGINS } })).status).toBe(403);
});

it("a wrong setting refuses everyone", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const settings of [
    { BRIDGE_TRUST_PROXY: "yes" },
    { BRIDGE_DISCOVERY: "everyone" },
    { BRIDGE_DISCOVERY: "network", BRIDGE_TRUST_PROXY: "false" },
    { BRIDGE_TURN_URLS: "turn:turn.test", BRIDGE_TURN_SECRET: "" },
  ])
    expect((await upgrade("", { settings })).status).toBe(500);
  vi.restoreAllMocks();
});

it("refuses rooms that cannot exist", async () => {
  for (const query of ["?room=", "?room=AB", "?room=ABCD", "?room=abc", "?room=AB%2F", "?room=ILO"])
    expect((await upgrade(query)).status, query).toBe(400);
});

it("guessing is cut off", async () => {
  for (const [message, code] of [
    [{ type: "join", code: "00000000", name: "Guest" }, "not-found"],
    [{ type: "resume", resumeToken: "0" }, "resume-failed"],
  ] as const) {
    const socket = await open("?room=000");
    for (let i = 0; i < 4; i++) {
      socket.send(message);
      await socket.error(code);
    }
    socket.send(message);
    await socket.refused("too-many-attempts");
  }
});

it("a code that is guessed at too often is replaced, whoever guesses", async () => {
  LIMITS.wrongGuesses = 6;
  const host = await create();
  const wrong = host.code.slice(0, 3) + (host.code.endsWith("00000") ? "11111" : "00000");
  // Every guess from another address, so that no limit for one visitor applies.
  for (let i = 0; i < 6; i++) await refusesJoin(wrong);
  const { code } = (await host.socket.expect("invite")).invite;
  expect(code).not.toBe(host.code);
  await refusesJoin(host.code);
  await join(code);
});

it("guessing does not keep a code alive", async () => {
  LIMITS.wrongGuesses = 1;
  LIMITS.codeTtl = 3000;
  const host = await create();
  await sleep(1100);
  await refusesJoin(host.code.slice(0, 3) + (host.code.endsWith("00000") ? "11111" : "00000"));
  const { code, expiresInSeconds } = (await host.socket.expect("invite")).invite;
  expect(code).not.toBe(host.code);
  expect(expiresInSeconds).toBe(2);
});

it("the message budget is enforced", async () => {
  LIMITS.messages = { burst: 5, perSecond: 0 };
  const host = await create();
  for (let i = 0; i < 4; i++) await host.socket.quiet();
  host.socket.send({ type: "invite" });
  await host.socket.refused("too-many-attempts");
});

it("create and join are rate limited but resume is not", async () => {
  LIMITS.attempts.visitor = { burst: 2, perSecond: 0 };
  const ip = visitor();
  const host = await create({ ip });
  await join(host.code, "Guest", { ip });
  await refuses("?room=000", { type: "join", code: "00000000", name: "G" }, "too-many-attempts", {
    ip,
  });
  await refusesCreate({ ip });
  await resume(host.token, { ip });
  await create();
});

it("each visitor has its own sockets and rate", async () => {
  LIMITS.socketsPerVisitor = 2;
  const ip = visitor();
  const first = await open("", { ip });
  await open("", { ip });
  expect((await upgrade("", { ip })).status).toBe(429);
  expect((await upgrade("?room=000", { ip })).status).toBe(429);
  expect((await upgrade("?radar", { ip })).status).toBe(429);
  await open();
  first.close();
  await sleep(100);
  await open("", { ip });

  LIMITS.upgrades.visitor = { burst: 2, perSecond: 0 };
  const hasty = visitor();
  for (let i = 0; i < 2; i++) (await open("", { ip: hasty })).close();
  expect((await upgrade("", { ip: hasty })).status).toBe(429);
  await open();
});

it("a visitor with twenty sessions leaves the others theirs", async () => {
  LIMITS.unjoinedGrace = 200;
  const first = visitor();
  const hosts = await Promise.all(Array.from({ length: 20 }, () => create({ ip: first })));
  await refusesCreate({ ip: first });
  await create();
  // Whatever else it claims to be.
  for (const headers of [
    { "x-forwarded-for": "9.9.9.9" },
    { "true-client-ip": "9.9.9.9" },
    { "x-real-ip": "9.9.9.9" },
    { "cf-connecting-ipv6": "2001:db8::1" },
    { forwarded: "for=9.9.9.9" },
    { "x-bridge-ticket": '{"visitor":"someone else"}' },
  ] as Record<string, string>[])
    await refusesCreate({ ip: first, headers });
  // And nobody can claim to be it.
  await create({ headers: { "x-forwarded-for": first, "true-client-ip": first } });

  // Leaving gives a place back at once; a dropped socket keeps it for its grace period.
  hosts[0]!.socket.send({ type: "leave" });
  await hosts[0]!.socket.next();
  await sleep(50);
  const again = await create({ ip: first });
  await refusesCreate({ ip: first });
  again.socket.close();
  await sleep(600);
  await create({ ip: first });
});

it("one IPv6 network is one visitor", async () => {
  LIMITS.sessionsPerVisitor = 1;
  await create({ ip: "2001:db8:0:1::1" });
  await refusesCreate({ ip: "2001:db8:0:1:ffff::2" });
  await create({ ip: "2001:db8:0:2::1" });
});

it("visitors without one valid address share one allowance", async () => {
  LIMITS.sessionsPerVisitor = 2;
  await create({ ip: null });
  await create({ ip: null, headers: { "x-forwarded-for": "3.3.3.3" } });
  for (const ip of ["unknown", "1.1.1.1, 2.2.2.2", "1.1.1.1:80", "1.1.1", "::g"])
    await refusesCreate({ ip });
  // A Worker may have chosen the address it names.
  await refusesCreate({ ip: "4.4.4.4", headers: { "cf-worker": "evil.example" } });
  await create({ ip: "4.4.4.4" });
});

it("without a trusted edge no header names a visitor", async () => {
  LIMITS.attempts.shared = { burst: 3, perSecond: 0 };
  LIMITS.sessionsPerVisitor = 1;
  const settings = { BRIDGE_TRUST_PROXY: "false" };
  // More than one visitor's allowance: a cap here would be one cap for everybody together.
  for (let i = 0; i < 3; i++) await create({ ip: "1.1.1.1", settings });
  await refusesCreate({ ip: "2.2.2.2", settings });
});

it("simultaneous requests cannot slip past an allowance", async () => {
  LIMITS.sessionsPerVisitor = 3;
  const ip = visitor();
  const sockets = await Promise.all(Array.from({ length: 12 }, () => open("", { ip })));
  for (const socket of sockets) socket.send({ type: "create", name: "Host" });
  const answers = await Promise.all(sockets.map((socket) => socket.next()));
  expect(answers.filter((m) => m?.type === "welcome")).toHaveLength(3);
  expect(answers.filter((m) => m?.code === "too-many-attempts")).toHaveLength(9);

  LIMITS.socketsPerVisitor = 4;
  const other = visitor();
  const upgrades = await Promise.all(
    Array.from({ length: 10 }, () => upgrade("?room=000", { ip: other })),
  );
  expect(upgrades.filter(({ status }) => status === 101)).toHaveLength(4);
});

it("one room holds only so many strangers", async () => {
  LIMITS.socketsPerObject = 2;
  await open("?room=777");
  await open("?room=777");
  expect((await upgrade("?room=777")).status).toBe(503);
});

it("a new session never lands in a room that is taken", async () => {
  const host = await create();
  // The Worker draws three bytes for a room, and 16 for an id.
  const digits = [...host.code.slice(0, 3)].map((c) =>
    "0123456789ABCDEFGHJKMNPQRSTVWXYZ".indexOf(c),
  );
  const original = crypto.getRandomValues.bind(crypto);
  let taken = 0;
  vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: Any) => {
    if (array.length === 3 && taken < 2) {
      taken += 1;
      array.set(digits);
      return array;
    }
    return original(array);
  }) as Any);
  const other = await create();
  expect(taken).toBe(2);
  expect(other.code.slice(0, 3)).not.toBe(host.code.slice(0, 3));
  vi.restoreAllMocks();
  await host.socket.quiet();
});

// Free-plan limits: past them, Cloudflare makes calls to objects and writes to storage throw.

const broken = () => {
  const fail = async () => {
    throw new Error("Exceeded allowed volume of requests in Durable Objects free tier.");
  };
  return {
    idFromName: (name: string) => env.ROOM.idFromName(name),
    get: () => ({ fetch: fail, admit: fail, attempt: fail, release: fail }),
  } as Any;
};

it("says so when no object can be reached", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const settings of [{ VISITOR: broken() }, { ROOM: broken() }])
    for (const query of ["", "?room=ABC"]) {
      const socket = await open(query, { settings });
      await socket.refused("overloaded");
      expect(socket.code).toBe(1013);
    }
  expect((await http("/health", {}, { VISITOR: broken() })).status).toBe(200);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/198\.18|ABC/);
  vi.restoreAllMocks();
});

it("when requests run out inside a room, newcomers are told and members go on", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const [host, guest] = await pair();
  const code = await invite(host);
  await guest.socket.expect("invite");
  await inside(room(code), (instance: Any) => {
    const VISITOR: Any = { ...broken(), idFromString: () => "x" };
    instance.env = Object.assign({}, instance.env, { VISITOR });
  });
  await refusesJoin(code, "overloaded");
  host.socket.send({ type: "signal", to: guest.id, data: 1 });
  await guest.socket.expect("signal");
  vi.restoreAllMocks();
});

it("when writes run out, newcomers are told and members go on", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const [host, guest] = await pair();
  const fail = () => {
    throw new Error("Exceeded allowed rows written in Durable Objects free tier.");
  };
  await inside(room(host.code), (_: Any, { storage }: DurableObjectState) => {
    vi.spyOn(storage.kv, "put").mockImplementation(fail);
    vi.spyOn(storage, "setAlarm").mockImplementation(async () => fail());
  });
  for (let i = 0; i < 3; i++) {
    host.socket.send({ type: "signal", to: guest.id, data: i });
    expect((await guest.socket.expect("signal")).data).toBe(i);
  }
  expect(await invite(host)).toMatch(/^.{8}$/);
  vi.restoreAllMocks();
});
