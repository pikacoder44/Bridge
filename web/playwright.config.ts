import { defineConfig } from "@playwright/test";

// Runs against the production build: `pnpm build` first.
//   BRIDGE_E2E_PEER=firefox  uses another browser as the second device
//   BRIDGE_E2E_BACKEND=worker  uses the Cloudflare server instead of the Rust one
//   BRIDGE_E2E_URL=http://…  tests a running instance instead of starting one
//   BRIDGE_E2E_RELAY=1       also tests the TURN relay, which must be running (docs/TESTING.md)
const url = process.env.BRIDGE_E2E_URL;

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  use: { baseURL: url ?? "http://localhost:3000", trace: "retain-on-failure" },
  webServer: url
    ? undefined
    : {
        command: `node ../scripts/run.mjs --start${
          process.env.BRIDGE_E2E_BACKEND === "worker" ? " --worker" : ""
        }`,
        // The radar tests need discovery, which a plain production start leaves off.
        env: { BRIDGE_DISCOVERY: process.env.BRIDGE_DISCOVERY || "server" },
        url: "http://localhost:3000/health",
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
      },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
