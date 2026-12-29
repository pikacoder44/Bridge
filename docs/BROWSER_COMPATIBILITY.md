# Browser compatibility

Last pass: 2026-12-29, Linux (Arch), Playwright 1.66.1, against the production build.
**Nothing has been tested on a physical phone, tablet, Mac or Windows PC.**

## What each kind of evidence means

| Kind | Meaning | Does not show |
| --- | --- | --- |
| Automated | A real engine ran Bridge on this Linux machine | How the branded browser or another system behaves |
| Emulated | That engine with a device's viewport, user agent and touch flag | Backgrounding, memory limits, keyboard, safe areas, system dialogs, radios |
| Static | Code read against documented browser support | That it works |

## Matrix

| Browser | Automated | Emulated | Physical device |
| --- | --- | --- | --- |
| Chrome, Linux | Pairing, files both ways, text | - | Not tested |
| Chrome, Windows and macOS | Not tested | - | Not tested |
| Edge | Not tested (same engine as Chrome) | - | Not tested |
| Firefox | Playwright Firefox on Linux: with Chromium and with WebKit | - | Not tested |
| Safari, macOS | Playwright WebKit 27.2 on Linux only, which is not Safari | Desktop Safari | Not tested |
| Safari, iPhone and iPad | No | iPhone 15, iPhone SE, iPad (gen 7), on Linux WebKit | Not tested |
| Chrome, Android | No | Pixel 7, on desktop Chromium | Not tested |
| Firefox on Android, Samsung Internet, iOS Chrome and Firefox | No | No | Not tested |

## Automated results

`web/e2e/compat.spec.ts`, 20 tests. Without the WebKit launcher described below, 11 pass and the 9
WebKit tests are skipped.

| Served as | Result |
| --- | --- |
| `http://localhost:3000` | 20 of 20 |
| `https://localhost:8443` (the local HTTPS front) | 20 of 20 |
| `https://<LAN address>:8443` | 5 of 5 engine pairs |
| `http://<LAN address>:3000` (not a secure context), local STUN, no capture permission | 20 of 20 |

- **Engine pairs**, 12 MB each way byte for byte, text each way, blocks reaching IndexedDB on both
  sides, equal safety codes: WebKit/Chromium, Chromium/WebKit, Firefox/WebKit, Chromium/Firefox,
  WebKit/WebKit.
- **WebKit receiving from Chromium:** an empty file, a non-ASCII name, a HEIC file with no type and
  two files with the same name through "Accept all"; a file over 1 GiB is refused with a reason; a
  reload mid-transfer resumes from the stored blocks; after the database connection is closed, the
  next file still reaches IndexedDB.
- **Layout** at 320, 375, 414, 768, 1024 and 1280 px (Chromium as Pixel 7, WebKit as iPhone SE):
  start, wrong code, code shown, offers with a very long name and link, received files, History,
  Settings and Help. No element sticks out sideways. Every button, field, link outside running text,
  summary and radio label is at least 44 by 44 px.
- **Missing APIs**, on both devices, with files and text both ways and both copy buttons (Chromium):

| Removed | Result |
| --- | --- |
| `showSaveFilePicker` | Works; files become downloads |
| `navigator.wakeLock` | Works |
| `navigator.clipboard` | Works; copying uses `execCommand` |
| `crypto.subtle`, `crypto.randomUUID` | Works, safety code included |
| `indexedDB` absent, or `open` throws | Works; files are held in memory |
| `localStorage` and `sessionStorage` throw | Works; nothing survives a reload |
| All of the above together | Works in Chromium, Firefox and WebKit |

Downloads were collected by Playwright, so no browser download prompt or blocker was exercised.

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

## Local HTTPS

With `node scripts/run.mjs --start --https` and certificate errors ignored by the test, Chromium,
Firefox and WebKit all loaded the page, opened `wss://`, showed equal safety codes and transferred
files. A 270 MiB file streamed to disk in Chromium over `https://localhost:8443` (the save dialog is
a stub).

This does **not** show what happens when a person taps through the certificate warning. Ignoring
errors covers the WebSocket too; an accepted warning on iOS may not.

## Running WebKit on an unsupported Linux

`pnpm exec playwright install webkit` succeeds, but WebKit does not start on Arch: the Ubuntu 24.04
build wants libraries such as `libicu74` and `libxml2.so.2`. For this pass they were taken from the
official Ubuntu archive (SHA-256 checked), unpacked in a temporary folder without root, and added to
`LD_LIBRARY_PATH` by a copy of the `minibrowser-wpe/MiniBrowser` wrapper. Point
`BRIDGE_E2E_WEBKIT_EXEC` at such a wrapper and set
`PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1`. On Ubuntu, `playwright install-deps` replaces all
of this. The temporary folder is not kept.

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

## Risks that need a real device

1. **Finding each other from iOS.** See above. Also not tested: the iOS "local network" permission
   prompt, if one appears.
2. **Backgrounding.** iOS suspends the page and its connections. Bridge reconnects on
   `visibilitychange` and resumes from stored blocks; neither has run under real suspension.
   `beforeunload` does not fire on iOS, so closing the tab gives no warning.
3. **Memory.** Without a save dialog a file up to 1 GiB is accepted (`web/lib/sink.ts:20`).
   Finishing it reads every block back and builds one Blob while IndexedDB still holds a copy. iOS
   may kill the tab well below 1 GiB. Measure on an iPhone and lower the limit there if needed.
4. **Several downloads at once.** "Accept all" starts one programmatic download per file
   (`download()` in `web/lib/session.ts`). iOS Safari and Android Chrome may ask, or keep only one.
   "Save again" on each row is the way out.
5. **Home-screen app.** The page declares itself installable (`web/app/layout.tsx`,
   `web/app/manifest.ts`). Downloads in an iOS standalone web app have historically behaved
   differently from Safari.
6. **Touch and keyboard.** The photo picker, HEIC conversion, on-screen keyboard over the bottom
   sheet and notch insets cannot be emulated.

## Open defect

**A relayed connection can be labelled "Connected directly".** Reproduced with a Chromium page free
to choose its route and a WebKit page forced to relay: in 7 of 10 pairings the Chromium page said
"Connected directly" and "go directly between the two devices", while its selected pair's remote
candidate was `relay`. With Chromium on both sides, 0 of 10. `#inspect` (`web/lib/session.ts:668`)
reads the route once, when the channel opens; the other side's candidate is then still `prflx`, not
yet known to be a relay. Smallest fix, not tried: when the remote candidate is `prflx`, inspect once
more a couple of seconds later.
