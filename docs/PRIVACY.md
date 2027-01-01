# Privacy

What Bridge does with data, as traced in the code on 2026-12-29. "Server" means the Bridge
signalling server and the web server in front of it.

## Short notice for users

> Files and texts go from your device to the device you choose, encrypted. The Bridge server
> introduces the devices and never receives file contents, file names or texts. It sees your
> network address and your device name while you are connected. The devices you pair with see your
> device name and can learn your network address. This browser keeps your device name, a history of
> file names, and unfinished files. There are no accounts, cookies or analytics.

An operator who adds a STUN or TURN server, or a logging proxy, must add that to the notice.

## Data flows

| Data | Server | STUN / TURN, if configured | Paired devices |
| --- | --- | --- | --- |
| File contents | never | TURN relays it encrypted | the one you send to, after it accepts |
| File name, size, fingerprint (SHA-256 of name, size, modified time, first and last 64 KiB) | never | TURN: encrypted | the one you send to, before it accepts |
| SHA-256 of the whole file | never | TURN: encrypted | the one you send to |
| Texts and links | never | TURN: encrypted | the one you send to, at once, with no accept step |
| Device name (default such as "Chrome on Linux", or what you typed) | memory | no | every member of the session |
| Radar: device name and type, only while "Visible on radar" is on | memory | no | not paired devices: **everyone in the same radar scope** |
| Radar invitation, with the pairing code | memory, passed on | no | the invited device |
| DTLS certificate fingerprint (a lasting identifier of this browser) | inside handshake messages in memory | TURN: in the DTLS handshake, encrypted or not depending on the DTLS version | yes, every member |
| Trusted device list | never | never | never |
| Browser User-Agent | in web page and socket requests; not stored or logged by Bridge | no | only as the default device name |
| IP addresses | the connection itself, and inside handshake messages in memory | yes, from every device, even if the final route is direct | yes, through connection candidates |
| Pairing code | memory | no | every member of the session |
| Resume token | memory | no | no |
| Timing and volume of traffic | signalling only | TURN sees it | yes |

- A browser may hide local addresses behind random `.local` names. That is the browser's choice,
  not something Bridge controls.
- The pairing link carries the code after `#`, so it is not sent in an HTTP request. The page
  removes it from the address bar. The browser's own history may still have recorded the link, and
  "Copy link" puts it on the clipboard. The code works once and lasts 10 minutes.
- A TURN credential is an expiry time plus a random id, valid for 6 hours. Coturn logs to standard
  output in `compose.yml`, so expect client addresses and those ids in its log, which Docker keeps
  while the container exists.
- TURN over TLS (`turns:`, off by default) also encrypts the link to the relay. The relay operator
  sees the same things as without it.
- STUN and TURN are off by default.

## On Cloudflare

The table below is about the Rust server. On Cloudflare (`worker/`) the same data is held for the same
time, with these differences:

- **It is written to disk**, in Cloudflare's SQLite storage, because an object may leave memory at any
  time: member ids, device names, the pairing code, deadlines, and resume tokens as SHA-256. Handshake
  messages are never stored. All of it is deleted when the session ends. Only while the free plan's
  daily limit is used up may that wait: until the alarm can run, or the room number is next used.
- Cloudflare can restore an object's storage to any point of the last 30 days. Bridge never does, but
  whoever runs the account could.
- **Addresses are not stored.** Limits are kept under an id computed from the address. It cannot be
  turned back directly, but whoever runs the account could check whether a given address is among them.
  The entry is deleted a few minutes after the visitor holds nothing any more.
- Cloudflare itself sees the address of every visitor, as any host does. Bridge keeps its request logs
  off.
- Add to the notice for users: "While a session lasts, Cloudflare stores your device name and the
  pairing code for us."

## Server memory and logs

Nothing is written to disk by the Rust server. A restart forgets everything.

| Held in memory | Until |
| --- | --- |
| Member id, device name, resume token | you press Leave, or 5 minutes after the socket drops. While nobody else has joined: 1 minute after the drop, or when the code expires |
| Pairing code | used, replaced, or 10 minutes |
| Handshake and other queued messages | written to the recipient's socket |
| IP address for rate limits (only with `BRIDGE_TRUST_PROXY=true`, which `--https` sets) | its limit has refilled, about a minute at most after the last request |
| IP address with its number of open sockets (same condition) | its last socket closes |
| IP address of a session's creator, to limit sessions per address (same condition) | the session ends |

At the default log level (`info`) the server logs its listen address, a connection number on
connect and close, and the `Origin` header of refused sites.

The WebSocket library's `debug` and `trace` messages contain device names, pairing codes, resume
tokens and handshake addresses. The server drops them whatever `RUST_LOG` says.

