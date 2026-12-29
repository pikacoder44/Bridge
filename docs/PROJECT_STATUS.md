# Project status (2026-12-29, after overnight hardening)

## Recovery findings

An earlier session had installed the toolchain (Rust through rustup, pnpm packages, Playwright) and
built a working two-device version with 17 web and 13 Rust tests passing. Only its last browser-test
run was interrupted. Nothing was broken or reinstalled; the code was extended. There is no git
repository.

## Verified by automated tests (final code, this machine)

| Run | Passed | Skipped |
| --- | --- | --- |
| All browser specs, localhost, three times in a row | 34 each | 3 |
| All browser specs with the TURN relay | 36 | 1 |
| Server killed and restarted | 1 | 0 |
| `bridge.spec`, Firefox as second device | 14 | 3 |
| `bridge.spec` over the HTTPS front on the LAN address | 14 | 3 |
| Web unit tests | 80 | 0 |
| Rust tests | 39 | 0 |

Skips are tests that need a different setup, covered by the other rows. Plain-HTTP LAN and the
HTTPS `compat.spec` run were last executed before the final two small fixes in `session.ts`.

Covered: pairing, up to 3 browser devices, files both ways byte for byte, 270 MiB to disk and to
browser storage, resume after reload and dropped connection, text and links, history, TURN over UDP
and TCP, server restart, Chromium, Firefox and Linux WebKit, phone and tablet emulation.

## Hardened overnight

- Stored partials belong to the member that sent them; hostile frames, texts, offers and acks are
  bounded or ignored.
- Never-joined sessions end after 30 minutes; invites are rate limited; per-address limits work
  behind the HTTPS front, which overwrites `X-Forwarded-For`.
- TURN: Coturn 4.13.1, private and IPv6-disguised ranges denied, no TCP relaying, optional TLS.
- Safety code works on plain HTTP, with a warning. A relayed link is no longer labelled direct.

## Implemented, not fully verified

- ICE restart, network change and visibility recovery: unit tests with a fake connection and an
  emulated drop, never a real interface change.
- TURN over TLS: `turnutils_uclient` with a throwaway certificate, no browser.
- Code expiry, grace periods, the 6-member limit: server tests only.
- QR scanning with a camera, drag and drop, wake lock, home-screen install.
- The real save dialog, and resume of a transfer written through it.

## Outstanding

- Without trusted client addresses (`pnpm dev`, `dev:lan`), rate limits are shared and one client
  can fill sessions for 30 minutes at a time.
- Anyone can obtain relay credentials; no bandwidth cap. See SECURITY.md before exposing Coturn,
  including adding your own public address ranges to its deny list.
- History cannot tell same-named devices apart after a reload.
- One file goes to one device; no folders or service worker.

## Needs a physical device

iPhone or iPad Safari: whether it connects on a home network, whether it accepts `wss` with the
self-signed certificate, backgrounding and resume, memory near 1 GiB, several downloads at once,
home-screen app. Also real Android and Edge.

## Needs external infrastructure

A domain with a trusted certificate and a public host for HTTPS; a public TURN server for devices
on different networks. No deployment has been done.

## Limitations

- Devices on different networks need STUN or TURN; none is configured by default.
- Over 1 GiB needs the save dialog (Chrome or Edge on a computer, HTTPS or localhost).
- A reloaded sender must choose the file again. Resume is lost after leaving and pairing again.
- A duplicated tab takes over the session from the original.
- "Clear stored data" during a receive fails that file, after a warning.

Details: [SECURITY.md](SECURITY.md), [BROWSER_COMPATIBILITY.md](BROWSER_COMPATIBILITY.md),
[TESTING.md](TESTING.md), [PRIVACY.md](PRIVACY.md).
