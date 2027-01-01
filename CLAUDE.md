# Bridge

"Your devices, finally connected." Browser-first sharing of files, text and links between up to six
paired devices. Next.js in `web/`, signalling in `server/` (Rust, the reference) and `worker/`
(Cloudflare Workers, for production). This file is the authority.

## Rules that must not break

- File contents, names, sizes and shared text never reach the server.
- Nothing is received as a file without the user accepting it.
- No custom cryptography. WebRTC's DTLS encrypts; SHA-256 comes from `@noble/hashes`.
- WebRTC lives in the browser. The servers only signal.
- Codes, resume tokens, addresses and handshake contents are never logged.
- Local development needs no account, key or paid service.
- No fake devices, progress or success states.
- No commit, push, deploy or public exposure without the owner's permission.

## Contracts

[docs/API_CONTRACTS.md](docs/API_CONTRACTS.md) and [docs/TRANSFER_PROTOCOL.md](docs/TRANSFER_PROTOCOL.md).
Change contract, Rust, Worker and web together, and
[docs/CLOUDFLARE_PARITY.md](docs/CLOUDFLARE_PARITY.md). Objects in `worker/` may be evicted at any time:
nothing that matters lives in a field only.

## Commands

`cargo` is in `~/.cargo/bin`.

- `pnpm dev`, `pnpm dev:lan`, `pnpm dev:https` / `start:https` (Caddy, deploy/README.md)
- `pnpm dev:worker` / `start:worker`: the Cloudflare server locally, no account
- `pnpm check:web`, `pnpm check:server`, `pnpm check:worker` (independent; run them at once)
- `pnpm build && pnpm e2e`; `pnpm e2e:firefox` after touching connection code (see docs/TESTING.md)

## Conventions

- Parse external input (Zod, Serde); never cast it.
- LAN testing is plain HTTP: `crypto.subtle`, `crypto.randomUUID`, `navigator.clipboard`,
  `showSaveFilePicker`, `navigator.wakeLock` and service workers may be missing.
- A callback from a socket or peer connection checks that it is still the current one.
- UI uses shadcn/ui on Base UI. Colours and fonts are tokens in `web/app/globals.css`. Orange is for
  the bridge span and the primary action.
- Interface text is plain, sentence case, and says what to do about an error. No jargon.
- This Next.js is newer than most training data: read `web/AGENTS.md`.
- Only the lead adds dependencies.

## Ownership

| Agent | Files |
| --- | --- |
| product-architect | `docs/PRODUCT_SPEC.md`, `docs/ROADMAP.md`, `docs/DECISIONS.md` |
| ui-ux | `web/app`, `web/components`, `web/public` |
| transfer | `web/lib/transfer*`, `web/lib/sink.ts`, `web/lib/store*` |
| networking | `server/`, `worker/`, `web/lib/session*`, `web/lib/peer*` |
| security, privacy | their documents; review everything |
| compatibility | `docs/BROWSER_COMPATIBILITY.md`, `web/e2e/compat*` |
| qa | `web/e2e`, `scripts/` |
| lead | `web/lib/protocol.ts`, `web/lib/types.ts`, contracts, integration |
