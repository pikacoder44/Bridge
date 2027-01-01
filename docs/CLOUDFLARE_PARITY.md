# Rust server and Cloudflare Worker: feature parity

Every behaviour of `server/`, where `worker/` does it, and the test that shows it. Tests are in
`worker/test`, run inside workerd against real Durable Objects, and named after their Rust
counterparts in `server/tests/signalling.rs`.

## Design

```
browser ─/ws?room=ABC─▶ Worker ──▶ Visitor object (one per address): may it connect?
                          └──────▶ Room object (one per session): holds the socket from now on
                          └──────▶ Radar object (one per scope), only if discovery is on
```

| Object | One for each | Keeps in storage | Keeps with each socket |
| --- | --- | --- | --- |
| `Room` | pairing session | members, token hashes, code, deadlines | which member, message budget, failed tries |
| `Visitor` | address (IPv6 /64) | rate limits, which sockets and sessions it holds | |
| `Radar` | discovery scope | recent declines | device, invitation, budgets |

- The first three characters of a code are the room number, so no directory of codes is needed, and
  using a code is atomic: one object decides, one event at a time.
- Objects sleep while nothing happens; sockets stay open. All state is in storage or with the sockets.
  One alarm per object is set for the next deadline, and anything overdue is applied before each event.
- If giving back a socket or session is lost, the visitor's object asks the rooms once an hour, or when
  it would refuse somebody.

## Checklist

| Behaviour | Worker | Test |
| --- | --- | --- |
| `GET /health` | `index.ts` | answers HTTP |
| Exact origins, `403` | `index.ts` | only exact origins may connect |
| `create`, `welcome` | `room.ts` `#enter` | create and join welcome each side |
| `join`, `peer-joined`; code used once | `#join` | codes work once; one of many at the same moment |
| `invite` replaces the code | `#invite` | codes work once and invite replaces them |
| Code rate (10, then 1 per 5 s) returns the current one | `#invite` | new codes are rate limited |
| Code expiry, 10 minutes | `expire`, alarm | a joined session outlives an expired code |
| Unjoined session ends with its code, 30 minutes at most | `expire`, `#newCode` | an unjoined session expires; renewing codes |
| Six members, code survives | `#join` | six members at most |
| `signal`, `from` set by the server, unread | `handle` | signals reach only the named member; relays every kind |
| `peer-unavailable` | `handle` | signals reach only; a dropped socket |
| `rename`, name rules. A restart forgets a new name; the browser repeats it when it resumes | `handle`, `protocol.ts`, `web/lib/session.ts` | rename is validated; names are trimmed; web: repeats a new name |
| `leave` | `handle` | leaving is final |
| `resume`, token rotation | `#resume` | a dropped socket can resume; one of many |
| Resume replaces an open socket | `#resume` | resuming replaces an open socket |
| Grace, 5 minutes; 60 s if unjoined; extended by a join | `#disconnect`, `#join` | grace runs out; short grace; full grace |
| Sessions are isolated | one object each | sessions are isolated; many sessions at once |
| 10 s to enter | `hall.ts` `#tidy` | sockets that never enter |
| Silent sockets dropped | `#tidy`, heartbeat | a device that vanished; pings are answered |
| 32 KiB, text only, schema | `#read` | bad input closes the socket; survives a signal nested |
| 500 messages, then 5 a second | `#read` | the message budget is enforced |
| Five failed tries per socket | `#refuse` | guessing is cut off |
| Visitor identity: one valid address, `/64`, unverified share one | `limits.ts` | visitors without one valid address; units |
| No trusted edge: shared limits, no header believed | `limits.ts`, `visitor.ts` | without a trusted edge |
| 60 upgrades, then 1 a second; 100 sockets | `visitor.ts` `admit` | each visitor has its own sockets and rate |
| 30 creates or joins, then 1 per 2 s; resume exempt | `attempt` | create and join are rate limited |
| 20 sessions per visitor | `attempt` | a visitor with twenty sessions; simultaneous requests |
| Places given back however a socket ends | `release`, audit | a restart nobody comes back from; places whose release was lost |
| STUN, TURN credentials | `config.ts` | ICE servers; the TURN password matches OpenSSL |
| Wrong settings refuse to run | `readSettings` | a wrong setting refuses everyone |
| Radar: scopes, list, 50 visible, 200 sockets | `index.ts`, `radar.ts` | radar tests |
| Radar: ring, answer, busy, decline, expiry, rates | `radar.ts` | radar tests |
| Codes, tokens and addresses never logged | no request logs; errors by kind | says so when no object can be reached |

## Done differently

| Rust | Cloudflare | Why |
| --- | --- | --- |
| 5000 sessions and 10,000 sockets in all | no total | They bounded one machine's memory. Counting would put every visitor through one object. The daily limits of the plan are the total now |
| Sessions end with a restart | they survive it | State is stored |
| Protocol pings | the browser pings | An object cannot ping while it sleeps |
| Nothing on disk | session state in SQLite until the session ends | An object is evicted at any time. See [PRIVACY.md](PRIVACY.md) |

Added: a code is replaced after 100 wrong guesses by anybody, upgrades without an `Origin` are refused,
resume tokens are stored as hashes, and requests from other Workers count as unverified.
