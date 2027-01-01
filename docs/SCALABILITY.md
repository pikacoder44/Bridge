# Scalability

File bytes, names and texts go browser to browser (or through TURN). The Rust server only pairs
devices and relays WebRTC signalling, so its load grows with the number of sessions, not with file
size.

## On Cloudflare

Each session is an object of its own, so sessions share nothing and there is no instance to outgrow.
The limit is the free plan's daily allowance, about 1,900 ordinary sessions if nobody abuses it:
[PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md#free-limits). The rest of this page is about the
Rust server.

## Now: one instance

Sessions, pairing codes, resume tokens and rate-limit buckets live in memory
(`server/src/state.rs`, `limits.rs`). A restart forgets them: open peer connections keep working,
and users pair again for anything new. This fits the current requirement. No Redis, database, queue
or load balancer is needed, and none was added. No load test has been run, so the capacity of one
instance is unmeasured.

## When more than one instance is wanted

Reasons would be: restarts must not end sessions, one machine cannot hold the sockets, or a region
is needed. Measure first.

| State | Sharing needed |
| --- | --- |
| Session members, names, online flags | Yes: two members may land on different instances |
| Pairing code to session | Yes, with expiry and atomic single use |
| Resume token to member | Yes, with atomic rotation |
| Signal delivery to a socket | Yes: route to the instance that holds it |
| Rate-limit buckets | Yes, or limits multiply by the instance count |
| Open socket, send queue | No, always local |

Two designs:

1. **Route a whole session to one instance.** The load balancer hashes a routing key. State stays
   in memory and nothing new is run, but the key must be in the WebSocket URL, and a pairing code
   must reveal or look up its instance. An instance that dies takes its sessions with it.
2. **Shared store with publish and subscribe** (Redis is the usual choice). Any instance serves any
   client; code use and token rotation become atomic operations; messages between members are
   published to the owning instance. This survives restarts and costs an extra service to run and
   secure.

Start with 1. Move to 2 only if sessions must survive the loss of an instance.

**Load balancer and affinity.** A WebSocket stays on the instance that accepted it, so plain
balancing is enough for a live socket. Affinity by client is not enough: what matters is that all
members of a session meet. The balancer must pass upgrades, allow long idle connections (above the
heartbeat interval) and overwrite `X-Forwarded-For`, as `deploy/Caddyfile` does. Use `/health` for
health checks. Drain before a restart; clients already reconnect with backoff.

## External dependencies and circuit breakers

The server calls nothing at run time: it hands STUN and TURN settings to browsers. There is
therefore no call for a circuit breaker to wrap. A dead relay shows up in the browser as a failed
connection, with advice. For production, monitor TURN from outside (allocate with a test
credential), run two relays, and stop handing out one that fails. TURN bandwidth is the first thing
that will cost money and needs a cap; see [SECURITY.md](SECURITY.md).

## Idempotency

| Operation | If repeated | Verdict |
| --- | --- | --- |
| `join` | The code is single use, so the second is refused | Safe. A lost reply means getting a new code |
| `create` | A second session; the unused one expires | Harmless, bounded by rate limits |
| `resume` | The token rotates on use | If the reply is lost, the client cannot resume. Worth fixing with a short overlap if seen in practice |
| File offer, accept, resume | Keyed by transfer id in the browser | Safe; no server involvement |

No idempotency keys are needed today.

## Job queues

None. The server has no heavy work, and file transfer must not move to it: that would break the
rule that contents never reach the server.
