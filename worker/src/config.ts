import { hmac } from "@noble/hashes/hmac.js";
import { sha1 } from "@noble/hashes/legacy.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import type { Limit, Rate } from "./limits";
import type { IceServer } from "./protocol";
import type { Radar } from "./radar";
import type { Room } from "./room";
import type { Visitor } from "./visitor";

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  VISITOR: DurableObjectNamespace<Visitor>;
  RADAR: DurableObjectNamespace<Radar>;
  BRIDGE_ALLOWED_ORIGINS?: string;
  /** Whether Cloudflare's edge is in front, so that CF-Connecting-IP can be believed. */
  BRIDGE_TRUST_PROXY?: string;
  BRIDGE_DISCOVERY?: string;
  BRIDGE_STUN_URLS?: string;
  BRIDGE_TURN_URLS?: string;
  /** A secret, never a variable in wrangler.jsonc. */
  BRIDGE_TURN_SECRET?: string;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** The same values as `Config::default` in server/src/config.rs, unless noted. Tests change them. */
export const LIMITS = {
  codeTtl: 10 * MINUTE,
  /** How long a member whose socket dropped keeps its place. */
  grace: 5 * MINUTE,
  /** The same for the only member of a session nobody else has joined. */
  unjoinedGrace: MINUTE,
  /** How long a session nobody joined can be kept alive by asking for new codes. */
  unjoinedLifetime: 30 * MINUTE,
  /** How long a socket may stay open without creating, joining, resuming or announcing. */
  enterWithin: 10 * SECOND,
  /** How often browsers send a ping. Cloudflare answers it without waking the object. */
  heartbeat: 25 * SECOND,
  /** Longer than Rust's 60 s: these pings come from scripts, which browsers slow in the background. */
  silentAfter: 3 * MINUTE,
  /** How often an object with open sockets looks for silent ones. Each look costs a request. */
  sweep: 5 * MINUTE,
  invites: { burst: 10, perSecond: 0.2 } as Rate,
  messages: { burst: 500, perSecond: 5 } as Rate,
  failedJoins: 5,
  /** Wrong guesses at one session's code before it is replaced. Rust has no such limit. */
  wrongGuesses: 100,
  sessionsPerVisitor: 20,
  socketsPerVisitor: 100,
  upgrades: {
    visitor: { burst: 60, perSecond: 1 },
    shared: { burst: 1000, perSecond: 100 },
  } as Limit,
  attempts: {
    visitor: { burst: 30, perSecond: 0.5 },
    shared: { burst: 300, perSecond: 20 },
  } as Limit,
  ringTtl: MINUTE,
  declineCooldown: MINUTE,
  rings: { burst: 5, perSecond: 0.1 } as Rate,
  ringAttempts: {
    visitor: { burst: 10, perSecond: 0.1 },
    shared: { burst: 100, perSecond: 2 },
  } as Limit,
  /** Changes of name or visibility one socket may send round its radar scope. */
  changes: { burst: 10, perSecond: 0.2 } as Rate,
  /** Sockets on one object, whoever holds them. */
  socketsPerObject: 200,
  visibleDevices: 50,
};

export const MAX_MEMBERS = 6;
export const MAX_MESSAGE_BYTES = 32 * 1024;

export type Discovery = "off" | "server" | "network";

export interface Settings {
  origins: string[];
  trustProxy: boolean;
  discovery: Discovery;
  stunUrls: string[];
  turnUrls: string[];
  turnSecret: string;
}

/** Throws on a mistake, so that a wrong setting refuses everyone instead of half working. */
export function readSettings(env: Env): Settings {
  const trust = env.BRIDGE_TRUST_PROXY?.trim() || "false";
  if (trust !== "true" && trust !== "false")
    throw new Error("BRIDGE_TRUST_PROXY must be true or false");
  const discovery = env.BRIDGE_DISCOVERY?.trim() || "off";
  if (discovery !== "off" && discovery !== "server" && discovery !== "network")
    throw new Error("BRIDGE_DISCOVERY must be off, server or network");
  if (discovery === "network" && trust === "false")
    throw new Error("BRIDGE_DISCOVERY=network needs BRIDGE_TRUST_PROXY=true");
  const turnUrls = list(env.BRIDGE_TURN_URLS);
  const turnSecret = env.BRIDGE_TURN_SECRET?.trim() ?? "";
  if (turnUrls.length && !turnSecret)
    throw new Error("BRIDGE_TURN_URLS is set but BRIDGE_TURN_SECRET is not");
  return {
    origins: list(env.BRIDGE_ALLOWED_ORIGINS),
    trustProxy: trust === "true",
    discovery,
    stunUrls: list(env.BRIDGE_STUN_URLS),
    turnUrls,
    turnSecret,
  };
}

const list = (value = "") =>
  value
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter(Boolean);

/** Coturn re-checks the expiry when an allocation refreshes, so this caps a relayed transfer. */
const TURN_CREDENTIAL_SECONDS = 6 * 60 * 60;

/** ICE servers for one device, with the short-lived credentials Coturn's `use-auth-secret` expects:
 *  username `<expiry>:<id>`, password base64(HMAC-SHA1). */
export function iceServers({ stunUrls, turnUrls, turnSecret }: Settings): IceServer[] {
  const servers: IceServer[] = [];
  if (stunUrls.length) servers.push({ urls: stunUrls });
  if (turnUrls.length) {
    const expiry = Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_SECONDS;
    const username = `${expiry}:${crypto.randomUUID()}`;
    servers.push({ urls: turnUrls, username, credential: turnPassword(turnSecret, username) });
  }
  return servers;
}

export function turnPassword(secret: string, username: string): string {
  return btoa(String.fromCharCode(...hmac(sha1, utf8ToBytes(secret), utf8ToBytes(username))));
}
