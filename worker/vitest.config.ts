import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The tests run inside workerd, against real Durable Objects with real SQLite storage.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          BRIDGE_ALLOWED_ORIGINS: "https://bridge.test, http://localhost:3000/",
          BRIDGE_TRUST_PROXY: "true",
          BRIDGE_DISCOVERY: "server",
          BRIDGE_TURN_SECRET: "",
        },
      },
    }),
  ],
  test: { testTimeout: 15_000 },
});
