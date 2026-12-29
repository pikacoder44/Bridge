# Product specification

**Your devices, finally connected.** Send files, text and links between up to six devices that can
open a web page. No account, no install, no upload to a server.

This describes the MVP. What has been verified, and how, is in [PROJECT_STATUS.md](PROJECT_STATUS.md). [API_CONTRACTS.md](API_CONTRACTS.md) and
[TRANSFER_PROTOCOL.md](TRANSFER_PROTOCOL.md) define the behaviour; if this file disagrees, they win.

## Principles

- **Consent.** A file is received only after the receiver accepts it.
- **Say what is true.** No fake devices, progress or success. "Done" means the digest matched and
  the file is saved.
- **The server knows as little as possible.** It never gets file contents, names, sizes or shared
  text ([PRIVACY.md](PRIVACY.md)).
- **Errors are plain** and say what to do next.

## User journeys

1. **Pair two devices.** A creates a session and shows a code, link and QR. B scans, opens the link
   or types the code. Both list each other.
2. **Add a device.** Any member asks for a new code. The newcomer joins and connects to everyone.
3. **Send files.** Pick a device and files. The receiver accepts or declines each one. Both see
   progress. The receiver saves the file.
4. **Send text or a link.** Pick a device, paste, send. It appears on the other side; the sender
   sees "delivered".
5. **Recover.** A phone locks or changes network. It shows offline, comes back, and the transfer
   continues from stored data.
6. **Finish.** Leave the session. History stays in this browser until cleared.

## MVP scope

Pairing (code, link, QR) for up to 6 devices; rename; file transfer with consent, queue, cancel,
retry, progress, resume and integrity check; text and links; STUN/TURN by configuration with a
direct/relay indicator; safety code; local history; diagnostics; clearing stored data; phone and
desktop layouts.

## Acceptance criteria

### Pairing and devices

- P1. `create` yields an 8-character Crockford base32 code with a link `<origin>/#<code>` and a QR
  of that link.
- P2. Typed codes work in lower case, with `O` read as `0` and `I`/`L` as `1`.
- P3. A code admits exactly one device. A second use gives a "code not valid" message; the page
  stays usable.
- P4. A code stops working after 10 minutes. A new code replaces the previous one. All members see
  the live code change.
- P5. A session nobody has joined ends when its code expires, and the creator can start again.
  Renewing codes keeps it for at most 30 minutes; if the creator's socket drops, for 60 seconds.
- P6. Six devices can be in one session and each pair has its own connection. A seventh is told the
  session is full and the code stays valid.
- P7. The fifth failed join or resume on one socket closes it with a message saying to wait and
  try again.
- P8. A name of 1-40 characters (trimmed, no control or bidi characters) can be set; others see a
  rename without reconnecting.
- P9. Leaving removes the device from every other member's list.

### Presence and reconnection

- R1. A member whose socket drops is shown offline for up to 5 minutes, then removed.
- R2. Returning within 5 minutes restores the same membership without a code; the resume token is
  rotated.
- R3. While the server is unreachable the page says it is reconnecting. Connected devices keep
  transferring.
- R4. Each device shows one of: connecting, direct, relay, connected (route unknown), reconnecting,
  offline, failed. "Connected directly" appears only when both ends of the route are `host` or
  `srflx` candidates. A slow attempt says "Still trying to connect" and what to check. A failed
  link says why and offers reconnect.
- R5. Two connected devices show the same safety code. On plain HTTP it comes with a warning that
  a match proves less there.

### File transfer

- F1. No file byte is sent before the receiver accepts.
- F2. Accept and decline work per file; both sides show the outcome.
- F3. Several files to one device go one at a time, others queued. Different devices transfer at
  the same time.
- F4. Progress counts bytes the receiver has stored, not bytes sent.
- F5. A received file is byte-identical to the source (checked by SHA-256), including an empty
  file. A mismatch deletes the received data, reports failure and allows retry.
- F6. Either side can cancel a queued or active transfer; the other side shows it within 2 seconds
  on a local network.
- F7. A failed send can be retried without choosing the file again, while the page still holds it.
- F8. Above 256 MiB, a browser with a save dialog streams to the chosen file. Above 1 GiB, a
  browser without one refuses the file and says why.
