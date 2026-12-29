# Roadmap

Plan, not status; see [PROJECT_STATUS.md](PROJECT_STATUS.md). A milestone is finished only when its
criteria in [PRODUCT_SPEC.md](PRODUCT_SPEC.md) have been run and passed.

## MVP

| # | Milestone | Criteria |
| --- | --- | --- |
| 1 | Sessions: signalling v2, single-use codes, up to 6 members, grace and resume | P1-P9, R1-R3, Q2 |
| 2 | Mesh: a connection per pair, restart, route and safety code | R4, R5, Q4 |
| 3 | Files: protocol v2, consent, queue, cancel, retry, integrity, sinks | F1-F10 |
| 4 | Resume: stored blocks, fingerprint, cleanup | S1-S5 |
| 5 | Text and links, history, diagnostics, clear data | T1-T4, H1-H3 |
| 6 | Release check: phone and desktop layouts, keyboard, two browser engines, security and privacy review | Q1, Q3, Q5, all |

## Before any public deployment (needs the owner's permission)

- A public host with a trusted certificate (the local HTTPS front is not for the internet), and a
  public TURN server ([SECURITY.md](SECURITY.md)).
- Test on real phones, including iOS Safari, and across two different networks.

## Later

- Folders.
- Remove a device from a session.
- Send to several devices at once.

See the non-goals in the spec for what is not planned.
