# Browser compatibility

Last full pass: 2026-12-29, one machine (Arch Linux, kernel 7.4), Playwright, against the production
build. A partial pass followed on 2026-12-31 on one Windows 10 PC, see "Windows 10" below.
**Nothing has been tested by hand, or on a physical phone, tablet or Mac.** Bridge is not shown to be
compatible with any platform other than desktop Linux and, for Playwright's Chromium and Firefox,
Windows 10.

## Classes

| Class | Meaning |
| --- | --- |
| 1 Physical | A person used it on the real device |
| 2 Automated | The named browser or engine ran Bridge in tests on this machine |
| 3 Emulated | Another system's engine stand-in with that device's viewport, user agent and touch flag |
| 4 Unverified | Expected to work from documentation and code. Not run |
| 5 Limited | Known not to work, or not fully |

Emulation shows layout and page logic. It does not show radios, firewalls, backgrounding, memory
limits, the on-screen keyboard, notches, permission prompts or download prompts.

## Matrix

No cell is class 1.

| Platform | Chrome | Edge | Firefox | Safari | Other |
| --- | --- | --- | --- | --- | --- |
| Linux | **2** Google Chrome 159 and Chromium, headless | 4 | **2** Playwright's build, not the distribution's | n/a (Playwright WebKit: 2) | |
| Windows 10 | **2** Playwright's headless Chromium, not Google Chrome | 4 | **2** Playwright's build | n/a (Playwright WebKit: 5, no WebRTC) | |
| Windows 11 | 4 | 4 | 4 | n/a | |
| macOS | 4 | 4 | 4 | 3 (Linux WebKit) | |
| iOS | 4 (WebKit) | 4 (WebKit) | 4 (WebKit) | 3 (Linux WebKit, iPhone 15 and SE) | In-app browsers 4 |
| iPadOS | 4 (WebKit) | 4 (WebKit) | 4 (WebKit) | 3 (Linux WebKit, iPad gen 7) | |
| Android | 3 (desktop Chromium, Pixel 7) | 4 | 4 | n/a | Samsung Internet 4 |

A shared engine is not evidence: Edge, Samsung Internet and the iOS browsers are all class 4.

Class 5, any platform:

- Versions below the build floor (Safari and iOS 16.4, Chrome and Edge 111, Firefox 128). The page
  gives no "unsupported browser" message.
- Without a save dialog (Safari, Firefox, iOS, probably Android) a file over 1 GiB is refused.
- Two WebKit-on-Linux devices cannot find each other without Avahi, STUN or TURN (below).

## Test evidence

All on the one Linux machine, except the two dated sections below. "Full" is every browser test with Linux
WebKit; the three skipped are the relay and restart tests, which have their own rows.

| Run | Passed | Failed | Skipped |
| --- | --- | --- | --- |
| Full, bundled Chromium 1st device | 82 | 0 | 3 |
| Full, Google Chrome 159 as every Chromium device | 82 | 0 | 3 |
| Firefox as the second device (`bridge.spec.ts`) | 22 | 0 | 3 |
| HTTPS front, `https://localhost:8443` (`compat.spec.ts`) | 24 | 0 | 0 |
| HTTPS front on a non-loopback local address: engine pairs and leave-and-return | 8 | 0 | 0 |
| Plain HTTP on a non-localhost address, without WebKit, first run | 61 | 1 | 4 |
| Its one failing test afterwards, 16 runs per engine pair | 48 | 0 | 0 |
| TURN relay (`bridge.spec.ts`, `compat.spec.ts`) | 48 | 0 | 1 |
| Server restart | 1 | 0 | 0 |

The non-loopback address was the Docker bridge of this machine, so no other device was involved.

