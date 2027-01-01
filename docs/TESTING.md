# Development

## Commands

| Command | Does |
| --- | --- |
| `pnpm dev` | Both servers, at http://localhost:3000 |
| `pnpm dev:lan` | The same, reachable from your network. Prints the addresses |
| `pnpm check` | Format, lint, types and unit tests for both halves |
| `pnpm check:web`, `pnpm check:server` | One half; safe to run at the same time |
| `pnpm dev:worker`, `pnpm start:worker` | Like `dev` and `start` with the Cloudflare server in place of the Rust one, in Cloudflare's own runtime. No account needed |
| `pnpm check:worker` | Format, types and tests of `worker/` |
| `pnpm test:scripts` | Tests of `scripts/probe-limits.mjs` against a stand-in server that misbehaves. Part of `check:web` |
| `pnpm build`, then `pnpm start` | Production build |
| `pnpm e2e` | Browser tests against the production build. Run `pnpm build` first |
| `pnpm e2e:firefox` | The same with Firefox as the second device. First: `pnpm --dir web exec playwright install firefox` |

Copy `.env.example` to `.env` to change settings. `scripts/run.mjs` loads it.

If a phone cannot open the LAN address, check that the computer's firewall allows port 3000 and
that the Wi-Fi does not isolate its clients.

## Browser tests

`web/e2e/bridge.spec.ts` gives every device its own browser process and compares SHA-256 digests of
what arrives. To test a running build instead of starting one:

```sh
cd web
BRIDGE_E2E_URL=http://localhost:3000 pnpm exec playwright test
```

`BRIDGE_E2E_URL` also takes a LAN address (`pnpm build && node scripts/run.mjs --start --lan`) or
the HTTPS front (`pnpm start:https`, then `https://<address>:8443`; its certificate is accepted by
the tests).

| Variable | Effect |
| --- | --- |
| `BRIDGE_E2E_BACKEND=worker` | The Cloudflare server in place of the Rust one |
| `BRIDGE_E2E_PEER=firefox` | In `bridge.spec.ts`, every device except the first is Firefox |
| `BRIDGE_E2E_CHANNEL=chrome` or `msedge` | An installed Chrome or Edge in place of the bundled Chromium |
| `BRIDGE_E2E_RELAY=1` | Adds the relay tests; `compat.spec.ts` pairs use the relay only. Coturn must run |
| `BRIDGE_E2E_RESTART=1` | Adds the server restart test, see below |
| `BRIDGE_E2E_WEBKIT_EXEC` | Launcher for WebKit, see below |

- Interrupted transfers are not timed. A script in the page holds file frames back from a chosen
  offset, so the transfer stops at an exact byte. It then reloads a page or closes the peer
  connection, and counts the offset and bytes sent after the resume.
- From Chromium to Firefox a transfer sometimes almost stops after the first 1 to 3 MB, for up to
  about 4 s, then runs at full speed again. Measured on Windows 10, 2026-12-31: in 2 of 26 transfers
  with Bridge, and in at least 4 of 94 over a bare data channel with the same 8 MiB in flight and no
  Bridge code. With 1 MiB in flight none of 94 did, too few to be sure that it helps. The tests that
  interrupt a transfer therefore wait up to 20 s for its first part. Why the browsers do it is not
  known.
- The network drop is emulated: the browser goes offline and the test closes that page's socket and
  peer connection. No real network interface changes.
- Two large-file tests send 270 MiB. One receives into IndexedDB and downloads, on any page. The
  other streams to a stubbed save dialog that writes to private storage, on HTTPS or localhost only.
  The real dialog is not tested, nor is interrupting a transfer to disk.
- They write hundreds of megabytes under the output folder and `/tmp`. If `/tmp` is in memory and
  nearly full, downloads fail with "canceled" or "no space".
- A page says "Connected directly" only when both addresses are of a known kind. Between Chromium
  and Firefox it says "Connected".
- Behind the HTTPS front, rate limits are per address: 30 create, join or resume attempts at once,
  then one every two seconds. Wait a minute between full runs.
- A device that vanishes without unloading (crash, lost network) still shows as connected for about
  5 seconds in Chromium, until its connection checks go unanswered.

### Server restart

The test starts and kills the Rust server itself, so run it alone, with only the web app running and
port 8080 free:

```sh
pnpm build
cd web && pnpm start &
BRIDGE_E2E_URL=http://localhost:3000 BRIDGE_E2E_RESTART=1 pnpm exec playwright test -g restarted
```

