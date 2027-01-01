// Where signalling lives. Same origin by default (Next or Caddy proxies /ws); a separately hosted
// server is named by NEXT_PUBLIC_BRIDGE_SERVER_URL, which is fixed when the web app is built.
// Also read by next.config.ts, for the Content Security Policy and the proxy.

const HOST = /^([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/;

/**
 * The external server's HTTP and WebSocket origins; undefined if none is configured. Throws on
 * anything but a bare server address, as it goes into a security header.
 */
export function backend(configured: string | undefined) {
  const value = configured?.trim();
  if (!value) return undefined;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const secure = url?.protocol === "https:" || url?.protocol === "wss:";
  if (
    !url ||
    !(secure || url.protocol === "http:" || url.protocol === "ws:") ||
    !HOST.test(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "NEXT_PUBLIC_BRIDGE_SERVER_URL must be a server address only, like https://name.onrender.com",
    );
  const s = secure ? "s" : "";
  return { http: `http${s}://${url.host}`, ws: `ws${s}://${url.host}` };
}

/** The room number: how the Cloudflare server finds the session a code or resume token belongs to
 *  (docs/API_CONTRACTS.md). The Rust server ignores it, and its tokens have none. */
export function roomQuery(secret: { code: string } | { resumeToken: string }): string {
  if ("code" in secret) return `?room=${secret.code.slice(0, 3)}`;
  const room = /^([0-9A-Z]{3})\./.exec(secret.resumeToken)?.[1];
  return room ? `?room=${room}` : "";
}

export function websocketUrl(path: "/ws", query = ""): string {
  // Spelled out in full so that Next.js can inline it into the browser bundle.
  const external = backend(process.env.NEXT_PUBLIC_BRIDGE_SERVER_URL);
  if (external) return `${external.ws}${path}${query}`;
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}${query}`;
}
