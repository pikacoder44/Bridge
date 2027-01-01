# Security

Threat model and review findings, current as of the review of the radar and trusted devices,
2026-12-29.

## Threat model

| Attacker | Can try to | What stops it |
| --- | --- | --- |
| Stranger who can reach `/ws` | guess codes, exhaust the server, use the relay | 40-bit single-use codes, limits (see M1, M2, L6) |
| Someone who sees a code or link | join instead of the intended device | nothing; the code is the only admission |
| Paired device that is hostile | send unwanted or damaging data | consent for files, schemas, size and rate bounds |
| Another website | use the server from the victim's browser | `Origin` allow-list |
| Signalling server, hostile or compromised | sit between two devices | the optional safety code |
| Web server, hostile or compromised | change the code that runs | nothing |
| Network observer | read transfers | DTLS |
| Anyone who reaches the radar | list visible devices, invite them, pose under any name | off by default on each device and on `--start`, scopes, rate limits; an invitation is never accepted by itself |
| Device posing as a trusted one | have its files saved unasked | the DTLS certificate (see below) |
| Active attacker on the network | alter the page, then anything | HTTPS with a certificate the device trusts; nothing on plain HTTP |

## What protects a transfer

- **Encryption.** WebRTC's mandatory DTLS. A TURN relay forwards ciphertext. Bridge adds no
  cryptography of its own.
- **Sessions.** A device can signal only members of its own session, and the server sets `from`.
  Resume tokens are 128 random bits, rotated on each resume, kept in `sessionStorage`.