With `BRIDGE_E2E_BACKEND=worker` the same command starts and kills `wrangler dev` instead. There the
session must survive: both devices resume, and another can join.

## Cloudflare server

`worker/test` runs inside workerd, the runtime Cloudflare uses, with real Durable Objects, SQLite
storage, alarms and WebSockets. Nothing there is a stand-in, except where a daily limit has to run out.
Hibernation is real too: the tests evict an object while its sockets stay open, or cut them as a
deployment does.

What only the real service can show: that the edge names visitors truthfully, CPU time, how the daily
limits behave, and when an object really goes to sleep. See
[PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md#before-opening-it-to-the-public).

On Windows, `cargo` needs the Visual Studio C++ build tools; `worker/` does not.

## Continuous integration

`.github/workflows/ci.yml` runs on GitHub's Ubuntu 24.04 machines for pull requests, `main` and
`ci/**` branches. It deploys nothing and needs no secrets.

| Job | Runs |
| --- | --- |
| Web checks | Format, lint, types, unit tests with coverage thresholds (`web/lib` only), build |
| Rust checks | Format, Clippy, tests, with the lockfile enforced |
| Worker checks | Format, types, tests |
| Chromium suite, Firefox suite | Every browser test, without and with `BRIDGE_E2E_PEER=firefox` |
| WebKit tests | Every test with WebKit in it, on its own |
| WebKit trust test, 20 times | "webkit trusts chromium: one way" |
| Server restart test | See above |
| The same on the Worker | The browser suites, WebKit tests and restart test with `BRIDGE_E2E_BACKEND=worker` |

The relay tests are skipped: they need Coturn. A failed browser job keeps its Playwright report, with
traces, for 7 days on the run's page.

## TURN relay

Devices on one network do not need it. To run Coturn locally, set these in `.env`, with your LAN
address:

```sh
BRIDGE_TURN_URLS=turn:192.168.1.10:3478?transport=udp
BRIDGE_TURN_SECRET=<openssl rand -hex 32>
BRIDGE_TURN_ALLOW_IP=192.168.1.10
```

Then:

```sh
docker compose --env-file .env up -d
pnpm build && BRIDGE_E2E_RELAY=1 pnpm e2e -g relay   # with the same variables set
```

The server needs the same variables; `pnpm start` reads them from `.env`. The tests force both
browsers through the relay. Stop it with `docker compose --env-file .env down`.

## Deployment

See [PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md). On a machine of your own instead: run the
Rust binary and `next start` behind an HTTPS reverse proxy. Route `/ws` straight to Rust
and the rest to Next.js. Follow the checklist in [SECURITY.md](SECURITY.md).

## WebKit

`e2e/compat.spec.ts` covers device emulation, missing-API fallbacks and WebKit pairs. WebKit and
Firefox tests skip when those browsers are not installed, except on CI, where they fail. Where Playwright's WebKit cannot start
(this Arch-based machine lacks its Ubuntu libraries), point `BRIDGE_E2E_WEBKIT_EXEC` at a launcher
that provides them and set `PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1`.

Playwright's WebKit for Windows has no `RTCPeerConnection`: there, every test that connects a WebKit
device fails at pairing instead of skipping. Run those on Linux.

`e2e/radar-trust.spec.ts` waits for Bridge to start after each launch and browser restart, and after
the reloads in the "one way" tests. The sign is a filled "Device name": the server sends it empty and
the app fills it in when it starts. That wait alone may take 20 s, because WebKit once needed 8 s on a
busy disk. If Bridge never starts, the test fails with "Bridge has started"; every other wait keeps its
own limit. With the start held back 8 s in WebKit, a 5 s wait failed and the 20 s one passed; with the
start blocked, the 20 s one failed. This tolerates a slow start and does not explain it. Results are in
[BROWSER_COMPATIBILITY.md](BROWSER_COMPATIBILITY.md).

On Windows, keep Playwright's `--output` folder path short. The trust tests put browser profiles in it,
and past 260 characters Chromium cannot open IndexedDB, which looks like lost trust.

On a plain-HTTP LAN address the disk-streaming test is skipped: browsers withhold that API there.
The safety code is still shown, with a warning. WebKit pairs cannot connect there without the relay
or Avahi: the tests expose its address through the microphone permission, which needs HTTPS or
localhost.
