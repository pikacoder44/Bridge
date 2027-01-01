// Token buckets, and who counts as one visitor. The same rules as server/src/limits.rs.

/** `burst` actions at once, then `perSecond` more. */
export interface Rate {
  burst: number;
  perSecond: number;
}

export interface Limit {
  /** For each visitor. */
  visitor: Rate;
  /** For everyone together, when visitors cannot be told apart. */
  shared: Rate;
}

/** Plain data, so that it survives in storage and socket attachments. */
export interface Bucket {
  tokens: number;
  at: number;
}

export const full = (rate: Rate): Bucket => ({ tokens: rate.burst, at: Date.now() });

function refill(bucket: Bucket, rate: Rate) {
  const now = Date.now();
  // Clocks can step back between two machines.
  const passed = Math.max(0, now - bucket.at) / 1000;
  bucket.tokens = Math.min(rate.burst, bucket.tokens + passed * rate.perSecond);
  bucket.at = now;
}

export function take(bucket: Bucket, rate: Rate): boolean {
  refill(bucket, rate);
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

export function isFull(bucket: Bucket, rate: Rate): boolean {
  refill(bucket, rate);
  return bucket.tokens >= rate.burst;
}

/**
 * Who a request counts as, for every limit.
 * - `anyone`: nothing in front names visitors, so only shared limits apply.
 * - `unverified`: something should have named this one and did not. All of these are one visitor.
 * - otherwise the address Cloudflare saw, IPv6 by /64, which one household usually owns entirely.
 */
export type Client = "anyone" | "unverified" | { address: string };

/**
 * Cloudflare's edge sets CF-Connecting-IP itself and refuses or replaces one the visitor sends, so
 * it is believed only when the deployment says the edge is in front. X-Forwarded-For and
 * True-Client-IP are never read: a visitor can write them.
 */
export function identify(headers: Headers, trustProxy: boolean): Client {
  if (!trustProxy) return "anyone";
  // Another Worker is calling. On some paths it can choose the address, so it gets none.
  if (headers.has("cf-worker")) return "unverified";
  // Two headers arrive joined by a comma, which is no address.
  const address = canonical(headers.get("cf-connecting-ip")?.trim() ?? "");
  return address ? { address } : "unverified";
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.|$)){4}$/;

/** An IPv4 address, or the /64 of an IPv6 one; undefined if it is neither. */
export function canonical(value: string): string | undefined {
  if (IPV4.test(value) && !value.endsWith(".")) return value;
  if (!/^[0-9a-f:.]+$/i.test(value) || !value.includes(":")) return undefined;
  const url = URL.parse(`http://[${value}]/`);
  if (!url) return undefined;
  const [head = "", tail] = url.hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  // IPv4-mapped. Else every one of them would fall into the same /64.
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    const [high, low] = groups.slice(6).map((group) => parseInt(group, 16)) as [number, number];
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/** Loopback, private and link-local addresses, as `canonical` writes them. */
export function isPrivate(address: string): boolean {
  if (IPV4.test(address)) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  const first = parseInt(address, 16);
  return address === "0:0:0:0::/64" || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}
