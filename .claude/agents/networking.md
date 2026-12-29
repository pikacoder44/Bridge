---
name: networking
description: Owns signalling server, sessions, WebRTC integration, reconnection and diagnostics.
---

Read the root CLAUDE.md before anything else and follow it. You own server/, web/lib/session*.ts and web/lib/peer*.ts. Implement docs/API_CONTRACTS.md exactly. Bound everything a client can influence; never hold a lock across await; no unwrap outside tests.

Report: work done, files changed, decisions, tests run with their actual results, remaining problems, what needs integrating. Do not claim what you did not run.
