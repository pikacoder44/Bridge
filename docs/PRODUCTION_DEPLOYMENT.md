# Free-first deployment preparation

Status: preparation only. No account, domain, DNS, paid service, secret, or public deployment has been created.

## Proposed architecture

Use the free Vercel Hobby project for the Next.js frontend and a free Render web service for the existing Rust/Axum signalling server.

- Frontend: Vercel Hobby, project root `web`, using its generated `*.vercel.app` hostname.
- Signalling: Render free Rust web service, using the repository's `render.yaml`.
- Browser signalling: direct secure WebSocket from the Vercel origin to the Render `onrender.com` hostname.
- Origin protection: set `BRIDGE_ALLOWED_ORIGINS` on Render to the exact Vercel production origin.
- Discovery: disabled for the public beta.
- TURN: not included. Do not enable public TURN until a separately hosted relay has abuse controls.

This avoids buying a domain or VPS. It is an experimental beta topology, not a production uptime promise.

## How the two halves connect

With `NEXT_PUBLIC_BRIDGE_SERVER_URL` set at build time, the browser opens both sockets (session and
radar) straight to that server, the Content Security Policy adds exactly its `https` and `wss`
origins, and Next proxies nothing. Unset, local development is as before: same origin, `/ws` and
`/health` proxied to `BRIDGE_SERVER_URL`.

The value is a server address only (`https://name.onrender.com`): no path, query, user name or
wildcard. The build fails on anything else, and a Vercel build fails without an `https` address.
Preview deployments have their own origins, which the server refuses unless listed.

## Vercel setup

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

## Render setup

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

## Turning on per-visitor limits

Until this is done, one visitor can stop everyone else from pairing
([SECURITY.md](SECURITY.md#m1-pairing-denial-of-service-open-until-visitors-are-told-apart)).
What Render is documented to do is there too. This measures whether it does, on a throwaway service, so
that nothing public changes before the answer is known.

You need two networks (home and a phone hotspot) and Node 22 or later on both.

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

2. On the first network, look up its public address (any "what is my IP" page) and run
   `node scripts/probe-limits.mjs https://TEST-NAME.onrender.com https://probe.invalid`.
   Leave it running.
3. On the second network, meanwhile, run
   `node scripts/probe-limits.mjs https://TEST-NAME.onrender.com https://probe.invalid --other FIRST-ADDRESS`.
4. Press Ctrl-C on the first, wait two minutes, and run step 2 again. It must pass again.
5. The service's log must not contain "all such requests count as one visitor".
6. Delete the test service.

| Line | Shows |
| --- | --- |
| one visitor gets 20 sessions, whatever it claims | Repeated connections are one visitor; forged headers buy nothing |
| a forged CF-Connecting-IP gets no more | The trusted header cannot be forged. Expect `refused` |
| another visitor gets a session while the first has none left | Two visitors are told apart, and one cannot use up the other's |
| ... cannot pass for the first visitor | Nobody can be impersonated, or locked out in someone's name |
| Step 4 | Sessions are given back |

Only if every line says PASS, set on the real service, both together:

```dotenv
BRIDGE_CLIENT_IP_HEADER=cf-connecting-ip
BRIDGE_TRUST_PROXY=true
```

**Never set the second without the first.** The default header is `X-Forwarded-For`, which on Render
would give all visitors together 20 sessions. Then repeat steps 2 and 3 there, with the real origin;
if a line fails, set `BRIDGE_TRUST_PROXY=false` again.

The probe opens about 25 sockets and does not try the limits of the whole server (5000 sessions,
10,000 sockets). Those do not depend on Render and are covered by the server's tests. Whether a free
instance has the memory for that many is not known.

This is only for a public web service behind Cloudflare. A paid service that also takes
private-network traffic receives that header from its callers unchecked.

Render free services sleep after 15 minutes without inbound traffic, can restart at any time, and have ephemeral filesystems. Active WebSocket messages may keep a connection awake, but idle service cold starts and restarts remain expected. In-memory pairing sessions are lost on restart:
- https://render.com/docs/free
- https://render.com/docs/websocket

## Before opening it to the public

| Issue | State | Effect |
| --- | --- | --- |
| M1, session exhaustion | **Blocks opening to the public.** Fixed in code, but only where visitors are told apart, which is off here | With `BRIDGE_TRUST_PROXY=false` limits are shared: one visitor got 306 sessions and the next was refused. Held sessions can fill the table of 5000 |
| M2, shared rate limit | Open in this configuration | A flood locks everyone out while it lasts |
| L6, relay abuse | Open; not exposed while TURN is unset | With TURN set, 40 of 40 new sessions received credentials |
| Cold start | Handled, untested on Render | The page says it is still reaching the server and retries for 90 s |
| Trusted proxy | Untested on Render | [The check](#turning-on-per-visitor-limits) has not been run |

Never set `BRIDGE_DISCOVERY=server` on a public server: every visitor would see every other.

## Honest free-tier limitations

- This is a limited test deployment, not reliable 24/7 production hosting.
- Render restarts and sleep discard pairing sessions, which live in memory.
- No public TURN relay. Restrictive networks will prevent connections.
- Free-tier quotas can pause or restrict service.
- Vercel Hobby is for personal, non-commercial use; review its terms before a commercial launch.

## Pre-deploy checks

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

## Upgrade path

When funds become available, move signalling to an always-on host and add a dedicated Coturn relay with TLS, private/host-address deny rules, per-client credential issuance limits, bandwidth caps and monitoring. A custom domain remains optional; Vercel and Render hostnames can be retained for a beta.
