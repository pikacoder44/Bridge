// Runs the Rust server and Next.js together; stopping either stops both.
//   node scripts/run.mjs           development
//   node scripts/run.mjs --lan     development, reachable from devices on your network
//   node scripts/run.mjs --start   production build (run `pnpm build` first)
//   node scripts/run.mjs --https   behind Caddy with a self-signed certificate (needs Docker), for
//                                  localhost and your network; add --start for the production build
//   --worker with any of these but --https: the Cloudflare server, run locally by Wrangler, in
//                                  place of the Rust one. Needs no account.
// The radar (BRIDGE_DISCOVERY) is on for development, --lan and --https, off for --start alone.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.dirname(import.meta.dirname);
const lan = process.argv.includes("--lan");
const start = process.argv.includes("--start");
const https = process.argv.includes("--https");
const worker = process.argv.includes("--worker");
if (worker && https) throw new Error("--worker cannot be used with --https.");

const envFile = path.join(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const port = process.env.PORT || "3000";
// PORT is the web app's here. Without this the Rust server would take it too, on every interface.
process.env.BRIDGE_BIND ||= "127.0.0.1:8080";

const addresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((a) => a.family === "IPv4" && !a.internal)
  .map((a) => a.address);

const httpsPort = process.env.BRIDGE_HTTPS_PORT || "8443";
let wsPort;

if (https) {
  // Caddy is the only way in: Rust and Next listen on loopback, so only Caddy can name a client.
  wsPort = process.env.BRIDGE_BIND.split(":").at(-1);
  process.env.BRIDGE_BIND = `127.0.0.1:${wsPort}`;
  process.env.BRIDGE_TRUST_PROXY = "true";
  process.env.BRIDGE_LAN_HOSTS = addresses.join(",");
  const hosts = ["localhost", ...addresses];
  process.env.BRIDGE_ALLOWED_ORIGINS = [
    process.env.BRIDGE_ALLOWED_ORIGINS,
    ...hosts.map((host) => `https://${host}:${httpsPort}`),
  ]
    .filter(Boolean)
    .join(",");
  console.log("Open one of these on both devices (Docker and VPN addresses will not work):");
  for (const host of hosts) console.log(`  https://${host}:${httpsPort}`);
  console.log(
    [
      "",
      "The certificate is self-signed, so each browser warns once. On a phone, check the address",
      'is one of those above, then choose "Advanced" and "Proceed" (Android) or "Show Details"',
      'and "visit this website" (iPhone, iPad). On iPhone and iPad the page may then load while',
      "the connection to the server is still refused: accepting the warning does not always cover",
      "WebSockets. This has not been tested on a real iOS device.",
      "",
    ].join("\n"),
  );
} else if (lan) {
  process.env.BRIDGE_LAN_HOSTS = addresses.join(",");
  process.env.BRIDGE_ALLOWED_ORIGINS = [
    process.env.BRIDGE_ALLOWED_ORIGINS,
    ...["localhost", ...addresses].map((host) => `http://${host}:${port}`),
  ]
    .filter(Boolean)
    .join(",");
  console.log("Open one of these on both devices (Docker and VPN addresses will not work):");
  for (const address of addresses) console.log(`  http://${address}:${port}`);
} else {
  process.env.BRIDGE_ALLOWED_ORIGINS ||= `http://localhost:${port}`;
}

// Behind Caddy visitors can be told apart by network; otherwise the server is taken to be private.
if (https) process.env.BRIDGE_DISCOVERY ||= "network";
else if (lan || !start) process.env.BRIDGE_DISCOVERY ||= "server";

const env = {
  ...process.env,
  PATH: [process.env.PATH, path.join(os.homedir(), ".cargo", "bin")].join(path.delimiter),
};
const next = path.join(root, "web/node_modules/next/dist/bin/next");

/** The Cloudflare server in workerd, its real runtime. */
function startWorker() {
  const split = process.env.BRIDGE_BIND.lastIndexOf(":");
  const settings = {
    BRIDGE_ALLOWED_ORIGINS: process.env.BRIDGE_ALLOWED_ORIGINS,
    BRIDGE_DISCOVERY: process.env.BRIDGE_DISCOVERY || "off",
    // Next.js passes on whatever address a visitor claims, so none is believed here.
    BRIDGE_TRUST_PROXY: "false",
    BRIDGE_STUN_URLS: process.env.BRIDGE_STUN_URLS ?? "",
    BRIDGE_TURN_URLS: process.env.BRIDGE_TURN_URLS ?? "",
    BRIDGE_TURN_SECRET: process.env.BRIDGE_TURN_SECRET ?? "",
  };
  return spawn(
    process.execPath,
    [
      path.join(root, "worker/node_modules/wrangler/bin/wrangler.js"),
      "dev",
      ...["--ip", process.env.BRIDGE_BIND.slice(0, split)],
      ...["--port", process.env.BRIDGE_BIND.slice(split + 1)],
      "--show-interactive-dev-session=false",
      ...Object.entries(settings).flatMap(([key, value]) => ["--var", `${key}:${value}`]),
    ],
    { cwd: path.join(root, "worker"), env, stdio: "inherit" },
  );
}

const children = [
  worker
    ? startWorker()
    : spawn("cargo", ["run", ...(start ? ["--release"] : [])], {
        cwd: path.join(root, "server"),
        env,
        stdio: "inherit",
      }),
  spawn(
    process.execPath,
    [next, start ? "start" : "dev", "-p", port, "-H", lan && !https ? "0.0.0.0" : "127.0.0.1"],
    { cwd: path.join(root, "web"), env, stdio: "inherit" },
  ),
];

const caddy = `bridge-caddy-${process.pid}`;
if (https) {
  const sites = ["localhost", ...addresses].map((host) => `https://${host}:${httpsPort}`);
  const settings = {
    BRIDGE_HTTPS_SITES: sites.join(", "),
    BRIDGE_HTTPS_BIND: ["127.0.0.1", "[::1]", ...addresses].join(" "),
    BRIDGE_WS_UPSTREAM: `127.0.0.1:${wsPort}`,
    BRIDGE_WEB_UPSTREAM: `127.0.0.1:${port}`,
  };
  children.push(
    spawn(
      "docker",
      [
        ...["run", "--rm", "--name", caddy, "--network", "host"],
        ...["-v", `${path.join(root, "deploy/Caddyfile")}:/etc/caddy/Caddyfile:ro`],
        // Keeps the certificate between runs, so devices are not asked to accept a new one.
        ...["-v", "bridge-caddy-data:/data"],
        ...Object.entries(settings).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        "caddy:2",
      ],
      { stdio: "inherit" },
    ),
  );
}

const stop = () => children.forEach((child) => child.kill());
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
for (const child of children) {
  child.on("error", (error) => console.error(error.message));
  child.on("close", (code) => {
    process.exitCode ??= code ?? 1;
    stop();
  });
}
