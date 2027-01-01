// Wire messages. Contracts: docs/API_CONTRACTS.md (signalling, mirrored in server/src/protocol.rs)
// and docs/TRANSFER_PROTOCOL.md (device to device). Everything here crosses a trust boundary, so
// it is parsed, not cast.
import { z } from "./zod";

export const MAX_NAME = 40;
export const MAX_TEXT = 16_000;
export const PROTOCOL_VERSION = 2;

// Signalling

const iceServer = z.object({
  urls: z.array(z.string()),
  username: z.string().optional(),
  credential: z.string().optional(),
});

const conn = z.string().min(1).max(64);

/** Sent by a server that cannot ping by itself: how often it wants to hear `PING`. */
const heartbeatSeconds = z.number().min(5).max(300).optional();
/** Exactly this text: Cloudflare compares the bytes, and answers without running any code. */
const PING = '{"type":"ping"}';
const pong = z.object({ type: z.literal("pong") });

/** Keeps a socket alive if its server asked for that. Stop it with clearInterval. */
export const heartbeat = (socket: WebSocket, seconds: number | undefined) =>
  seconds === undefined
    ? undefined
    : setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(PING);
      }, seconds * 1000);

export const signalSchema = z.union([
  z.object({
    conn,
    description: z.object({ type: z.enum(["offer", "answer"]), sdp: z.string() }),
  }),
  z.object({
    conn,
    candidate: z.object({
      candidate: z.string(),
      sdpMid: z.string().nullish(),
      sdpMLineIndex: z.number().nullish(),
      usernameFragment: z.string().nullish(),
    }),
  }),
  // `conn`: the attempt the sender gave up on, so that a late request cannot end a newer one.
  z.object({ restart: z.literal(true), conn: conn.optional() }),
]);

const peer = z.object({ id: z.string(), name: z.string(), online: z.boolean() });
const invite = z.object({ code: z.string(), expiresInSeconds: z.number() }).nullable();

export const deviceKind = z.enum(["phone", "tablet", "computer"]);
const radarDevice = z.object({ id: z.string().max(64), name: z.string(), kind: deviceKind });

/** Messages on the presence socket (docs/DISCOVERY_AND_TRUST.md). */
export const presenceMessageSchema = z.discriminatedUnion("type", [
  pong,
  z.object({
    type: z.literal("present"),
    devices: z.array(radarDevice).max(50),
    heartbeatSeconds,
  }),
  z.object({
    type: z.literal("ringing"),
    from: radarDevice,
    code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{8}$/),
  }),
  z.object({
    type: z.literal("ring-result"),
    to: z.string(),
    result: z.enum(["delivered", "accepted", "declined", "busy", "gone", "limited"]),
  }),
  z.object({ type: z.literal("ring-ended"), from: z.string() }),
  z.object({
    type: z.literal("error"),
    code: z.enum(["bad-message", "discovery-off", "too-many-attempts", "overloaded"]),
  }),
]);

export type PresenceMessage = z.infer<typeof presenceMessageSchema>;
export type PresenceRequest =
  | { type: "announce"; name: string; kind: z.infer<typeof deviceKind>; visible: boolean }
  | { type: "ring"; to: string; code: string }
  | { type: "answer-ring"; from: string; accept: boolean };

export const serverMessageSchema = z.discriminatedUnion("type", [
  pong,
  z.object({
    type: z.literal("welcome"),
    peerId: z.string(),
    resumeToken: z.string(),
    peers: z.array(peer),
    iceServers: z.array(iceServer),
    invite,
    heartbeatSeconds,
  }),
  z.object({ type: z.literal("invite"), invite }),
  z.object({ type: z.literal("peer-joined"), peer }),
  z.object({ type: z.literal("peer-updated"), peer }),
  z.object({ type: z.literal("peer-left"), peerId: z.string() }),
  z.object({ type: z.literal("signal"), from: z.string(), data: signalSchema }),
  z.object({
    type: z.literal("error"),
    code: z.enum([
      "bad-message",
      "not-found",
      "session-full",
      "resume-failed",
      "peer-unavailable",
      "expired",
      "too-many-attempts",
      "overloaded",
    ]),
  }),
]);

export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type Signal = z.infer<typeof signalSchema>;
export type ClientMessage =
  | { type: "create"; name: string }
  | { type: "join"; code: string; name: string }
  | { type: "resume"; resumeToken: string }
  | { type: "invite" }
  | { type: "rename"; name: string }
  | { type: "signal"; to: string; data: Signal }
  | { type: "leave" };

// Device to device

const id = z.string().regex(/^[0-9a-f]{32}$/);
const bytes = z.int().nonnegative();

export const peerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.int(), kind: deviceKind.optional() }),
  z.object({
    type: z.literal("offer"),
    id,
    name: z.string().max(1024),
    size: bytes,
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.object({ type: z.literal("accept"), id, offset: bytes }),
  z.object({ type: z.literal("decline"), id }),
  z.object({ type: z.literal("start"), id, offset: bytes }),
  z.object({ type: z.literal("ack"), id, bytes }),
  z.object({ type: z.literal("end"), id, sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({ type: z.literal("done"), id }),
  z.object({ type: z.literal("error"), id, reason: z.enum(["integrity", "storage", "protocol"]) }),
  z.object({ type: z.literal("cancel"), id }),
  z.object({ type: z.literal("text"), id, body: z.string().min(1).max(MAX_TEXT) }),
  z.object({ type: z.literal("text-ack"), id }),
]);

export type PeerMessage = z.infer<typeof peerMessageSchema>;

// Input handling

/** Parses JSON text against a schema; undefined if it is not valid. */
export function parse<T>(schema: z.ZodType<T>, text: unknown): T | undefined {
  try {
    return schema.safeParse(JSON.parse(String(text))).data;
  } catch {
    return undefined;
  }
}

/** Reads a pairing code from typed text or a pasted link; undefined if it cannot be one. */
export function readCode(input: string): string | undefined {
  const code = input
    .slice(input.lastIndexOf("#") + 1)
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/[^0-9A-Z]/g, "");
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(code) ? code : undefined;
}

export const showCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

const HIDDEN = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** A device name as the server accepts it; undefined if nothing is left. */
export function readName(input: string): string | undefined {
  const name = [...input.replace(HIDDEN, "").trim()].slice(0, MAX_NAME).join("").trim();
  return name || undefined;
}

/**
 * Makes a peer-supplied file name safe to show and save: no path separators, control characters
 * or bidirectional overrides (which can disguise "exe.pdf" as "fdp.exe").
 */
export function safeName(name: string): string {
  const clean = name
    .replace(HIDDEN, "")
    .replace(/[/\\:*?"<>|]/g, "_")
    .trim();
  return clean.slice(-200) || "file";
}

/** The URL if the whole text is one web link; never javascript:, data: or the like. */
export function webLink(text: string): string | undefined {
  const value = text.trim();
  if (!/^https?:\/\/\S+$/i.test(value)) return undefined;
  try {
    return new URL(value).href;
  } catch {
    return undefined;
  }
}
