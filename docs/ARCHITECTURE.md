# Architecture

```
 Browser A ── /ws ──▶ Next.js ──▶ Rust server ◀── Next.js ◀── /ws ── Browser B (… up to 6)
     ▲                              signalling only                        ▲
     └──── one WebRTC DataChannel per pair: files and text, DTLS ──────────┘
                     direct, or through a TURN relay when it must be
```

| Part | Path | Responsibility |
| --- | --- | --- |
| Server: routes, startup | `server/src/lib.rs`, `main.rs` | HTTP, log filter, periodic sweep |
| Server: sessions | `server/src/state.rs` | Members, codes, resume tokens, grace |
| Server: sockets | `server/src/socket.rs` | One task per connection, deadlines |
| Server: limits, config | `limits.rs`, `config.rs`, `codes.rs` | Rate limits, TURN credentials, ids |
| Session | `web/lib/session.ts`, `peer.ts` | Signalling client, peer connections, reconnect, diagnostics |
| Transfer engine | `web/lib/transfer.ts` | Protocol v2, consent, flow control, resume, hashing. No DOM or WebRTC |
| Storage | `web/lib/store.ts`, `sink.ts` | IndexedDB blocks, history, saving files |
| Contracts | `web/lib/protocol.ts`, `types.ts` | Wire schemas, the interface the UI renders |
| UI | `web/app`, `web/components` | Renders the session snapshot |

## Decisions

See [DECISIONS.md](DECISIONS.md) for product choices. Engineering notes:

- **One origin.** Next.js proxies `/ws` and `/health` to Rust, so the browser needs no server
  address and LAN testing exposes one port.
- **Full mesh.** One connection per pair of members. The member with the smaller id makes offers, so
  offers cannot collide. A file goes to one chosen member.
- **The engine outlives the connection.** One `TransferEngine` per member: losing the channel pauses
  transfers, the next channel re-offers them.
- **Flow control on stored bytes.** At most 8 MiB unacknowledged, so a slow disk bounds memory and
  the progress bar is honest.
- **Losing a peer.** WebRTC can take 30 s to give up on a vanished device, so server presence and
  ICE state are combined.
- **Bind to 127.0.0.1, not localhost.** Firefox gathers no ICE candidates on a page loaded over
  `::1`.
