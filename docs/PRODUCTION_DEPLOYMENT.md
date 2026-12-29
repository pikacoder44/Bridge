# Production deployment preparation

Status: preparation only. No infrastructure, DNS, domain, TLS certificate, relay, or public service has been provisioned.

This runbook describes a conservative first deployment for Bridge. It is deliberately separate from
`deploy/README.md`, which documents the existing local HTTPS/Caddy setup. Do not use the local
`tls internal` Caddyfile as a public production configuration.

## Recommended first deployment

Use one small, public, x86-64 Linux VPS initially:

- Ubuntu 24.04 LTS (or another supported LTS release).
- At least 2 shared vCPUs, 4 GB RAM, and 40 GB SSD/NVMe.
- A public IPv4 address and working global IPv6 configuration if IPv6 is enabled.
- A provider firewall that supports both TCP and UDP rules.
- A domain with DNS control.
- Caddy with a publicly trusted ACME certificate.
- Next.js and the Rust/Axum signalling server bound to loopback and managed by systemd.
- Coturn on the same VPS initially, with a dedicated hostname such as `turn.example.com`.

A single host is suitable for an early, low-traffic beta, not a high-availability promise. Monitor CPU,
RAM, disk, network traffic, relay allocations and outbound bandwidth. Move TURN to a separate host
when relay traffic competes with the web/signalling service or when abuse isolation is needed.

## Before buying anything

1. Pick and register a domain. Check the exact renewal price, not only a first-year promotion.
2. Check that the registrar accepts a payment method available to you and that the final checkout
   price, taxes and currency conversion are acceptable.
3. Check the VPS provider's identity verification, payment methods, data-centre locations, IPv4
   charges, included transfer, abuse policy and UDP support before creating a server.
4. Do not pay for a managed database, object storage, Redis, Kubernetes or a CDN for the current MVP.
   Bridge has no database or permanent file-storage requirement.
5. Do not expose the existing local development HTTPS setup to the internet.

## DNS plan

After the VPS has been created and its public addresses are known, create:

| Name | Record | Value |
| --- | --- | --- |
| `@` or `app` | A | VPS public IPv4 |
| `@` or `app` | AAAA | VPS global IPv6, only if correctly configured and reachable |
| `turn` | A | VPS public IPv4 |
| `turn` | AAAA | VPS global IPv6, only if Coturn and firewall support it |

Choose one canonical web hostname (for example, `bridge.example.com`) and use it consistently.
Do not publish an AAAA record until IPv6 ingress, Caddy, Rust and Coturn have all been tested over
IPv6. Keep the TURN hostname DNS-only; ordinary HTTP reverse-proxy/CDN proxying does not proxy
Coturn's UDP relay ports.

## Application configuration

Set secrets in a root-readable environment file outside the repository. Never commit `.env`, TURN
secrets, TLS private keys, or provider credentials.

Minimum web/signalling environment:

```dotenv
PORT=3000
BRIDGE_BIND=127.0.0.1:8080
BRIDGE_ALLOWED_ORIGINS=https://bridge.example.com
BRIDGE_TRUST_PROXY=true
BRIDGE_DISCOVERY=off
RUST_LOG=info
```

- `BRIDGE_TRUST_PROXY=true` is safe only when the public reverse proxy is the only route to the
  application and overwrites the client-address header. Do not put an unconfigured CDN or second
  proxy in front of Caddy.
- Keep `BRIDGE_DISCOVERY=off` for the first public beta. The current network scope is based on
  public addresses, not household identity; carrier NAT, offices, VPNs and shared networks can put
  unrelated users together. Re-enable radar only after its public threat model and abuse controls
  are improved.
- Set the exact public origin. Do not use wildcard origins.
- Keep Next.js and Rust bound to loopback. Expose only Caddy's HTTPS listener and the explicitly
  required TURN ports.

For TURN, generate a long random secret on the server (for example, `openssl rand -hex 32`) and
use the same value for Coturn's `static-auth-secret` and `BRIDGE_TURN_SECRET`. Example:

```dotenv
BRIDGE_TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp
BRIDGE_TURN_SECRET=REPLACE_WITH_RANDOM_SECRET
BRIDGE_TURN_TLS=--tls-listening-port=5349
BRIDGE_TURN_CERT=/etc/letsencrypt/live/turn.example.com/fullchain.pem
BRIDGE_TURN_KEY=/etc/letsencrypt/live/turn.example.com/privkey.pem
```

Use a certificate whose SAN includes `turn.example.com`. The private key must be readable by
Coturn's unprivileged process without making it world-readable. Arrange a safe renewal/reload hook.
Do not copy the local Caddy internal CA certificate to production devices.

## Public reverse proxy

Use a production Caddy configuration with automatic public TLS, not `tls internal`. It should:

- Serve only the canonical HTTPS hostname.
- Route `/ws` and `/health` to Rust on loopback.
- Route all other paths to Next.js on loopback.
- Preserve WebSocket upgrade support.
- Overwrite forwarded client-address headers; do not trust arbitrary incoming
  `X-Forwarded-For` values.
