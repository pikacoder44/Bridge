# Radar discovery and trusted devices

The contract for both features. Change it, Rust and TypeScript together.

## Trusted devices

**Identity.** Each browser keeps one DTLS certificate (`RTCPeerConnection.generateCertificate`,
ECDSA P-256, one year) in IndexedDB database `bridge-identity`, and passes it to every
`RTCPeerConnection` (also in `setConfiguration`). The private key cannot be exported. A peer is
identified by the certificate fingerprint in its SDP; the DTLS handshake proves it holds the key.
No new cryptography, no server involvement. If the certificate cannot be created or stored, the
device still works with a throwaway one and is simply not recognised next time.

**What counts as a verified identity** (in `lib/peer.ts`):
- The remote description names exactly one distinct `a=fingerprint` value, and it is `sha-256`.
  Any other line that mentions a fingerprint (extra spaces, another spelling) voids it, because
  Firefox connects to certificates named that way.
- It is pinned from the first remote description of that `RTCPeerConnection`. Any later description
  with a different, extra or missing fingerprint voids the identity for that connection, because
  the live DTLS link may still belong to the first certificate.
- It is only used once the data channel is open.

**Trust list.** localStorage `bridge.trusted`: `{ id, name, kind?, trustedAt }[]`, `id` being the
fingerprint. Parsed with Zod. Never sent to anyone. One direction only: it decides what this browser
accepts.

**Automatic acceptance.** A file offer is accepted without a click only if, at that moment, the
sender's verified identity is in the list, and the file needs no save dialog and is not too large.
Each transfer id is auto-accepted at most once (a corrupted file must not loop). Everything else
about the transfer is unchanged. Texts and links never needed acceptance and still do not.
Revoking stops the next offer at once, including the offer that resumes an interrupted or reloaded
transfer; a transfer that is moving continues and can be cancelled.

**Clear stored data** removes the trust list and the certificate.

**Limits.** On plain HTTP someone on the network can alter the page itself, which defeats any
browser-side check. The first pairing can be intercepted by a malicious signalling server; compare
the safety code before trusting. A persistent certificate lets the signalling server and past peers
recognise this browser again.

## Radar

Devices appear only if their owner turned on "Visible on radar" (off by default, localStorage
`bridge.discoverable`). The radar is not proximity: positions mean nothing.

**Scope** (`BRIDGE_DISCOVERY` on the server):

| Value | Who sees whom |
| --- | --- |
| `off` (default) | nobody; `announce` is answered with error `discovery-off` |
| `server` | everyone connected to this server. Only for a server private to one network |
| `network` | same public IPv4 address or IPv6 /64; all private and loopback addresses form one group. Requires `BRIDGE_TRUST_PROXY=true`, else the server refuses to start |

`scripts/run.mjs`: `--https` sets `network`; `--lan` and plain development set `server`; `--start`
alone leaves it `off`. A value already in the environment wins.

**Presence socket.** A second WebSocket to `/ws`, separate from the session socket. Its first
message is `announce`; it can then only `announce`, `ring` and `answer-ring`. It lives as long as it
answers pings; closing it removes the device. A socket that entered a session cannot announce.

Client to server:

| Message | Meaning |
| --- | --- |
| `{"type":"announce","name":string,"kind":Kind,"visible":boolean}` | Join, or update. `visible:false`: may see and invite, is not listed (used while in a session) |
| `{"type":"ring","to":string,"code":string}` | Invite a listed device with this session's live pairing code |
| `{"type":"answer-ring","from":string,"accept":boolean}` | Answer a pending invitation |

`Kind` is `"phone" | "tablet" | "computer"`. Names follow the existing name rules. `code` is 8
characters of the pairing alphabet.

Server to client:

| Message | Meaning |
| --- | --- |
| `{"type":"present","devices":[{"id","name","kind"}]}` | Everyone else visible in your scope; sent after announce and on every change |
| `{"type":"ringing","from":{"id","name","kind"},"code":string}` | You are invited. At most one pending per device |
| `{"type":"ring-result","to":string,"result":Result}` | `delivered`, `accepted`, `declined`, `busy`, `gone`, `limited` |
| `{"type":"ring-ended","from":string}` | The inviter left or the invitation expired |

`id` is random per presence socket and is not the trust identity.

**Rules.** A pending invitation lasts 60 s. One outgoing invitation per device at a time. A device
with a pending incoming one is `busy`. After a decline the same pair is `limited` for 60 s. Per
socket: burst 5 rings, then one per 10 s; announces are bounded by the message budget. At most 50
visible devices per scope; a further visible announce gets error `too-many-attempts`. Codes, names
and addresses are not logged. Invitations are never accepted automatically.

**Inviter's code.** After `declined`, `busy`, `gone`, `limited` or expiry the inviter asks for a new
code, so the device that received the old one cannot use it later.

## Browser interface

`lib/types.ts` (`Radar`, `TrustedDevice`, `Snapshot`, `Bridge`). The peer's `kind` travels in the
data channel `hello` as an optional field.

## Additions made while building

- Rings are also limited per address (burst 10, then 1 per 10 s; 100 then 2/s shared when addresses
  are unknown), so reconnecting does not reset the limit. A second outgoing ring is `limited`.
- At most 200 presence sockets per scope, and half of `max_connections` in total.
- `network` mode without `X-Forwarded-For` answers `discovery-off`.
- An automatically accepted transfer that resumes under a different identity, or fails and is
  offered again, becomes an ordinary request.
- A declined inviter is also recognised by address, when known, so reconnecting does not undo the
  60 s. A presence socket may change its name or visibility 10 times, then once per 5 s.
- There is no cancel message: cancelling a pending invitation reconnects the presence socket.
- IPv4-mapped IPv6 addresses are treated as IPv4, here and in the existing rate limits.
