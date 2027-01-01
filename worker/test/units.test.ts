import { expect, it } from "vitest";
import { iceServers, readSettings, turnPassword, type Env } from "../src/config";
import { pairingCode, ROOM, roomNumber } from "../src/ids";
import { canonical, full, identify, isPrivate, take } from "../src/limits";
import { isTooLong, parseMessage } from "../src/protocol";

it("addresses have one spelling, and IPv6 is grouped by /64", () => {
  for (const [written, read] of [
    ["1.2.3.4", "1.2.3.4"],
    ["255.255.255.255", "255.255.255.255"],
    ["2001:db8::1:2:3", "2001:db8:0:0::/64"],
    ["2001:DB8:0:0:ffff:1:2:3", "2001:db8:0:0::/64"],
    ["2001:0db8:0001:0002:0003:0004:0005:0006", "2001:db8:1:2::/64"],
    ["::", "0:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["1::", "1:0:0:0::/64"],
    ["::ffff:3.3.3.3", "3.3.3.3"],
    ["::ffff:0303:0303", "3.3.3.3"],
  ] as const)
    expect(canonical(written), written).toBe(read);
  for (const bad of [
    "",
    "unknown",
    "1.2.3",
    "1.2.3.4.",
    "1.2.3.4.5",
    "1.2.3.256",
    "01.2.3.4",
    "1.2.3.4:80",
    "[::1]",
    "::1%eth0",
    "1:2",
    ":::",
    "1.1.1.1, 2.2.2.2",
    "::1, ::2",
    "::1]/@[::2",
  ])
    expect(canonical(bad), bad).toBeUndefined();
});

it("private addresses are recognised", () => {
  for (const address of ["10.1.2.3", "192.168.0.9", "172.31.0.1", "127.0.0.1", "169.254.1.1"])
    expect(isPrivate(address), address).toBe(true);
  for (const address of ["::1", "fd00::1", "fe80::1"])
    expect(isPrivate(canonical(address)!), address).toBe(true);
  for (const address of ["203.0.113.7", "172.32.0.1", "192.169.0.1", "2001:db8:1::"])
    expect(isPrivate(canonical(address)!), address).toBe(false);
});

it("only the trusted header names a visitor", () => {
  const read = (headers: Record<string, string>, trust = true) =>
    identify(new Headers(headers), trust);
  const ip = { "cf-connecting-ip": "1.1.1.1" };
  const forged = { "x-forwarded-for": "9.9.9.9", "true-client-ip": "9.9.9.9" };
  expect(read({ ...ip, ...forged })).toEqual({ address: "1.1.1.1" });
  expect(read({ ...ip, ...forged }, false)).toBe("anyone");
  expect(read(forged)).toBe("unverified");
  expect(read({ ...ip, "cf-worker": "a.example" })).toBe("unverified");
  const twice = new Headers(ip);
  twice.append("cf-connecting-ip", "2.2.2.2");
  expect(identify(twice, true)).toBe("unverified");
});

it("buckets refill, and never past the brim", () => {
  const rate = { burst: 2, perSecond: 1 };
  const bucket = full(rate);
  expect([take(bucket, rate), take(bucket, rate), take(bucket, rate)]).toEqual([true, true, false]);
  bucket.at -= 1000;
  expect([take(bucket, rate), take(bucket, rate)]).toEqual([true, false]);
  bucket.at -= 1_000_000;
  take(bucket, rate);
  expect(bucket.tokens).toBe(1);
  // A clock that stepped back gives nothing away.
  bucket.at += 1_000_000;
  take(bucket, rate);
  expect(bucket.tokens).toBe(0);
});

it("names are trimmed and bounded", () => {
  const name = (value: unknown) => {
    const message = parseMessage(JSON.stringify({ type: "rename", name: value }));
    return message?.type === "rename" ? message.name : undefined;
  };
  expect(name("  Phone ")).toBe("Phone");
  expect(name("é".repeat(40))).toBe("é".repeat(40));
  expect(name("😀".repeat(40))).toBe("😀".repeat(40));
  for (const bad of ["", "   ", "a\nb", "a\u202eb", "a\u2066b", "x".repeat(41), 1, null])
    expect(name(bad), String(bad)).toBeUndefined();
});

it("messages are measured in bytes", () => {
  expect(isTooLong("x".repeat(32 * 1024))).toBe(false);
  expect(isTooLong("x".repeat(32 * 1024 + 1))).toBe(true);
  expect(isTooLong("é".repeat(16 * 1024))).toBe(false);
  expect(isTooLong("é".repeat(16 * 1024 + 1))).toBe(true);
});

it("codes start with their room", () => {
  const room = roomNumber();
  expect(room).toMatch(ROOM);
  const codes = new Set(Array.from({ length: 50 }, () => pairingCode(room)));
  expect(codes.size).toBe(50);
  for (const code of codes) expect(code).toMatch(new RegExp(`^${room}[0-9A-HJKMNP-TV-Z]{5}$`));
});

it("the TURN password matches OpenSSL", () => {
  // printf '1700000000:bridge' | openssl dgst -sha1 -hmac secret -binary | base64
  expect(turnPassword("secret", "1700000000:bridge")).toBe("BRSNO9HAewK34/qWT87/uMBa5Bo=");
});

it("ICE servers are empty until configured", () => {
  const read = (env: Partial<Env>) => iceServers(readSettings(env as Env));
  expect(read({})).toEqual([]);
  const [stun, turn] = read({
    BRIDGE_STUN_URLS: " stun:a , ,stun:b",
    BRIDGE_TURN_URLS: "turn:c",
    BRIDGE_TURN_SECRET: "secret",
  });
  expect(stun).toEqual({ urls: ["stun:a", "stun:b"] });
  const [expiry, id] = turn!.username!.split(":");
  expect(Number(expiry) - Date.now() / 1000).toBeCloseTo(6 * 60 * 60, -1);
  expect(id).toHaveLength(36);
  expect(turn!.credential).toBe(turnPassword("secret", turn!.username!));
});
