// Wire messages. The contract is docs/API_CONTRACTS.md, mirrored in server/src/protocol.rs and
// web/lib/protocol.ts: change them together.
import { z } from "zod";
import { MAX_MESSAGE_BYTES } from "./config";
import { CODE } from "./ids";

const MAX_NAME_CHARS = 40;
/** Matches `HIDDEN` in web/lib/protocol.ts. */
const HIDDEN = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const name = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value && [...value].length <= MAX_NAME_CHARS && !HIDDEN.test(value));
const kind = z.enum(["phone", "tablet", "computer"]);
const id = z.string().max(64);

const clientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("create"), name }),
  z.object({ type: z.literal("join"), code: z.string(), name }),
  z.object({ type: z.literal("resume"), resumeToken: z.string() }),
  z.object({ type: z.literal("invite") }),
  z.object({ type: z.literal("rename"), name }),
  // Passed on unread; the receiving browser validates it.
  z.object({
    type: z.literal("signal"),
    to: z.string(),
    data: z.unknown().refine((data) => data !== undefined),
  }),
  z.object({ type: z.literal("leave") }),
  z.object({ type: z.literal("announce"), name, kind, visible: z.boolean() }),
  z.object({ type: z.literal("ring"), to: id, code: z.string().regex(CODE) }),
  z.object({ type: z.literal("answer-ring"), from: id, accept: z.boolean() }),
]);

export type ClientMessage = z.infer<typeof clientMessage>;
export type DeviceKind = z.infer<typeof kind>;

export function parseMessage(text: string): ClientMessage | undefined {
  try {
    return clientMessage.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

export function isTooLong(text: string): boolean {
  if (text.length > MAX_MESSAGE_BYTES) return true;
  // At most three bytes for each UTF-16 unit.
  return (
    text.length * 3 > MAX_MESSAGE_BYTES && new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES
  );
}

/** Exactly these bytes: Cloudflare compares them and answers by itself. */
export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';

export type ErrorCode =
  | "bad-message"
  | "not-found"
  | "session-full"
  | "resume-failed"
  | "peer-unavailable"
  | "expired"
  | "too-many-attempts"
  | "discovery-off"
  | "overloaded";

/** Errors after which the socket is of no more use. */
export const closes = (code: ErrorCode) =>
  ["bad-message", "expired", "too-many-attempts", "overloaded"].includes(code);

export interface PeerInfo {
  id: string;
  name: string;
  online: boolean;
}
export interface Invite {
  code: string;
  expiresInSeconds: number;
}
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}
export interface RadarDevice {
  id: string;
  name: string;
  kind: DeviceKind;
}
export type RingResult = "delivered" | "accepted" | "declined" | "busy" | "gone" | "limited";

export type ServerMessage =
  | {
      type: "welcome";
      peerId: string;
      resumeToken: string;
      peers: PeerInfo[];
      iceServers: IceServer[];
      invite: Invite | null;
      heartbeatSeconds: number;
    }
  | { type: "invite"; invite: Invite | null }
  | { type: "peer-joined"; peer: PeerInfo }
  | { type: "peer-updated"; peer: PeerInfo }
  | { type: "peer-left"; peerId: string }
  | { type: "signal"; from: string; data: unknown }
  | { type: "error"; code: ErrorCode }
  | { type: "present"; devices: RadarDevice[]; heartbeatSeconds: number }
  | { type: "ringing"; from: RadarDevice; code: string }
  | { type: "ring-result"; to: string; result: RingResult }
  | { type: "ring-ended"; from: string };
