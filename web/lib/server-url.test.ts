import { afterEach, describe, expect, it, vi } from "vitest";
import { backend, websocketUrl } from "./server-url";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("websocketUrl", () => {
  it.each([
    ["http:", "localhost:3000", "ws://localhost:3000/ws"],
    ["https:", "192.168.1.5:8443", "wss://192.168.1.5:8443/ws"],
  ])("stays on the page's own host over %s", (protocol, host, expected) => {
    vi.stubEnv("NEXT_PUBLIC_BRIDGE_SERVER_URL", "");
    vi.stubGlobal("location", { protocol, host });
    expect(websocketUrl("/ws")).toBe(expected);
  });

  it.each([
    ["https://bridge.onrender.com", "wss://bridge.onrender.com/ws"],
    [" https://bridge.onrender.com/ ", "wss://bridge.onrender.com/ws"],
    // Never downgraded to ws.
    ["wss://bridge.onrender.com", "wss://bridge.onrender.com/ws"],
    ["http://127.0.0.1:10000", "ws://127.0.0.1:10000/ws"],
  ])("goes to the configured server %s", (configured, expected) => {
    vi.stubEnv("NEXT_PUBLIC_BRIDGE_SERVER_URL", configured);
    expect(websocketUrl("/ws")).toBe(expected);
  });

  it.each([
    "bridge.onrender.com",
    "ftp://bridge.onrender.com",
    "https://*.onrender.com",
    "https://a;script-src.example",
    "https://bridge.onrender.com/ws",
    "https://user:secret@bridge.onrender.com",
    "https://bridge.onrender.com?x=1",
  ])("refuses %s", (configured) => {
    expect(() => backend(configured)).toThrow("NEXT_PUBLIC_BRIDGE_SERVER_URL");
  });
});

/** The real next.config.ts, as built with these variables. */
async function built(env: Record<string, string>) {
  for (const name of ["NEXT_PUBLIC_BRIDGE_SERVER_URL", "BRIDGE_SERVER_URL", "VERCEL"])
    vi.stubEnv(name, env[name] ?? "");
  vi.resetModules();
  const { default: config } = await import("../next.config");
  const [{ headers }] = await config.headers!();
  const csp = headers.find((h) => h.key === "Content-Security-Policy")!.value;
  return {
    connect: csp.split("; ").find((d) => d.startsWith("connect-src")),
    rewrites: await config.rewrites!(),
    headers: headers.map((h) => h.key),
  };
}

describe("next.config", () => {
  it("proxies to the local server and allows only itself by default", async () => {
    const config = await built({});
    expect(config.connect).toBe("connect-src 'self'");
    expect(config.rewrites).toEqual([
      { source: "/ws", destination: "http://127.0.0.1:8080/ws" },
      { source: "/health", destination: "http://127.0.0.1:8080/health" },
    ]);
  });

  it("allows exactly the external server, and proxies nothing", async () => {
    const config = await built({
      NEXT_PUBLIC_BRIDGE_SERVER_URL: "https://bridge.onrender.com",
      VERCEL: "1",
    });
    expect(config.connect).toBe(
      "connect-src 'self' https://bridge.onrender.com wss://bridge.onrender.com",
    );
    expect(config.rewrites).toEqual([]);
    expect(config.headers).toEqual([
      "Content-Security-Policy",
      "Referrer-Policy",
      "X-Content-Type-Options",
    ]);
  });

  it.each(["", "http://bridge.onrender.com"])("fails a Vercel build with %j", async (url) => {
    await expect(built({ NEXT_PUBLIC_BRIDGE_SERVER_URL: url, VERCEL: "1" })).rejects.toThrow(
      "Vercel",
    );
  });
});
