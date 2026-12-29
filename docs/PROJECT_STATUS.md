# Project status (2026-12-29, after interface refinement)

The owner reports that physical testing on Linux desktop and iPhone Safari passed for the MVP:
both connect and the tested transfers work. That was before the interface changes below, which have
not been run on a physical device. Which iOS features were exercised is not recorded.

## Radar and trusted devices (2026-12-29)

Added on top of the state below; contract and limits in
[DISCOVERY_AND_TRUST.md](DISCOVERY_AND_TRUST.md), threats in [SECURITY.md](SECURITY.md).
Localhost: 69 browser tests passed, 1 failed, 3 skipped (run separately and passing with the relay
and the restart). Web unit tests 143, Rust tests pass. Not run: radar in `network` mode, the HTTPS
front, plain-HTTP LAN, any physical device.

**Fixed (2026-12-29):** after an ICE restart started by Chromium towards Firefox, the data channel
could stop delivering although both said connected. Chromium moved its sends to the new candidate
pair and nothing there was answered; raw WebRTC pages did not reproduce it, so why the two
disagree is unknown. Bridge no longer restarts ICE: a failed or interrupted connection is replaced
by a new one, and transfers resume. Before: 7 of 24 forced restarts failed. After: 50 of 50 forced
replacements passed. A channel that goes silent with no change of connection state would still not
be noticed.

## Recovery findings

An earlier session had installed the toolchain (Rust through rustup, pnpm packages, Playwright) and
built a working two-device version with 17 web and 13 Rust tests passing. Only its last browser-test
run was interrupted. Nothing was broken or reinstalled; the code was extended. There is no git
repository.

## Verified by automated tests (production build, this machine)

| Run | Passed | Skipped |
| --- | --- | --- |
| All browser specs, localhost, Linux WebKit included | 40 | 3 |
| `bridge.spec`, Firefox as second device | 19 | 3 |
| `bridge.spec`, plain HTTP on the LAN address | 18 | 4 |
| All browser specs with the TURN relay (*) | 42 | 1 |
| Server killed and restarted (*) | 1 | 0 |
| HTTPS front: `bridge.spec`, then `compat.spec` (*) | 19 and 21 | 3 and 0 |
| Web unit tests | 81 | 0 |
| Rust tests | 39 | 0 |

(*) Run before a last focus fix in `components/incoming.tsx`. Localhost skips are the relay and
restart tests, run separately; plain HTTP also skips streaming to disk, which needs HTTPS.

Not passing: on plain HTTP over the LAN, every Linux WebKit test in `compat.spec` stops at
"Connecting" (known: Avahi is off here). One Firefox run in five had two pairings stick at
"Connecting" while the machine was heavily loaded; the cause is not established. Run the two spec
files separately against the HTTPS front, or its per-address pairing limit fails them.

Covered: pairing, up to 3 browser devices, files both ways byte for byte, 270 MiB to disk and to
browser storage, resume after reload and dropped connection, text and links, history, TURN over UDP
and TCP, server restart, Chromium, Firefox and Linux WebKit, phone and tablet emulation.

## Interface refinement

- Incoming files arrive in a reversed-colour card that stays on screen, with an optional chime
  (on by default, per browser). Accept is disabled for 0.4 s after it appears.
- The Bridge name leads home and asks before ending a session.
- Files, texts and links have separate tinted surfaces and icons; motion respects reduced motion.
- The card moves into an open History, Settings, Help or leave panel. Texts and links chime too.
- Known: iPhone's silent switch mutes the chime. A request already chimed does not chime again if
  it has to be answered a second time after repeated failures.

## Hardened overnight

- Stored partials belong to the member that sent them; hostile frames, texts, offers and acks are
  bounded or ignored.
- Never-joined sessions end after 30 minutes; invites are rate limited; per-address limits work
  behind the HTTPS front, which overwrites `X-Forwarded-For`.
- TURN: Coturn 4.13.1, private and IPv6-disguised ranges denied, no TCP relaying, optional TLS.
- Safety code works on plain HTTP, with a warning. A relayed link is no longer labelled direct.

## Implemented, not fully verified

- Connection replacement, network change and visibility recovery: unit tests with a fake connection and an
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

The new interface on iPhone: the card while scrolling and with the address bar collapsing, the
chime after a tap and after returning to the tab, the leave dialog, the home indicator spacing.
iPad. Still unrecorded: `wss` with the self-signed certificate, backgrounding and resume, memory
near 1 GiB, several downloads at once, home-screen app, real Android and Edge.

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
