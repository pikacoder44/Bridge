# Deployment

Status: prepared and tested locally. Nothing is deployed, and no Cloudflare account, domain, DNS
record, secret or paid service has been created.

| Part | Runs on | Cost |
| --- | --- | --- |
| Web app (`web/`) | Vercel Hobby, as before. Personal, non-commercial use only | none |
| Signalling (`worker/`) | Cloudflare Workers Free with SQLite-backed Durable Objects | none |
| Files and texts | nowhere: browser to browser | none |

The Rust server (`server/`) stays as the reference, for local use and for hosts that run a process.
What it does and where the Worker does the same: [CLOUDFLARE_PARITY.md](CLOUDFLARE_PARITY.md). Until
the steps below are done, the existing deployment keeps working as it is: the new web app also speaks
to the Rust server.

## Try it locally

No account is needed; Wrangler runs Cloudflare's own runtime on your computer.

```sh
pnpm run setup
pnpm build
pnpm start:worker    # http://localhost:3000, or dev:worker for development
pnpm check:worker    # format, types and tests
BRIDGE_E2E_BACKEND=worker pnpm e2e
```

## Cloudflare account, once

1. Create an account at <https://dash.cloudflare.com/sign-up>. Stay on **Workers Free**: add no payment
   method, and choose no paid plan anywhere. Free is what a new account has.
2. Open **Compute (Workers)** once and choose the account's `workers.dev` subdomain, here `NAME`.
3. On your computer:

   ```sh
   cd worker
   pnpm install --frozen-lockfile
   pnpm exec wrangler login
   pnpm exec wrangler whoami
   ```

## Preview deployment

This is a Worker of its own, `bridge-signalling-preview`, with objects of its own. It is the place to
check what cannot be checked locally: that Cloudflare really names visitors and that the name cannot
be forged. Locally there is no edge, and `wrangler dev` believes a forged `CF-Connecting-IP`.

1. Deploy it for the probe only, from `worker/`:

   ```sh
   pnpm exec wrangler deploy --env preview --var BRIDGE_ALLOWED_ORIGINS:https://probe.invalid
   curl https://bridge-signalling-preview.NAME.workers.dev/health    # {"status":"ok"}
   ```

   A new `workers.dev` name can take some minutes to answer.
2. Run the probe from two computers on two networks, such as home and a phone hotspot, each with
   Node 22.1 or later and a copy of `scripts/probe-limits.mjs`. On the first, from the repository's root:

   ```sh
   node scripts/probe-limits.mjs https://bridge-signalling-preview.NAME.workers.dev https://probe.invalid
   ```

   It prints two lines with PASS, then the command for the second network. Leave it running. Within ten
   minutes run that command on the second, with the first network's public IPv4 address in place of
   `FIRST-ADDRESS`. It prints three more PASS lines; the first then prints its last one.