A reverse proxy or hosting provider may keep its own access logs.

## Local HTTPS (`pnpm dev:https`, `pnpm start:https`)

- Caddy sits in front and passes each device's IP address to the signalling server.
- `deploy/Caddyfile` turns on no access log. Caddy's own error log, printed to the terminal, can
  still include a request's IP address and headers, for example while the web server is starting.
- Caddy's certificate authority, **including its private key**, stays in the Docker volume
  `bridge-caddy-data` until you delete it. A device told to trust its root certificate will trust
  whatever that key signs, so remove the certificate from the device afterwards.
- On plain HTTP (`pnpm dev:lan`), pages and signalling are not encrypted: others on the network can
  read device names, codes, resume tokens and handshake addresses, and can alter the page. The
  safety code is then only as trustworthy as the page, and the app says so.

## Stored in the browser

| Where | What | Removed |
| --- | --- | --- |
| localStorage `bridge.name` | device name, only if you renamed the device | only by clearing site data |
| localStorage `bridge.discoverable` | that "Visible on radar" is on | turning it off |
| localStorage `bridge.trusted` | up to 100 trusted devices: certificate fingerprint, name, type, time | "Remove", or "Clear stored data" |
| IndexedDB `bridge-identity` | this browser's certificate and private key (not exportable), valid one year | "Clear stored data", clearing site data, or renewal |
| localStorage `bridge.sound` | whether the arrival sound is on; written only if you pressed the switch | only by clearing site data |
| localStorage `bridge.history` | up to 100 entries: transfer id, direction, file name, size, other device's name, outcome (also declined, cancelled, failed), time. No texts | "Clear history", "Clear stored data", or pushed out by newer entries. No age limit |
| sessionStorage `bridge.resume` | resume token | Leave, a new pairing, or closing the tab (a browser that restores tabs may restore it) |
| sessionStorage `bridge.members` | per member id of this session: when it first connected, and whether you removed it from your list | The same as `bridge.resume` |
| IndexedDB `bridge` | accepted, unfinished files: data in 1 MiB blocks, plus name, size, fingerprint, transfer id, sender's member id (random, new at each pairing), time | on completion, cancel or failure; "Clear stored data"; or the 24 h purge |
| Page memory | texts (up to 200 per device), transfer list, received files held for "Save again" | Leave, a new pairing, or closing the page |

**The 24-hour purge** runs when Bridge is opened and when its page becomes visible again. It
deletes unfinished files last accepted or resumed from storage more than 24 hours earlier. Nothing
is deleted while Bridge stays closed, or while a page stays on screen without being hidden.

**Received files** are held in page memory up to 1 GB where the browser cannot save straight to
disk. Where it can (desktop Chromium over HTTPS or localhost), files above 256 MB are written to the
file you pick and are not kept by Bridge. Files already saved to your device are never touched.

**Leaving a session** removes the resume token, texts, the transfer list and "Save again" copies.
It keeps the device name, the history and unfinished files (see the purge above). Only the same
sender in the same session can resume such a file, so after leaving it is unused until the purge or
"Clear stored data" removes it. If the session
ends on its own, texts and received files stay until "Pair again" or the page closes.

**Clear history** removes the history list only.

**Clear stored data** removes unfinished files, the history, the trusted devices and the certificate. It does not remove the device name,
"Save again" copies, texts, the current session, or files you saved. It asks first, and warns that
files being received will fail if any transfer is still moving.

## The radar and the lasting identity

- Visibility is off until you turn it on. While on, the browser keeps a second connection to the
  server, also outside a session. In a session you are not listed, but still connected.
- The server does not log names, codes or addresses from the radar. Declined pairs are held with the
  inviter's address (when known) for 60 s.
- The certificate is the same in every session, so the signalling server, past peers and possibly a
  network observer (older DTLS sends certificates unencrypted) can recognise this browser again.
  "Clear stored data" makes a new one. Reload other open tabs afterwards.
- Unfinished files that were accepted unasked also record the sender's fingerprint.

## Third parties

- The page loads nothing from other sites. Fonts are downloaded from Google when the app is built
  (and by the development server), then served by Bridge itself.
- No analytics, cookies, accounts or database.
- Next.js, the build tool, sends anonymous usage data to its vendor when developers build or run
  the app, unless `NEXT_TELEMETRY_DISABLED=1` is set. Users' browsers are not involved.
- Opening a received link, and saved files, are then handled by your browser and system. Links open
  without a referrer.

## Diagnostics

Help, "Technical details", shows connection type, round-trip time and device names on screen. It
shows no IP addresses and sends nothing.
