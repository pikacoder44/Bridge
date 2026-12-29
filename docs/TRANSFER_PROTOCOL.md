# Transfer protocol, version 2

One negotiated, ordered, reliable DataChannel per pair of devices (`bridge`, id 0). Text frames are
JSON control messages. Binary frames are file data.

## Binary frame

| Bytes | Content |
| --- | --- |
| 0-15 | Transfer id (16 bytes; 32 hex characters in JSON) |
| 16-23 | Offset of this payload in the file, unsigned big-endian |
| 24- | Payload, at most `maxMessageSize - 24` and 64 KiB in total |

## Control messages

| Message | Sent by | Meaning |
| --- | --- | --- |
| `{type:"hello", version:2, kind?}` | both, first | A different version ends the connection with a clear message. `kind`: `"phone"`, `"tablet"` or `"computer"`, for display only |
| `{type:"offer", id, name, size, fingerprint}` | sender | File available. Sent again with the same `id` after a reconnect |
| `{type:"accept", id, offset}` | receiver | Send from `offset` (0, or the resume point) |
| `{type:"decline", id}` | receiver | |
| `{type:"start", id, offset}` | sender | Frames for `id` follow from `offset` |
| `{type:"ack", id, bytes}` | receiver | Bytes durably stored, about once per MiB |
| `{type:"end", id, sha256}` | sender | All sent; digest of the whole file |
| `{type:"done", id}` | receiver | Digest matched and the file is saved |
| `{type:"error", id, reason:"integrity"\|"storage"\|"protocol"}` | either | Failed; may be retried |
| `{type:"cancel", id}` | either | Stop for good |
| `{type:"text", id, body}` | either | Text or link, at most 16,000 characters |
| `{type:"text-ack", id}` | receiver | Text arrived |

## Rules

- **Consent.** No bytes before `accept`. A re-offer of an `id` this device already accepted *from the
  same member* is accepted again automatically; a failed one at most 3 times, then the user decides.
  A file from a trusted device is accepted unasked, at most once per `id`
  ([DISCOVERY_AND_TRUST.md](DISCOVERY_AND_TRUST.md)). Anything else needs the user. An offer the user never answered leaves no history entry.
- **Flow control.** At most 8 MiB unacknowledged per transfer. A receiver fails a transfer with
  more than 16 MiB unstored, counting each waiting frame as at least 1 KiB, and declines offers
  beyond 1000 open ones. A sender ignores an `ack` for more than it has sent.
- **Limits on a peer.** Control messages over 200,000 characters are ignored. The last 200 texts are
  kept, dropping unsent ones last.
- **One at a time.** Each direction of a channel sends one file at a time; others queue. Different
  channels run concurrently.
- **Order and duplicates.** A receiver expects `offset` = bytes it has. A frame entirely below that
  is dropped; a gap or overlap is a `protocol` error. Frames for unknown ids are ignored.
- **Resume.** Delivery is ordered and storage is sequential, so what a receiver holds is always a
  prefix. The negotiation is therefore one number. The receiver stores 1 MiB blocks in IndexedDB
  and resumes at a block boundary. `fingerprint` = SHA-256 hex of name, size, lastModified and the
  first and last 64 KiB; a new offer with the fingerprint of a stored partial **from the same
  member** resumes it after the user accepts. Partials are never shared between members, so a device
  that pairs again and gets a new member id starts from zero. The sender re-reads the skipped part to hash it.
- **Integrity.** SHA-256 of the whole file, computed incrementally on both sides
  (`@noble/hashes`, which also works on plain-HTTP pages). A mismatch deletes the received data.
- **Limits.** Partials are deleted after 24 hours, or at once when their member leaves for good. A sender that reloads loses its `File` handle:
  the user must choose the file again, and the fingerprint then resumes it. Disk-picker writes
  cannot be resumed after a reload.
