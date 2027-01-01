# API contracts (signalling v2)

Change a message here, in `server/src/protocol.rs`, `worker/src/protocol.ts` and
`web/lib/protocol.ts` together.

Two servers speak this contract: the Rust one (`server/`) and the one for Cloudflare Workers
(`worker/`). One web app works with either. Where they differ, [the last table](#the-two-servers)
says how.

## HTTP

| Route | Response |
| --- | --- |
| `GET /health` | `200 {"status":"ok"}` |
| `GET /ws` | WebSocket upgrade. `403` unlisted `Origin`, `503` at the connection limit, `429` if rate limited or one visitor has too many sockets (100) |

## Model

A **session** holds up to 6 **members**. Each member has a `peerId` (random, public within the
session) and a `resumeToken` (random, 128 bits or more, secret to that member). The server keeps
sessions in memory only.

- A **code** (8 chars, Crockford base32) admits exactly one new member, then dies. It expires after
  10 minutes. Any member may ask for a fresh one with `invite`; a session has at most one live code.
  A session that asks too often (more than 10 at once, then one per 5 s) gets its current code back.
- A socket that closes without `leave` keeps its membership for a **grace period** (5 minutes) and
  is shown offline. `resume` with its token brings it back; the token is then rotated. Resuming
  while the old socket is still open replaces that socket.
- A session nobody else has ever joined keeps its dropped creator for 60 seconds only; once
  someone joins, the full grace applies.
- A socket that has not sent `create`, `join` or `resume` successfully within 10 seconds is closed.
- A session is destroyed when it has no members left (online or in grace).
- **A session nobody has joined** is destroyed with error `expired` when its code expires. Codes
  can be renewed for at most 30 minutes after `create`. If its only socket drops, the grace period
  is 60 s; a join during that time restores the full 5 minutes.

### Address of the socket

| Address | For |
| --- | --- |
| `/ws` | `create` |
| `/ws?room=ABC` | `join`: the first three characters of the code. `resume`: those before the `.` of the token, if it has one |
| `/ws?radar` | `announce` |

On Cloudflare this finds the object that holds the session, before the first message can be read. It
is not secret, and nothing else of a code or token may go into an address. Rust ignores it.

## Signalling (`/ws`)

JSON text, at most 32 KiB, field `type`. `name` is 1-40 characters after trimming, no control or
bidi characters; the server rejects others with `bad-message`.

| From browser | Meaning |
| --- | --- |
| `{type:"create", name}` | New session, first member |
| `{type:"join", code, name}` | Join with a code |
| `{type:"resume", resumeToken}` | Come back after a dropped socket |
| `{type:"invite"}` | New code for this session (replaces the live one) |
| `{type:"rename", name}` | Change own name |
| `{type:"signal", to, data}` | Pass `data` unread to member `to` of the same session |
| `{type:"leave"}` | Leave for good |

| From server | Meaning |
| --- | --- |
| `{type:"welcome", peerId, resumeToken, peers, iceServers, invite, heartbeatSeconds?}` | Reply to create, join, resume. `peers` = other members `[{id,name,online}]`. `invite` = `{code, expiresInSeconds}` or `null` |
| `{type:"invite", invite}` | Live code changed: new, used or expired (`null`). Sent to all members |
| `{type:"peer-joined", peer}` | New member |
| `{type:"peer-updated", peer}` | Renamed, went offline or came back |
| `{type:"peer-left", peerId}` | Left, or grace ran out |
| `{type:"signal", from, data}` | From another member. `from` is set by the server |
| `{type:"error", code}` | See below |

| Error | Socket | Cause |
| --- | --- | --- |
| `not-found` | open | Unknown, used or expired code |
| `session-full` | open | 6 members already. The code survives |
| `resume-failed` | open | Unknown or expired token |
| `peer-unavailable` | open | `signal` to a member who is offline or unknown |
| `expired` | closes | Nobody joined before the code expired |
| `too-many-attempts` | closes | 5 failed joins/resumes, message budget spent, a rate limit, or no room for another session (5000 in all, or 20 for this visitor) |
| `bad-message` | closes | Malformed, or not valid in this state |
| `overloaded` | closes | Cloudflare only: a daily limit is used up, or an object cannot be reached |

`data` (validated by the receiving browser):
`{conn, description:{type,sdp}}`, `{conn, candidate:{candidate,sdpMid,sdpMLineIndex,usernameFragment}}`
or `{restart:true, conn?}`. `conn` is a random id of one connection attempt. The member with the
lexicographically smaller `peerId` makes offers and new `conn` ids; the other sends `restart` to
ask for one, naming the attempt it gave up on. Signals for an old `conn` are ignored, including a
`restart` naming an attempt that has already been replaced. A failed or interrupted connection is
replaced by a new one; there is no ICE restart, and one `conn` has exactly one offer.

**Heartbeat.** Rust pings every 25 s and drops a socket silent for 60 s. The Cloudflare server cannot
ping without waking its object, so its `welcome` and `present` carry `heartbeatSeconds` (25). The
browser then sends exactly `{"type":"ping"}` that often and gets `{"type":"pong"}`; Cloudflare
answers by itself. Without the field the browser sends no pings, which Rust would refuse. Codes: browsers read `O` as `0`,
`I`/`L` as `1`. Pairing links are `<origin>/#<code>`.

## Radar (presence socket)

A second socket to `/ws`, whose first message is `announce`. Rules, scopes and limits:
[DISCOVERY_AND_TRUST.md](DISCOVERY_AND_TRUST.md).

| From browser | From server |
| --- | --- |
| `{type:"announce", name, kind, visible}` | `{type:"present", devices:[{id,name,kind}]}` |
| `{type:"ring", to, code}` | `{type:"ringing", from:{id,name,kind}, code}` |
| `{type:"answer-ring", from, accept}` | `{type:"ring-result", to, result}`, `{type:"ring-ended", from}` |

Errors on it: `discovery-off` (open), `too-many-attempts` and `bad-message` (close). It cannot send
the session messages above, and a session socket cannot send these.

## The two servers

| | Rust | Cloudflare |
| --- | --- | --- |
| Resume token | 32 hex digits | room number, `.`, 32 hex digits. Stored as SHA-256 |
| No `Origin` header | allowed | `403` |
| Silent socket | dropped after 60 s | after 3 minutes, noticed within 5 more, or at the next event in its session |
| Wrong guesses at one code | 5 per socket, and the visitor's rate | the same, and after 100 by anybody the code is replaced; members get `invite` |
| Discovery off | `discovery-off` after `announce` | `discovery-off` at once, then the socket closes |
| In all | 5000 sessions, 10,000 sockets, then `503` | no total: 200 sockets per session or radar scope, then `503`, and the plan's daily limits |
| Restart | sessions are gone | sockets drop, sessions stay and are resumed |
| Other HTTP refusals | | `400` impossible room, `426` no upgrade, `500` wrong settings |

## Device to device

See [TRANSFER_PROTOCOL.md](TRANSFER_PROTOCOL.md).