- F9. Received files are saved as downloads; a received HTML file never opens as a page on
  Bridge's origin.
- F10. Closing or leaving while a transfer is moving asks for confirmation.

### Resume

- S1. After a connection drop, a transfer continues from the last stored 1 MiB block, not from
  zero, and shows that it resumed. Only the same member id resumes it. The final file passes F5.
- S2. A transfer already accepted from the same member resumes without a second prompt.
- S3. A reloaded tab keeps its membership (R2). Offering the same file again then resumes the stored
  partial once the user accepts. A reloaded sender must choose the file again. After leaving, or
  pairing again with a new member id, the transfer starts from zero.
- S4. A changed file (different fingerprint) does not reuse old data.
- S5. Partials are deleted after 24 hours, or when their member leaves for good. Disk-picker writes do not survive a reload and the
  transfer starts over.

### Text and links

- T1. Text up to 16,000 characters arrives unchanged; longer text is refused before sending.
- T2. The sender sees "delivered" only after the receiver acknowledges it, otherwise "failed".
- T3. Received text is shown as plain text. Only `http` and `https` addresses become links, and
  none opens by itself.
- T4. Copy works on HTTPS or localhost. Without the clipboard API the text can be selected by hand.

### History, diagnostics, stored data

- H1. History lists direction, name, size, device, outcome and time. Clearing it empties the list.
  It never leaves the browser.
- H2. Diagnostics shows secure context, server state, STUN/TURN configured, storage and
  save-to-disk support, and each device's route. It shows no codes or tokens.
- H3. "Clear stored data" deletes partial and received file data kept by the browser.

### Quality and privacy

- Q1. Journeys 1-4 work by keyboard and on a 360 px wide screen.
- Q2. Server logs contain no codes, tokens, addresses or handshake contents.
- Q3. Local development needs no account, key or paid service.
- Q4. Pairing and transfer work over plain HTTP on a LAN.
- Q5. `pnpm dev:https` and `pnpm start:https` serve Bridge over local HTTPS with a self-signed
  certificate ([deploy/README.md](../deploy/README.md)).

## Missing scenarios and how each is handled

| Scenario | Handling |
| --- | --- |
| Wrong, used or expired code | Say so; ask the other device for a new code |
| Pairing link opened while already in a session | Keep the current session and show a notice; never interrupt a transfer |
| Tab reload | The tab keeps its resume token and returns within the grace period |
| Phone locks or app goes to background | Offline, then resume (R1, S1). Say to keep the page open |
| Away more than 5 minutes | Removed; pair again with a new code. Transfers start from zero (S3) |
| Server restarts | Sessions are gone; say to pair again |
| Networks block a direct route, no TURN | Failed link: say to join the same network or configure a relay |
| Send to an offline device | Do not accept new sends; say the device is offline |
| Storage full or blocked (private browsing) | Transfer fails with a storage reason; retry after freeing space. Diagnostics shows storage |
| Save dialog dismissed | The offer stays; accept again |
| Two files with the same name | Separate transfers; the browser numbers the downloads |
| Folder chosen or dropped | Not supported; say to zip it |
| Unwanted or lost device in the session | Offline or unreachable: Remove takes it off this list only, until it reconnects. Connected: decline its offers, or everyone leaves and pairs again |
| Code seen by a stranger | It admits one device only; the unexpected device is visible by name. Leave and start again |
| Two tabs on one device | Separate members, each counting toward six. A duplicated tab takes over the original's session |
| Different protocol versions | Connection ends with a message to reload both pages |
| QR opens in a scanner's in-app browser | Pairing works if WebRTC does; otherwise say to open the link in the main browser |
| Page closed with a received file not saved | Lost from the page; the sender has to send it again |

## Non-goals

- Accounts, contacts, or remembered devices across sessions.
- A database, server file storage, or sending to a device that is not connected.
- Native apps, service worker, offline use, push notifications, background transfer.
- Folders, sync, automatic clipboard sharing, screen or media streaming.
- Removing another member, or more than 6 devices.
- One send to many devices at once.
- Custom cryptography.