**Intermittent under load.** In earlier runs of this pass four tests failed once each. One was a race
in a test helper (Firefox throws on reading a closed connection's description). The others were
waits of 5 to 30 s that a busy machine overran while the transfer was still progressing; two of
those waits were lengthened, and all four then passed in repeats.

**WebKit startup.** "webkit trusts chromium: one way" failed once in a full Firefox run on the Linux
machine: WebKit loaded the scripts in about 0.1 s, but Bridge took about 8 s to start while the disk
was busy, and the test allowed 5 s. Unchanged, it then passed 16 of 16 on its own. The trust tests now
wait up to 20 s for Bridge to start ([TESTING.md](TESTING.md)). It has since passed 20 of 20 on GitHub's
Linux machines, where the slow start was not provoked. Why WebKit starts slowly on a busy disk is not
established.

### GitHub Actions, Ubuntu 24.04, 2026-12-31

The [first run](https://github.com/pikacoder44/Bridge/actions/runs/52990195145), with Playwright's
Chromium, Firefox and WebKit. Later runs are on the repository's Actions page.

| Run | Passed | Failed | Skipped |
| --- | --- | --- | --- |
| Full, bundled Chromium | 82 | 0 | 3 |
| Full, Firefox as the second device in `bridge.spec.ts` | 81 | 1 | 3 |
| Every test with WebKit in it | 19 | 0 | 0 |
| "webkit trusts chromium: one way", 20 repeats | 20 | 0 | 0 |
| Server restart | 1 | 0 | 0 |

The failure was the sound test in Firefox: no note was played. These machines have no audio output, so
CI has given them a silent one since.

### Windows 10, 2026-12-31

Chromium 161, Firefox 162 and WebKit 27.2 as shipped by Playwright, on localhost, 4 workers.

| Run | Passed | Failed | Skipped |
| --- | --- | --- | --- |
| Full, bundled Chromium | 61 | 21 | 3 |
| Full, Firefox as the second device in `bridge.spec.ts` | 55 | 27 | 3 |
| The failures without WebKit (2 and 8) afterwards, one at a time | 10 | 0 | 0 |
| "webkit trusts chromium: one way", 20 repeats | 0 | 20 | 0 |

- **19 failures in each full run, and all 20 repeats, are WebKit.** Playwright's WebKit for Windows has
  no `RTCPeerConnection`, so it cannot connect to anything. This says nothing about Safari.
- The other failures were time limits overrun while the machine was busy.
- In all 20 repeats Bridge started in WebKit within the limit, and the test stopped at pairing. The
  trust steps were therefore **not** tested with WebKit here.
- Apart from the tests, WebKit opened, reloaded and restarted Bridge 20 times each. It was ready within
  1.2 s every time, so the slow start did not occur on this machine.

Transfer speed, 40 MB over plain HTTP, both browsers on this machine, two runs: Chromium to Chromium
10 to 12 MB/s, Chromium to Firefox 5 to 7, Firefox to Chromium 17 to 18, Firefox to Firefox 15 to 16.
This says nothing about Wi-Fi.

Downloads were collected by Playwright: no browser download prompt or blocker appeared. Save dialogs
cannot be driven, so streaming to disk uses a stub.

What the tests cover, per engine pair or engine:

- Pairing, files both ways compared byte for byte, text and links, safety codes, resume after reload
  and after a dropped or silent connection, trusted devices, radar.
- Empty, non-ASCII, HEIC and same-named files received by WebKit.
- Leaving the page and coming back (Chromium, Firefox, WebKit). A real suspension is not this.
- Layout from 320 to 1280 px, 44 px targets, no field small enough to make iOS zoom on focus.
- Running without `showSaveFilePicker`, wake lock, clipboard, `crypto.subtle`, IndexedDB or storage.

## By topic

| Topic | State | Evidence |
| --- | --- | --- |
| WebRTC and ICE | Direct and relayed links work here. Real networks with multicast blocked will likely need STUN or TURN | Automated; one machine, no real network change |
| Connection recovery | A failed link is replaced, never ICE-restarted | Automated, forced drops |
| WebSocket | `ws` on HTTP, `wss` behind the HTTPS front; server pings every 25 s | Automated. A self-signed certificate accepted by hand may still block `wss` on iOS |
| File selection | No `accept` attribute, so iOS should offer Photos, Camera and Files | Static |
| Downloads | Blob URL with `download`, forced to `application/octet-stream` | Automated; iOS behaviour unverified |
| Several downloads | One programmatic download per file. Chrome, Safari and Android may ask or block after the first, above all for trusted devices where nobody clicks. "Save again" recovers | Static, not reproducible headless |
| Large files | 1 MiB blocks in IndexedDB; finishing builds one Blob while the blocks still exist. A phone may kill the tab well below 1 GiB | 270 MiB automated on desktop only |
| IndexedDB | Partial files and the certificate persist | Automated. Safari may delete a site's storage after 7 days without a visit, which would lose trust and the identity (documented WebKit policy, not tested) |
| Backgrounding | Reconnects on return and resumes | Page navigation only; iOS and Android suspension untested |
| Permissions | Bridge asks for none. Sound starts after the first tap; wake lock may be refused | Static |
| Home-screen app | Manifest and Apple tags present. No service worker, so no offline start. On iOS it has its own storage, so expect a separate identity and trusted list from Safari | Static |
| Safe areas and keyboard | `viewport-fit=cover` with `env(safe-area-inset-*)` on the page and sheets; fields are 16 px | Static, plus the field size test |

## Hosting the server

| Host | State |
| --- | --- |
| Linux | 2 |
| Windows, macOS: `pnpm dev`, `dev:lan`, `start` | 4. Expect a firewall prompt |
| Windows, macOS: `--https` | 5, expected: it runs Caddy with `docker --network host`, which Docker Desktop does not expose to the local network the way Linux does. Not tested |
| Windows: `pnpm e2e:firefox` | 5: uses `VAR=value command`, which `cmd` does not accept. Set the variable first |

## Web APIs (static)

Versions are from documented support, not from testing. The floor is set by the build (Next.js 16
and Tailwind 4): **Safari and iOS 16.4, Chrome and Edge 111, Firefox 128.**

| API | Safari and iOS | Firefox | Chrome, Edge | Android Chrome | If missing |
| --- | --- | --- | --- | --- | --- |
| WebRTC data channel, WebSocket | Yes | Yes | Yes | Yes | Bridge cannot work |
| IndexedDB (stores `ArrayBuffer`, not `Blob`) | Yes | Yes | Yes | Yes | Memory only |
| Blob URL with `<a download>` | Yes | Yes | Yes | Yes | - |
| `showSaveFilePicker` | No | No | Desktop | Depends on version, unverified | Download; 1 GiB limit |
| `crypto.subtle` | HTTPS or localhost | Same | Same | Same | Not needed by the app |
| `navigator.clipboard` | HTTPS or localhost | Same | Same | Same | `execCommand` |
| `navigator.wakeLock` | 16.4; home-screen apps 18.4 | 126 | Yes | Yes | Screen may sleep |
| `toSorted`, `dvh`, `env(safe-area-inset-*)` | Yes | Yes | Yes | Yes | - |
| `field-sizing` | Recent only | Recent only | Yes | Yes | Fixed minimum height |

## Why Linux WebKit needs help to connect

Browsers hide local addresses from web pages behind random `name.local` (mDNS) names. Another device
must be able to look the name up, so the browser has to publish it on the network.

**Observed here:**

- WebKit offered only `.local` candidates, and every pair that included it stayed on "Connecting".
- Once the page holds microphone permission (a mock device under Playwright), WebKit offers the LAN
  address instead and connects at once, with nothing else changed.
- `avahi-daemon` is inactive on this machine.
- The WebKit build contains the D-Bus names `org.freedesktop.Avahi` and logs a message for a failed
  mDNS registration.

**From WebKit's source** (`Source/WebKit/NetworkProcess/glib/NetworkMDNSRegisterGLib.cpp`, main
branch, not necessarily the exact build): on Linux the names are published through Avahi.

**Inference:** with no Avahi, the names are never published, so nothing can resolve them. With Avahi
running, Linux WebKit would probably connect unaided. Not tried: starting it needs a system change.

The tests therefore grant the permission to WebKit. Bridge itself never asks for it, so those runs
show the app and the data channel working in WebKit, **not** that two devices can find each other.

## What a real Safari would likely need

Measured in an earlier pass, before radar, trust and connection replacement; not run again.

Every row is Linux WebKit **without** the permission, paired with WebKit and Chromium, on one
machine.

| Server configuration | Observed | Route used |
| --- | --- | --- |
| No STUN, no TURN (the default) | Does not connect | - |
| STUN: local Coturn on the LAN address | Connects | Direct, through the reflexive candidate |
| TURN over UDP: the same Coturn | Connects | Direct (the TURN server also answers with the address) |
| TURN over TCP: the same Coturn | Connects | Relay |
| TURN, relay forced on both sides (UDP and TCP) | All 5 engine pairs pass | Relay |

**Inference for real devices:** Apple's systems publish mDNS names themselves (Bonjour), so iPhone
and Mac will probably connect on an ordinary home network with the default settings. Where multicast
is blocked (guest Wi-Fi, some mesh and office networks), expect to need STUN or TURN:

- STUN helps here because the server is on the LAN and reports the LAN address. A public STUN server
  reports the public address, which connects two devices behind one router only if the router loops
  such traffic back. Not tested.
- TURN works without that, and is the dependable fallback.
- Either way, the other device learns the address the server reports.

To test on Linux without the permission, set `BRIDGE_E2E_NATURAL_ICE=1` and configure STUN. For the
relay, set `BRIDGE_E2E_RELAY=1` with TURN configured (see [TESTING.md](TESTING.md)).

## Needs a physical device

Each of these, on Windows 10, Windows 11, macOS (Safari and Chrome), iPhone, iPad and Android
(Chrome, Firefox, Samsung Internet), with a second real device on the same network:

1. Pair by code, link and QR camera. Note whether it says directly or relay. Repeat on guest Wi-Fi.
2. Send a photo, a video, a PDF and several files at once, each way. Check where they land and what
   the browser asked. Then the same from a trusted device with no tap.
3. Find the largest file that completes: 100 MB, 500 MB, 1 GB.
4. Mid-transfer: lock the screen for 1 minute, switch app for 5 minutes, switch Wi-Fi to mobile data
   and back.
5. Trust a device, close the browser fully, pair again: still "Trusted"? Again after a week.
6. Add to Home Screen: pair, receive a file, reopen.
7. Keyboard open over Send text and over a bottom sheet; landscape with a notch.
8. HTTPS front: accept the certificate warning and confirm it connects (iOS above all).
9. Radar: both visible, invite, accept, decline.

On Windows, macOS or Linux with the browser installed, the automated tests can run against it:
`BRIDGE_E2E_CHANNEL=chrome` or `msedge` before `pnpm e2e`.

## Running WebKit on an unsupported Linux

`pnpm exec playwright install webkit` succeeds, but WebKit does not start on Arch: the Ubuntu 24.04
build wants libraries such as `libicu74` and `libxml2.so.2`. For this pass they were taken from the
official Ubuntu archive (SHA-256 checked), unpacked in a temporary folder without root, and added to
`LD_LIBRARY_PATH` by a copy of the `minibrowser-wpe/MiniBrowser` wrapper. Point
`BRIDGE_E2E_WEBKIT_EXEC` at such a wrapper and set
`PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1`. On Ubuntu, `playwright install-deps` replaces all
of this. The temporary folder is not kept.