- Set HSTS only after HTTPS and all subdomains covered by the policy are confirmed to work.
- Avoid logging request bodies, pairing codes, tokens, TURN credentials or sensitive query strings.
- Expose no Caddy admin API publicly.

Do not blindly copy `deploy/Caddyfile`: it uses an internal CA for local development and must be
replaced for production. Do not enable `BRIDGE_TRUST_PROXY` until the real production proxy path has
been tested with forged-header probes.

## Firewall

Allow only what is needed:

| Port | Protocol | Purpose |
| --- | --- | --- |
| 22 | TCP | SSH; restrict source addresses where practical |
| 80 | TCP | ACME HTTP challenge and HTTPS redirect |
| 443 | TCP | Public Bridge web app and WebSocket |
| 3478 | UDP/TCP | TURN |
| 5349 | TCP | TURN over TLS |
| 49160-49259 | UDP | Coturn relay allocation range |

Do not expose Next.js port 3000, Rust port 8080, Caddy admin, database ports, or Docker's remote API.
If IPv6 is enabled, apply equivalent firewall policy to IPv6; an IPv4-only firewall is insufficient.

## TURN is a separate abuse and cost risk

The current repository's security review explicitly leaves public relay abuse open (L6). Before
enabling public TURN:

1. Keep Coturn's private, loopback, link-local, multicast and special-use peer-deny rules.
2. Add deny rules for the VPS's own public IPv4 and its global IPv6 prefix, so the relay cannot be
   used to reach services on the host or neighbouring infrastructure.
3. Leave `BRIDGE_TURN_ALLOW_IP` unset on a public relay. That override is for controlled LAN tests.
4. Keep time-limited authenticated credentials and quotas.
5. Add a real per-client limit on session creation before issuing relay credentials. The current
   six-hour credentials and global Coturn quota do not adequately prevent many clients from
   consuming the relay.
6. Set and test a bandwidth cap (`--bps-capacity`) and provider-level traffic alerts/limits.
7. Monitor allocations, bytes relayed, rejected peers, quota use and monthly egress.
8. Test that relay access cannot reach the host, private networks, metadata endpoints, or other
   unintended destinations over IPv4 and IPv6.

Do not advertise TURN as available until these controls are implemented and tested. If relay abuse
cannot be controlled, launch the web/signalling service with TURN disabled and clearly explain that
some restrictive networks may fail to connect.

## Deployment shape

Build the application from a pinned Git commit on the VPS or in a trusted CI pipeline. Run the
production Next.js process and Rust binary as separate unprivileged systemd services. Give each
service only the environment and filesystem permissions it needs. Use a dedicated deploy account;
keep SSH key-only, disable password/root SSH login after verifying an alternate session, and apply
security updates.

Do not run the app as root. Do not expose Docker's socket to either app process. Coturn may run in
Docker with host networking as in the current compose file, but review the final rendered command and
firewall rules on the production host before starting it.

## Pre-launch gates

- [ ] Domain registration and renewal price confirmed; DNS under your control.
- [ ] VPS payment, identity verification, region, IPv4, bandwidth and UDP support confirmed.
- [ ] Fresh server; firewall default-deny inbound; SSH hardened.
- [ ] Publicly trusted TLS for web and TURN hostnames.
- [ ] Caddy production config reviewed; local internal-CA config not reused.
- [ ] Rust and Next loopback-only; exact origin allow-list.
- [ ] Radar remains off for public beta.
- [ ] Proxy client-IP handling tested against forged and duplicate forwarded headers.
- [ ] M1 session-exhaustion risk addressed or explicitly bounded by edge limits.
- [ ] Public TURN L6 abuse controls, bandwidth cap and host-address deny rules implemented and tested.
- [ ] IPv4 and IPv6 firewall parity verified; unused AAAA records absent.
- [ ] Health checks, service restart policy, log rotation and disk monitoring configured.
- [ ] No secrets in Git, build output, browser bundles or logs.
- [ ] Pairing, file transfer, text/link, reconnect and TURN fallback tested from genuinely external
      networks and physical devices.
- [ ] Browser compatibility claims remain limited to the platforms actually tested.
- [ ] Privacy policy, contact details, abuse contact and service limitations reviewed.
- [ ] Backout procedure tested; DNS TTL lowered before cutover.

## Rollback

Keep the previous known-good application build and environment file. Roll back by switching the
systemd release symlink/build, restarting the two application services, and checking `/health`,
WebSocket pairing and a small file transfer. If TURN is implicated, disable its advertised URLs and
stop Coturn rather than leaving an unsafe public relay running. Do not delete user browser state or
trusted-device data as part of a server rollback.

## Launch scope

The first public release should be an explicitly labelled limited beta. Do not claim universal
desktop/mobile compatibility: the current compatibility report says physical Windows, macOS,
iPhone, iPad and Android devices have not been covered by the formal matrix. Test those devices
before making platform-wide support claims.
