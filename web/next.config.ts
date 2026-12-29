import type { NextConfig } from "next";
import { backend } from "./lib/server-url";

const dev = process.env.NODE_ENV === "development";
const external = backend(process.env.NEXT_PUBLIC_BRIDGE_SERVER_URL);
// Vercel cannot reach a server on its own loopback, and an HTTPS page cannot open ws:.
if (process.env.VERCEL && !external?.ws.startsWith("wss:"))
  throw new Error("Set NEXT_PUBLIC_BRIDGE_SERVER_URL to an https:// address for a Vercel build.");

// Next.js inlines its bootstrap scripts, hence 'unsafe-inline'; its dev overlay needs eval.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  ["connect-src 'self'", external?.http, external?.ws].filter(Boolean).join(" "),
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  allowedDevOrigins: process.env.BRIDGE_LAN_HOSTS?.split(","),
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  // Same-origin signalling, unless an external server is configured, which the browser then
  // calls directly. Baked in at build time.
  async rewrites() {
    if (external) return [];
    const server = process.env.BRIDGE_SERVER_URL || "http://127.0.0.1:8080";
    return ["/ws", "/health"].map((source) => ({
      source,
      destination: `${server}${source}`,
    }));
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
    ];
  },
};

export default nextConfig;
