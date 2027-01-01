# Decisions

## 2026-12-29: A single-use code for each added device

Not a reusable room code. A code that is seen or forwarded admits at most one device, within 10
minutes. Cost: adding several devices takes one code each.

## 2026-12-29: Mesh of up to 6 devices

Each pair connects directly, so no media server ever holds file data. Six caps the connections at
15 per session and 5 per device, which a phone can carry.

## 2026-12-29: 5-minute offline grace

Long enough for a locked phone or a network change, short enough that abandoned memberships and
their tokens do not linger in server memory.

## 2026-12-29: Prefix resume

Delivery is ordered and storage is sequential, so the receiver always holds a prefix. One offset is
enough; no chunk maps or range negotiation.

## 2026-12-29: Whole-file SHA-256 with @noble/hashes

`crypto.subtle` is missing on plain-HTTP LAN pages and cannot hash incrementally. No custom
cryptography; DTLS still does the encryption.

## 2026-12-29: No accounts, database or server file storage

The product only connects devices that are present. Nothing stored means nothing to leak or run.

## 2026-12-29: No service worker

It needs a secure context, which LAN testing does not have, and offline use has no value when the
other device must be reached.

## 2026-12-29: No React Hook Form

The only forms have one field. Native form handling and Zod are enough.

## 2026-12-29: The motion package as Framer Motion

`motion` is the current name of the Framer Motion library.

## 2026-12-29: Partials belong to the member that sent them

Another member offering the same fingerprint must not continue or corrupt stored data. Cost: resume
is lost after pairing again, because the member id changes.

## 2026-12-29: Sessions nobody joined end within 30 minutes

Renewing codes must not let one client hold sessions open indefinitely.

## 2026-12-29: Local HTTPS through a Caddy front

A self-signed front gives a secure context on your own network without changing the system trust
store or buying a domain. Real iPhone and iPad Safari are not tested with it.

## 2026-12-29: Safety code on plain HTTP, with a warning

It still helps compare the two connections, but the page itself could have been altered, so a match
proves less than over HTTPS.

## 2026-12-29: "Direct" only when both candidates are host or srflx

A `prflx` or unknown candidate may turn out to be a relay, so the page says only "Connected".

## 2027-01-01: Production signalling on Cloudflare Workers Free

It costs nothing, does not fall asleep for a minute like a free web service, tells visitors apart, and
sessions survive a restart. Cost: a second implementation of the contract, daily limits anyone can use
up, and session state on disk while a session lasts. The Rust server stays.

## 2027-01-01: The first three characters of a code name its room

Otherwise every pairing needs a directory of codes, which is one more object to call and to keep in
step, and a request with the code in it before the socket opens. Cost: 15 of 40 bits are not secret, so
wrong guesses are also counted for each code.
