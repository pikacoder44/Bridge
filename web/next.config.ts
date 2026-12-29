import type { NextConfig } from "next";

const dev = process.env.NODE_ENV === "development";

// Next.js inlines its bootstrap scripts, hence 'unsafe-inline'; its dev overlay needs eval.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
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
  // Same-origin signalling: the browser only ever talks to this host. Baked in at build time.
  async rewrites() {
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