- **Codes.** 40 random bits from a CSPRNG, usable once, valid for 10 minutes. A socket is closed
  after 5 wrong guesses, and join attempts are rate limited. On Cloudflare the first 15 bits are not
  secret: [see below](#the-cloudflare-server).
- **Consent.** File bytes are ignored until accepted, and a file that exceeds its announced size
  fails. A file is re-accepted without asking only after it was accepted from the same member, and a
  failing one only three times. Stored partial files are reused only for the member they came from.
  Texts and links need no consent.
- **Hostile input.** Every message is parsed against a schema and bounded. File names lose path
  separators, control characters and bidirectional overrides. Only `http` and `https` text becomes a
  link. Received files are typed `application/octet-stream`, so they never open as a page on
  Bridge's origin.
- **Browser hardening.** Content-Security-Policy, `no-referrer`, `nosniff`, no framing. Codes sit
  after `#` in links, so they do not reach web server logs.

The safety code is 96 bits of SHA-256 over both DTLS fingerprints. Comparing it is optional and
manual, and it is not shown if either description lists two different fingerprints or writes a
fingerprint line in any unusual way (H3). It also shows on
plain-HTTP pages, where it proves little: an attacker who can replace the page can replace the code.
Bridge does not scan files. Device names are self-reported.

## Trusted devices

A trusted device is its DTLS certificate fingerprint. The handshake proves it holds the key, which
the browser will not export. The identity is used only when every remote description of that
connection named exactly that one fingerprint, written the usual way. A file offer, including one
that resumes an interrupted or reloaded transfer, is accepted unasked only if that identity is
trusted at that moment. The list stays in the browser.

What this does **not** protect against:

- **Plain HTTP** (`pnpm dev:lan`). Someone on the network can alter the page: add themselves to the
  trust list, skip every check, or use the certificate from a trusted device's own page.
- **A compromised web server, browser extension or injected script**, for the same reasons.
- **Trusting through a malicious signalling server.** If it sat between the devices when you chose
  "Always accept", you trusted the attacker. Comparing the safety code first is the only check.
- **A trusted device that turns hostile**, or is used by someone else. It can save any number of
  files of up to 1 GB each, unasked, until you remove it. Downloads may be opened by the user, and
  Bridge does not scan them.
- **Texts and links** need no consent from anyone, trusted or not.
- A transfer already moving when trust is removed continues until you cancel it.
- The certificate lives one year. After renewal or "Clear stored data" the device must be trusted
  again, and the old entry stays in other lists until removed. Other tabs that are already open
  keep using the old certificate until reloaded.

## Radar

The server cannot check who a presence socket is: the `Origin` rule stops other websites, not
scripts. What it limits: listing only what is visible in your scope, unknown and unlisted ids
answered alike, one invitation per device at a time, rate limits per socket and per address, a
60 s block after a decline, and a new pairing code after an invitation that was not accepted.

Who is in your scope, by how you run it:

| Command | Reachable by | Scope |
| --- | --- | --- |
| `pnpm dev` | this computer (both servers on loopback) | `server` |
| `pnpm dev:lan` | the network, through Next on `0.0.0.0` | `server`: everyone who reaches it |
| `pnpm dev:https`, `start:https` | the network, through Caddy | `network` |
| `--start` alone | as configured | `off` |

`BRIDGE_DISCOVERY` or `BRIDGE_BIND` in `.env` override this. A tunnel or port forward in front of
`dev` or `dev:lan` shows the radar to everyone who finds it.

What remains:

- **`network` is only as good as `X-Forwarded-For`.** Without a proxy that overwrites or appends it,
  anyone can name an address and see that network's devices. Behind a second proxy or CDN, everyone
  may land in the second proxy's address, which is one list for all.
- **A public address is not a household.** Carrier NAT, offices, schools and VPN exits put strangers
  in one scope. All private addresses count as one group.
- A socket that is not listed can still list and invite others.
- Names are self-reported: an invitation can claim to be from your own phone. The server does not
  check that the code in it leads to the sender's session, so accept only what you expect. Accepting
  accepts no file, but texts and links then appear.
- A stranger in scope can fill the 50 visible places, keep a device "busy" by inviting it again and
  again, or ring it about once every 10 s after a burst of 10. Without trusted addresses the limits
  are shared and reconnecting gets round the block after a decline. Turning visibility off ends it.
- An invited device that ignores or accepts without joining holds a code that works until it is
  replaced or expires. If the inviter leaves a session that others stay in, that code is not
  replaced.

## The Cloudflare server

`worker/` keeps every rule of the Rust server ([CLOUDFLARE_PARITY.md](CLOUDFLARE_PARITY.md)). What is
different for security:

- **Who a visitor is.** Only `CF-Connecting-IP`, one valid address, and only with
  `BRIDGE_TRUST_PROXY=true`. Cloudflare's edge sets it on every request, and a Worker has no other way
  in, so a visitor cannot reach it around the edge. `X-Forwarded-For`, `True-Client-IP` and the rest
  are never read. Requests by other people's Workers (`CF-Worker`), and any without a valid address,
  share one visitor's allowance. Durable Objects are not reachable from outside, and get a request the
  Worker builds itself.
- **This was not tested against Cloudflare.** Locally there is no edge: `wrangler dev` believes a
  forged `CF-Connecting-IP`, which the probe shows. The probe must pass on the preview Worker first
  ([PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md#preview-deployment)).
- **Room numbers.** The first three characters of a code find its session and travel in the address of
  the socket, where a log could keep them. For a stranger nothing changes: 40 bits to guess. Someone who
  saw an earlier code of the same session, or such an address, has 25 bits left. So guesses are also
  counted for each code, whoever makes them, and after 100 the code is replaced: a chance of 1 in
  335,000 for each code. The new code expires when the old one would have, so guessing keeps no code
  alive. A guess costs about 3 of the day's 100,000 row writes, so even all of them, spent on one known
  room that always has a code, give about 1 in 900 a day. Whoever gets in is shown to the others, and
  still needs their consent for each file. Someone who knows the room number can use this to make a code
  change every few minutes; the new one appears on the screen.
- **Resume tokens** are stored as SHA-256, so stored data cannot resume a session.
- **Origin** is required, and compared as a whole.
- **Logs.** Request logs are off. The Worker logs the kind of an error, never what a request held.

### M6. The daily limit can be used up: open

Everybody shares the 100,000 requests a day of the free plan. One person with a script can spend them,
since refused requests count too, and then nobody can pair until midnight UTC. That can take minutes,
or about 5 hours from one address that keeps to every limit
([how it counts](PRODUCTION_DEPLOYMENT.md#free-limits)). The visitor limits keep one
visitor from taking the others' sessions, not from this. Open transfers go on, nothing leaks, and
nothing is charged. Stopping it takes a rate limiting rule in front of the Worker, which needs a domain
of your own on Cloudflare.

## Findings

| Id | Severity | Finding | Status |
| --- | --- | --- | --- |
| H1 | High | Safety codes could be made to match | Fixed |
| H2 | High | TURN relay reached private addresses | Fixed for the ranges probed |
| M1 | Medium | One client can stop everyone pairing | Fixed in code where a proxy names visitors; **open on Render until that is verified and turned on**. On Cloudflare turned on, to be verified with the probe |
| M6 | Medium | On Cloudflare's free plan one client can use up the day's requests | Open |
| M2 | Medium | The default rate limit is shared | Fixed behind the HTTPS front; accepted otherwise |
| M3 | Medium | A trusted `X-Forwarded-For` could be forged | Fixed behind the HTTPS front; documented otherwise |
| L1 | Low | Codes and tokens in trace logs | Fixed |
| L2 | Low | A pairing link joins at once | Accepted |
| L3 | Low | Resume matched partial files across members | Fixed |
| L4 | Low | A hostile paired device could slow the page | Fixed, page rendering not measured |
| L5 | Low | Development servers on the network | Open, avoid |
| L6 | Low | Anyone can use the relay once it is public | Open |
| H3 | High | Firefox: a second fingerprint line defeated the trusted identity and safety code | Fixed |
| M4 | Medium | Revoked trust came back through a reloaded transfer, which also lost its mark | Fixed |
| M5 | Medium | Name changes on the radar could be multiplied to every socket in a scope | Fixed |
| L7 | Low | Reconnecting undid the block after a decline | Fixed when addresses are known |
| L8 | Low | A spent code survived if the server was unreachable at that moment | Fixed |
| L9 | Low | The trust question could stay open while the connection was replaced | Fixed |
| L10 | Low | A full storage could bring a removed device back after a reload | Fixed |

### H3. Hidden fingerprint lines: fixed

Firefox reads `a= fingerprint:`, `a=<tab>fingerprint:`, `a =fingerprint:` and ` a=fingerprint:`,
and connects if **any** listed certificate matches. The identity check saw only `a=fingerprint:`.
A malicious signalling server could name a trusted device's fingerprint (it has seen it) on the
normal line and its own on a hidden one: the victim then showed the trusted identity and a matching
safety code while connected to the attacker, and saved its files unasked. Reproduced in Playwright
Firefox 162. Now any line mentioning a fingerprint in another form voids identity and safety code
(`web/lib/peer.ts`, `peer.test.ts`), checked against the same variants in Firefox and Chromium 161.
Not checked in WebKit. This relies on reading the text the way a browser does: rerun the check when
browsers change.

### H1. Safety code bypass: fixed

A hostile signalling server could add a decoy `a=fingerprint` line, which Firefox kept while using
another. No code is shown unless each description has exactly one distinct value
(`web/lib/peer.ts`, `peer.test.ts`). Checked in Playwright Firefox with case and spacing variants.
Changing the fingerprint on a live connection stopped all data in Chromium and Firefox, so that
cannot restore a matching code. Not checked in WebKit.

### H2. TURN relay: fixed for the ranges probed

`compose.yml` runs Coturn 4.13.1 with the image's config file ignored, denies private, loopback,
link-local and test ranges and the IPv6 forms that carry IPv4, refuses TCP peers, and sets quotas.
Probed with the compose command on spare loopback ports: `10.1.2.3` and its mapped, translated,
NAT64 and Teredo forms get 403, a TCP allocation gets 442, a public address is permitted.
`server/tests/compose.rs` fails if a guard line is removed. TURN over TLS is off by default; it was
checked with a self-signed certificate and `turnutils_uclient`, not with a browser.

Still allowed, so check before exposing a relay:

- The host's own public addresses, and **global IPv6 addresses of machines on its network**. Add a
  `--denied-peer-ip` for your IPv6 prefix and public IPv4 address.
- Everything on the address in `BRIDGE_TURN_ALLOW_IP`. Leave it unset on a public relay.

### M1. Pairing denial of service: open until visitors are told apart

**Cause.** The server never sees visitors, only the proxy in front of it. With
`BRIDGE_TRUST_PROXY=false` they are one crowd with shared limits, so whoever takes most leaves nothing
for the rest. Reproduced 2026-12-31 with those settings: one visitor got 306 sessions, and the next
visitor was refused. No limit on sessions can fix that, since it would apply to everybody together.

**Fix.** Every request counts as one of three (`limits.rs`, `Client`):

| Request | Counts as |
| --- | --- |
| No proxy is trusted | Anyone: shared limits only, whatever headers it carries |
| A proxy is trusted, and its header has one valid address | A visitor of its own: 20 sessions, 100 sockets, its own rates. IPv6 by /64 |
| A proxy is trusted, but its header is missing or malformed | One visitor, together with all other such requests |

The last row was a gap until 2026-12-31: those requests had no allowance and could still take every
session. The same attack against the second row gets 20 sessions, and the next visitor is welcome.

The header is the one named by `BRIDGE_CLIENT_IP_HEADER`: the last `X-Forwarded-For` entry, or
`CF-Connecting-IP`. Sessions count while they exist, including the grace period after a socket drops.
Sockets that never enter are closed after 10 s; a dropped session nobody joined ends after 60 s; such
a session ends 30 minutes after `create` however often its code is renewed. A socket's place is given
up however its task ends, a crash included. The server warns at start if it listens beyond this
machine without a trusted proxy.

Not covered:

- **No trusted proxy (the default, and `render.yaml` today).** Open, as described above.
- **Many addresses.** The server holds 5000 sessions and 10,000 sockets in all, which bounds memory,
  not fairness: 250 addresses can fill it. An IPv6 /48 holds 65,536 of the /64s counted.
- **Shared addresses.** Everyone behind one public address shares the 20.

**Render.** Its public web services sit behind Cloudflare, which
[writes `CF-Connecting-IP` and answers 403 to a request that brings its own](https://render.com/articles/host-pocketbase-on-render).
Cloudflare only
[appends to `X-Forwarded-For`](https://developers.cloudflare.com/fundamentals/reference/http-headers/),
and others report Render's own balancer as its last entry, so the default header would put every
visitor in one allowance of 20: worse than now. None of this has been measured on our service. The
check is in [PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md#turning-on-per-visitor-limits).

### M2 and M3. Rate limits and `X-Forwarded-For`

`pnpm dev:https` and `start:https` put Caddy in front, with Next and Rust on loopback and trusted
addresses on. Probed with the real `deploy/Caddyfile` against echo servers: forged, repeated and
`Connection`-listed `X-Forwarded-For` headers were all replaced with the real address, on `/ws`,
its variants and the Next route. The admin API is off.

In the other modes all clients share one bucket, so a flood refuses everyone while it lasts. Next
alone passes a forged header through, so set `BRIDGE_TRUST_PROXY=true` only behind a proxy that
overwrites or appends it (`.env.example` says so). Any local process can reach Rust on loopback and
name any address.

### L1. Trace logging: fixed

`server/src/main.rs` drops `tungstenite` and `axum::serve` events below `info` whatever `RUST_LOG`
says. `tests/logging.rs` passes.

### L2. Pairing link auto-join: accepted

Scanning the link must work, and no file is received without consent. Texts and links from the other
device do appear without consent, so a link from a stranger puts you in their session.

### L3. Resume across members: fixed

A stored partial file is matched only for the member it was received from
(`web/lib/transfer.ts`, transfer tests).

### L4. Page slowdown by a paired device: fixed

Queued frames are charged at least 1 KiB each, control messages are bounded, unanswered offers stay
out of history, automatic restarts stop after three, and the server now queues relayed `signal` data
as text instead of parsed JSON. Transfer and socket tests pass. The cost of showing a list of up to
2000 entries was not measured.

### L5. Development servers on the network

`pnpm dev:lan` and `dev:https` let other devices reach Next's development server, with its source
maps and debugging endpoints (not probed). Use them only on a network you trust, briefly;
`start:https` serves the production build. `dev:lan` is plain HTTP, so anyone on the network can
also alter the page.

### L6. Relay use by strangers

Any socket that sends `create` gets 6-hour credentials under a new user name, so `user-quota` does
not limit one person and about 30 of them can use up `total-quota=300`. There is no bandwidth cap.
Confirmed 2026-12-29: 40 of 40 new sessions from one client received credentials. Not exposed by
`render.yaml`, which configures no TURN.
Before a public relay, limit `create` per address at the proxy, set `--bps-capacity`, and watch
traffic.

### Accepted limits

- Anyone who sees a code before it is used can take the place of the intended device.
- The CSP allows inline scripts, which Next.js needs on statically rendered pages. It does not
  restrict WebRTC, so injected script could still send data out. No injection point was found.
- No HSTS header; set it where public HTTPS ends.
- The HTTPS front's certificate authority key is in the Docker volume `bridge-caddy-data`. A device
  that trusts its root certificate trusts that authority for any site (`deploy/README.md`).
- A duplicated tab copies the resume token and takes over the original tab's place.
- The Coturn secret is visible in the host's process list.

## Dependencies

`pnpm audit` in `worker/`: no known vulnerabilities (2027-01-01), with `ws`, which only the local
tools use, raised to a fixed version.
`pnpm audit` in `web/`: no known vulnerabilities (2026-12-29). `cargo audit` 0.23.0 on `server/Cargo.lock`: 123 crates,
1695 advisories, none reported. Yanked crates were not checked (no local crates.io index).

## Production checklist

- Serve over HTTPS. Set `BRIDGE_ALLOWED_ORIGINS` to the public URL.
- Route `/ws` through a proxy that limits rate and connections per client and overwrites or appends
  `X-Forwarded-For`, then set `BRIDGE_TRUST_PROXY=true`. On Render, see
  [PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md#turning-on-per-visitor-limits). The local Caddy front is not meant for the
  internet.
- For a relay: enable TLS, deny your own public addresses and IPv6 prefix, leave
  `BRIDGE_TURN_ALLOW_IP` unset, cap bandwidth.