3. Wait three minutes and do step 2 again: sessions must have been given back. Every line must say PASS
   both times. What each line shows, and what a FAIL means: [the table](#turning-on-per-visitor-limits).
   The other steps there are Render's.
4. In the dashboard, look at the Worker's metrics for errors and [CPU time](#cpu-time).
5. To try it with a web app, put that app's exact origin in `env.preview.vars` of
   `worker/wrangler.jsonc`, run `pnpm exec wrangler deploy --env preview`, and build the web app with
   `NEXT_PUBLIC_BRIDGE_SERVER_URL=https://bridge-signalling-preview.NAME.workers.dev`. Vercel's preview
   deployments each have their own origin, which must be listed in full; there are no wildcards.

`--var` holds for that one deployment; the next one takes the value in the file, which refuses everyone
until you change it. Preview and production share the account's daily limits.
`pnpm exec wrangler delete --env preview` removes the preview Worker with everything it stored.

## Production deployment

1. In `worker/wrangler.jsonc`, set the top-level `BRIDGE_ALLOWED_ORIGINS` to the exact origin of the web
   app, such as `https://YOUR-PROJECT.vercel.app`: no path, no slash at the end. Until then it refuses
   everyone.
2. Deploy, and look:

   ```sh
   pnpm exec wrangler deploy --env=""
   curl https://bridge-signalling.NAME.workers.dev/health    # {"status":"ok"}
   ```

3. In Vercel, set this for Production, and redeploy, because it is fixed when the app is built:

   ```dotenv
   NEXT_PUBLIC_BRIDGE_SERVER_URL=https://bridge-signalling.NAME.workers.dev
   ```

   A server address only: no `/ws`, no path. The Content Security Policy is made from it.
4. Pair two devices on one network, then on two. Then retire the old server.

**Going back.** Set the variable to the old server's address and redeploy the web app, or
`pnpm exec wrangler rollback --env=""` for an earlier version of the Worker. Keep the old server until you are
sure.

**Later deployments** cut every signalling socket. Browsers reconnect by themselves and resume their
sessions; transfers between devices are not touched.

## Settings

Variables are in `worker/wrangler.jsonc`, once for production (top level) and once for preview.

| Variable | Production | Meaning |
| --- | --- | --- |
| `BRIDGE_ALLOWED_ORIGINS` | your web app | Exact origins, separated by commas. Empty lets nobody in |
| `BRIDGE_TRUST_PROXY` | `true` | Believe `CF-Connecting-IP`. Right behind Cloudflare's edge, and nowhere else: `pnpm start:worker` sets `false` |
| `BRIDGE_DISCOVERY` | `off` | The radar. Never `server` in public: every visitor would see every other |
| `BRIDGE_STUN_URLS` | empty | See below |
| `BRIDGE_TURN_URLS` | empty | No relay is planned |
| `BRIDGE_TURN_SECRET` | not set | Only with TURN, and only by `pnpm exec wrangler secret put BRIDGE_TURN_SECRET` |

A wrong value answers every connection with `500`. Cloudflare's request logs stay off
(`observability`), because they hold visitors' addresses. `wrangler tail` shows them live: avoid it.

## Free limits

Cloudflare counts per account and day, from 00:00 UTC, and the first limit reached stops the service.

| Limit | A day | Quick pairing | Ordinary session | Enough for about |
| --- | --- | --- | --- | --- |
| SQLite rows written | 100,000 | 29 | 52 | **1,900 ordinary sessions**, 3,400 quick pairings |
| Durable Object requests | 100,000 | 15 | 30 | 3,300 ordinary sessions |
| Worker requests | 100,000 | 2 | 4 | 25,000 ordinary sessions |
| SQLite rows read | 5 million | not measured, a few dozen | | not the limit |
| Duration | 13,000 GB-s | not measured | | see below |
| Stored data | 5 GB in all | a few KB, deleted with the session | | not the limit |

**Plan with 1,900 at the very most, not 3,400.** Both are counts from `worker/test/budget.test.ts`, which adds up what
[Cloudflare's price list](https://developers.cloudflare.com/durable-objects/platform/pricing/) says
counts. They were never compared with Cloudflare's own meters. They assume:

- *Quick pairing*: two devices, each on its own address, 13 signals each way, over within five minutes,
  both leave properly. This is the least a pairing can cost.
- *Ordinary session*: two devices for half an hour, one of which drops and resumes twice and connects
  anew each time, and one more code.
- Nobody else uses the account's limits, nobody attacks, and no code is shown in vain. Codes nobody
  uses, further devices, wrong codes and the radar all cost more.

How it counts:

- **WebSocket messages**: 20 incoming ones are one Durable Object request; outgoing ones are free.
  Opening a socket is a request each for the Worker, the visitor's object and the room. Signals write
  nothing.
- **Heartbeats** are answered by Cloudflare without running the object. Its price list says such
  answers are not charged.
- **Alarms**: each one that runs is a request, and each one set is a row. An open session has one every
  5 minutes, to find vanished devices, and each visitor one an hour. Two devices connected for a whole
  day cost about 380 requests and 380 rows. Nothing else polls.
- **Duration** is the time objects run, each counted as 128 MB: 13,000 GB-s are about 100,000 seconds a
  day for all objects together. An object that waits with open sockets can hibernate and is not
  counted, and each event here takes a moment. So it should not be the limit; the metrics will tell.
- **Abuse**: a connection that does nothing costs 4 requests and 5 rows, a wrong code 2 and 3, and one
  refused for its rate still 1 and 1. One address that keeps to its limit of one connection a second
  uses up a day in about 5 hours. A script that ignores the limit needs at most 100,000 attempts, which
  can take minutes.

### CPU time

Three different limits, none of them measured on Cloudflare yet:

| Limit | Value | Applies to |
| --- | --- | --- |
| CPU for each HTTP request to the Worker | 10 ms on Workers Free | `worker/src/index.ts`: checks the address, origin and room number, and hands the socket on |
| CPU for each call of a Durable Object | 30 s by default | Everything else: each connection, message and alarm in `room.ts`, `visitor.ts` and `radar.ts`, including parsing and hashing |
| Duration of all Durable Objects | 13,000 GB-s a day | Time running, not CPU time |

So the 10 ms cover only the light part. Past them Cloudflare answers with error 1102, and the metrics
show "Exceeded CPU limit". Sources: [Workers](https://developers.cloudflare.com/workers/platform/limits/#cpu-time),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/).

### When a limit is reached

What people notice when a limit is reached:

| Used up | New visitors | People already connected |
| --- | --- | --- |
| Durable Object requests, or rows | "Bridge has too many visitors right now. Try again later." | Open connections between devices, and their transfers, go on. Adding, reconnecting or repairing one can fail until midnight UTC: past the limit for rows, Cloudflare starts no object at all, not even one that is only asleep |
| Worker requests | Cloudflare answers with error 1027. The page says it is still reaching the server, and after 90 s that it could not | The same |

Nothing is charged, and nothing is upgraded by itself. Cleaning up waits too: a session that ends
meanwhile can stay stored until its alarm runs or its room number is next used.

## Known limits of this design

- **One hostile visitor can use up a day.** Every request counts, also one that is refused, and
  100,000 are soon sent. Code cannot prevent that: it runs after the request was counted. Blocking
  earlier takes a rate limiting rule, which Cloudflare offers only for a domain of your own, not for
  `workers.dev`. Nothing leaks and nothing is charged, but Bridge stands still until midnight UTC.
- **No relay, so not every pair of devices can connect.** Without STUN and TURN, two devices connect
  only where they reach each other directly, in practice on one ordinary network. STUN helps across many
  home networks, never all: symmetric NAT, many mobile networks and strict firewalls need a TURN relay,
  and none is included. STUN's operator sees your users' addresses, so choose one deliberately and
  add it to the privacy text. Bridge tells people when two devices cannot connect.
- Vercel Hobby is for personal, non-commercial use.

## Before opening it to the public

- [x] Every behaviour of the Rust server, hibernation, restarts, limits and overload: local tests.
- [ ] The probe says PASS on every line against the preview Worker, from two networks.
- [ ] CPU time of the Worker's HTTP requests stays below 10 ms for the 99th percentile, with no "Exceeded
  CPU limit". Calls of Durable Objects have [another limit](#cpu-time).
- [ ] Pairing on one network and on two; on a phone that locks and comes back.
- [ ] A deployment during a session: both devices resume.
- [ ] Requests, rows and duration in the metrics after a day match [the table](#free-limits).
- [ ] Physical devices ([BROWSER_COMPATIBILITY.md](BROWSER_COMPATIBILITY.md)).
- [ ] You accept that one hostile visitor can stop the service for a day.

## Previous plan: Render

Kept for going back, and because the check with two networks is described here. Not needed for
Cloudflare.

Use the free Vercel Hobby project for the Next.js frontend and a free Render web service for the existing Rust/Axum signalling server.

- Frontend: Vercel Hobby, project root `web`, using its generated `*.vercel.app` hostname.
- Signalling: Render free Rust web service, using the repository's `render.yaml`.
- Browser signalling: direct secure WebSocket from the Vercel origin to the Render `onrender.com` hostname.
- Origin protection: set `BRIDGE_ALLOWED_ORIGINS` on Render to the exact Vercel production origin.
- Discovery: disabled for the public beta.
- TURN: not included. Do not enable public TURN until a separately hosted relay has abuse controls.

This avoids buying a domain or VPS. It is an experimental beta topology, not a production uptime promise.

### How the two halves connect on Render

With `NEXT_PUBLIC_BRIDGE_SERVER_URL` set at build time, the browser opens both sockets (session and
radar) straight to that server, the Content Security Policy adds exactly its `https` and `wss`
origins, and Next proxies nothing. Unset, local development is as before: same origin, `/ws` and
`/health` proxied to `BRIDGE_SERVER_URL`.

The value is a server address only (`https://name.onrender.com`): no path, query, user name or
wildcard. The build fails on anything else, and a Vercel build fails without an `https` address.
Preview deployments have their own origins, which the server refuses unless listed.

### Vercel setup

Create a project from `pikacoder44/Bridge`:

| Setting | Value |
| --- | --- |
| Framework | Next.js |
| Root directory | `web` |
| Install command | `pnpm install --frozen-lockfile` |
| Build command | `pnpm build` |
| Output directory | default |

Set before building:

```dotenv
NEXT_PUBLIC_BRIDGE_SERVER_URL=https://YOUR-RENDER-SERVICE.onrender.com
```

Use the exact Render hostname and do not append `/ws`. Changing it needs a new build. Vercel supplies HTTPS and a `vercel.app` hostname; no custom domain is required.

Vercel supports WebSockets in Functions, but this architecture keeps the existing Rust service on Render rather than porting it to a Vercel function:
- https://vercel.com/docs/functions/websockets
- https://vercel.com/docs/plans/hobby

### Render setup

Create a Render Blueprint from `render.yaml`. It builds the Rust crate under `server/` and checks
`/health`. Render assigns `PORT`; the server then listens on `0.0.0.0`. Do not set `BRIDGE_BIND`
there, as it takes precedence.

After creation, copy the exact Render hostname and set:

```dotenv
BRIDGE_ALLOWED_ORIGINS=https://YOUR-PROJECT.vercel.app
```

`render.yaml` configures neither STUN nor TURN. Without them two devices connect only where they can
reach each other directly and resolve each other's local names, which in practice means one ordinary
network. `BRIDGE_STUN_URLS` helps across networks; whoever runs that server sees your users' IP
addresses, so choose it deliberately and say so in the privacy text.

Keep `BRIDGE_DISCOVERY=off`, `BRIDGE_TRUST_PROXY=false`, and TURN unconfigured until the check below.

### Turning on per-visitor limits

Until this is done, one visitor can stop everyone else from pairing
([SECURITY.md](SECURITY.md#m1-pairing-denial-of-service-open-until-visitors-are-told-apart)).
What Render is documented to do is there too. This measures whether it does, on a throwaway service, so
that nothing public changes before the answer is known.

You need two computers on two networks (home and a phone hotspot; the phone's own Wi-Fi off, or it may
share the home connection), each with Node 22.1 or later and this repository or a copy of
`scripts/probe-limits.mjs`. Both at once: one computer that changes networks drops the sessions. The
commands are the same in PowerShell and in a Linux or macOS shell.

1. In Render create a second free web service from the same repository and the branch to be tested.
   Do not use the Blueprint, which would manage the real service. Root directory `server`, build
   command `cargo build --release --locked`, start command `./target/release/bridge-server`, health
   check `/health`, and:

   ```dotenv
   BRIDGE_ALLOWED_ORIGINS=https://probe.invalid
   BRIDGE_DISCOVERY=off
   BRIDGE_TRUST_PROXY=true
   BRIDGE_CLIENT_IP_HEADER=cf-connecting-ip
   ```

2. On the first network run

   ```sh
   node scripts/probe-limits.mjs https://TEST-NAME.onrender.com https://probe.invalid
   ```

   It waits up to 90 s for a sleeping service, then prints two lines with PASS and the command for the
   second network, with a pairing code in it. Leave it running.
3. Look up the first network's public IPv4 address (any "what is my IP" page there; not the one
   `ipconfig` shows). Within ten minutes of step 2, on the second network, run the printed command with
   that address in place of `FIRST-ADDRESS`:

   ```sh
   node scripts/probe-limits.mjs https://TEST-NAME.onrender.com https://probe.invalid --other CODE FIRST-ADDRESS
   ```

   It prints three lines with PASS and ends. The first then prints its third PASS and ends too.
4. Wait three minutes, and run steps 2 and 3 again. Everything must pass again.
5. The service's log must not contain "all such requests count as one visitor".
6. Delete the test service.

| Line | Shows |
| --- | --- |
| one visitor gets 20 sessions, whatever it claims | Repeated connections are one visitor; a forged `X-Forwarded-For` or `True-Client-IP` buys nothing |
| a forged CF-Connecting-IP gets no more | The trusted header cannot be forged. `refused with 403` is what Render documents; `ignored` means it was replaced |
| the second network finished | Every check there passed while the first held its sessions |
| another visitor gets a session while the first has none left | Two visitors are told apart, and one cannot use up the other's |
| ... cannot pass for the first visitor | Nobody can be impersonated, or locked out in someone's name |
| Step 4 | Sessions are given back |

Both commands exit with 0 only if everything passed, 130 after Ctrl-C and 1 otherwise. Any FAIL means
that it is not shown, whatever the other lines say. "Cannot tell" means that an answer was no evidence
either way: an HTTP error, a timeout (15 s), a dropped connection. Find out why, wait three minutes
(seven if a computer lost its network during step 3) and start again at step 2.

A code expires after ten minutes, and the sessions with it. So the second network joins one of the
first's sessions and asks through it, before and after its own checks, whether the server still counts
all 20. The first looks at its connections and asks the server for one more, which must be refused.

What it cannot see: whether FIRST-ADDRESS is right (a wrong one makes the two "cannot pass" lines
easier to pass; step 2 tries forged headers without it), what the service's variables are, and how
visitors on IPv6 are told apart, since it uses IPv4 whenever the server has it. Two networks are also
only two: check in step 1 that the header is `cf-connecting-ip`.

Only if every line says PASS, set on the real service, both together:

```dotenv
BRIDGE_CLIENT_IP_HEADER=cf-connecting-ip
BRIDGE_TRUST_PROXY=true
```

**Never set the second without the first.** The default header is `X-Forwarded-For`, which on Render
would give all visitors together 20 sessions. Then repeat steps 2 and 3 there, with the real origin;
if a line fails, set `BRIDGE_TRUST_PROXY=false` again. Meanwhile, and for a few minutes after,
nobody else on the first network can start a session there.

The probe opens about 30 sockets and does not try the limits of the whole server (5000 sessions,
10,000 sockets). Those do not depend on Render and are covered by the server's tests. Whether a free
instance has the memory for that many is not known.

This is only for a public web service behind Cloudflare. A paid service that also takes
private-network traffic receives that header from its callers unchecked.

Render free services sleep after 15 minutes without inbound traffic, can restart at any time, and have ephemeral filesystems. Active WebSocket messages may keep a connection awake, but idle service cold starts and restarts remain expected. In-memory pairing sessions are lost on restart:
- https://render.com/docs/free
- https://render.com/docs/websocket

### Before opening it to the public

| Issue | State | Effect |
| --- | --- | --- |
| M1, session exhaustion | **Blocks opening to the public.** Fixed in code, but only where visitors are told apart, which is off here | With `BRIDGE_TRUST_PROXY=false` limits are shared: one visitor got 306 sessions and the next was refused. Held sessions can fill the table of 5000 |
| M2, shared rate limit | Open in this configuration | A flood locks everyone out while it lasts |
| L6, relay abuse | Open; not exposed while TURN is unset | With TURN set, 40 of 40 new sessions received credentials |
| Cold start | Handled, untested on Render | The page says it is still reaching the server and retries for 90 s |
| Trusted proxy | Untested on Render | [The check](#turning-on-per-visitor-limits) has not been run |

Never set `BRIDGE_DISCOVERY=server` on a public server: every visitor would see every other.

### Honest free-tier limitations

- This is a limited test deployment, not reliable 24/7 production hosting.
- Render restarts and sleep discard pairing sessions, which live in memory.
- No public TURN relay. Restrictive networks will prevent connections.
- Free-tier quotas can pause or restrict service.
- Vercel Hobby is for personal, non-commercial use; review its terms before a commercial launch.

### Pre-deploy checks

Done locally (page and signalling server on different origins, the server behind TLS):

- [x] Session and radar sockets use the configured server.
- [x] Content Security Policy names only that server.
- [x] `/health` answers, the upgrade succeeds, another origin gets 403.

On the real services:

- [ ] Set `BRIDGE_ALLOWED_ORIGINS` on Render and `NEXT_PUBLIC_BRIDGE_SERVER_URL` on Vercel.
- [ ] `/health` returns 200; an unapproved origin is refused.
- [ ] Pair from the same network and from separate networks; record failures.
- [ ] Restart the Render service while paired; try again after it has slept.
- [ ] Radar unavailable and no TURN credentials issued.
- [ ] Physical-device checks ([BROWSER_COMPATIBILITY.md](BROWSER_COMPATIBILITY.md)).

### Upgrade path

When funds become available, move signalling to an always-on host and add a dedicated Coturn relay with TLS, private/host-address deny rules, per-client credential issuance limits, bandwidth caps and monitoring. A custom domain remains optional; Vercel and Render hostnames can be retained for a beta.
