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

## Required frontend change

The browser currently opens `/ws` on the page's own hostname. A Vercel frontend and a separately hosted Rust service require an explicit WebSocket endpoint. The frontend must support `NEXT_PUBLIC_BRIDGE_SERVER_URL`; when unset, same-origin local development must remain unchanged. The Content Security Policy must allow only the configured signalling HTTPS/WSS origin.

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

Use the exact Render hostname and do not append `/ws`. Vercel supplies HTTPS and a `vercel.app` hostname; no custom domain is required.

Vercel supports WebSockets in Functions, but this architecture keeps the existing Rust service on Render rather than porting it to a Vercel function:
- https://vercel.com/docs/functions/websockets
- https://vercel.com/docs/plans/hobby

## Render setup

Create a Render Blueprint from `render.yaml`. The service builds the existing Rust crate under `server/`, listens on Render's public service port, and uses `/health` for health checks.

After creation, copy the exact Render hostname and set:

```dotenv
BRIDGE_ALLOWED_ORIGINS=https://YOUR-PROJECT.vercel.app
```

Keep `BRIDGE_DISCOVERY=off`, `BRIDGE_TRUST_PROXY=false`, and TURN unconfigured. Do not enable trust-proxy without testing Render's forwarded-address behaviour and forged-header handling.

Render free services sleep after 15 minutes without inbound traffic, can restart at any time, and have ephemeral filesystems. Active WebSocket messages may keep a connection awake, but idle service cold starts and restarts remain expected. In-memory pairing sessions are lost on restart:
- https://render.com/docs/free
- https://render.com/docs/websocket

## Honest free-tier limitations

- This is a limited test deployment, not reliable 24/7 production hosting.
- First connections after idle may wait for a cold start.
- Render restarts can discard active in-memory pairing sessions.
- No public TURN relay is included. STUN-assisted direct connections are best-effort; restrictive NATs/firewalls may prevent connections.
- Free-tier quotas can pause or restrict service.
- Vercel Hobby is for personal, non-commercial use; review its terms before a commercial launch.

## Pre-deploy checks

- [ ] Add explicit configurable WebSocket endpoint support to both session and radar clients.
- [ ] Add the configured Render HTTPS/WSS origin to the frontend CSP.
- [ ] Set exact `BRIDGE_ALLOWED_ORIGINS` on Render.
- [ ] Set `NEXT_PUBLIC_BRIDGE_SERVER_URL` on Vercel before build.
- [ ] Verify Render health check returns 200.
- [ ] Test pairing from separate networks and reject an unapproved Origin.
- [ ] Test Render restart while paired and verify recovery behaviour.
- [ ] Test direct WebRTC transfer on multiple networks; document failures without TURN.
- [ ] Keep radar disabled and public TURN unconfigured.
- [ ] Run lint, type checks, unit tests, Rust tests and production build.
- [ ] Complete physical-device checks before claiming platform-wide compatibility.

## Upgrade path

When funds become available, move signalling to an always-on host and add a dedicated Coturn relay with TLS, private/host-address deny rules, per-client credential issuance limits, bandwidth caps and monitoring. A custom domain remains optional; Vercel and Render hostnames can be retained for a beta.
