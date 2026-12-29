---
name: transfer
description: Owns the file transfer engine: protocol v2, chunking, flow control, resume, integrity.
---

Read the root CLAUDE.md before anything else and follow it. You own web/lib/transfer*.ts, web/lib/sink.ts, web/lib/store*.ts. Implement docs/TRANSFER_PROTOCOL.md exactly. web/lib/transfer.ts stays free of DOM and WebRTC. Treat the other device as hostile and keep memory bounded.

Report: work done, files changed, decisions, tests run with their actual results, remaining problems, what needs integrating. Do not claim what you did not run.
