// File and text transfer between two members over one ordered, reliable channel, as described in
// docs/TRANSFER_PROTOCOL.md. No DOM and no WebRTC: the channel is a Link the caller provides.
import { sha256 } from "@noble/hashes/sha2.js";
import {
  MAX_TEXT,
  parse,
  peerMessageSchema,
  PROTOCOL_VERSION,
  safeName,
  type PeerMessage,
} from "./protocol";
import { blockSink, isTooLarge, needsDialog, openSink, type Sink } from "./sink";
import { BLOCK_SIZE, claimed, idbStore, type PartialFile, type PartialStore } from "./store";
import type { TextItem, Transfer, TransferStatus, DeviceKind } from "./types";

export type { TextItem, Transfer };

const HEADER = 24;
const MAX_FRAME = 64 * 1024;
const ACK_EVERY = 1024 * 1024;
/** Unacknowledged bytes allowed in flight. Bounds memory on both sides when a disk is slow. */
const WINDOW = 8 * 1024 * 1024;
const MAX_OPEN_OFFERS = 1000;
const MAX_TEXTS = 200;
/** What a queued frame counts for at least, so tiny frames cannot pile up by the million. */
const MIN_FRAME_COST = 1024;
/** Longer than any control message the schema can accept, even fully escaped. */
const MAX_CONTROL = 200_000;
/** A failed file the sender offers again restarts on its own this often; then the user decides. */
const AUTO_RESTARTS = 3;
const FINGERPRINT_EDGE = 64 * 1024;
const NOTIFY_MS = 50;

export interface Link {
  send(data: string | ArrayBuffer): void;
  maxMessageSize: number;
}

interface Options {
  peerId: string;
  onChange(transfers: Transfer[], texts: TextItem[]): void;
  /** Once per finished outcome, for history. */
  onSettled?(transfer: Transfer): void;
  /** The file is saved; the caller triggers the download if there is a url. */
  onReceived?(transfer: Transfer): void;
  onIncompatible?(): void;
  /** Who is on the other end now, and whether their files need no click. */
  sender?(): { identity?: string; trusted: boolean };
  /** What this device is, told to the other one, and what that one is. */
  kind?: DeviceKind;
  onKind?(kind: DeviceKind): void;
  /** Test seams. `store: null` keeps everything in memory. */
  store?: PartialStore | null;
  open?: (name: string, size: number) => Promise<Sink | undefined>;
}

interface Outgoing {
  file: File;
  fingerprint?: string;
  offset: number;
  /** How far into the file frames have gone. */
  sent?: number;
  /** Counts sends, so a loop left over from an earlier one stops. */
  attempt: number;
  /** All bytes have been sent at least once. */
  ended?: boolean;
  wake?: () => void;
}

/** A file the user accepted. Lives through disconnects. */
interface Incoming {
  id: string;
  sink?: Sink;
  partial?: PartialFile;
  hasher: ReturnType<typeof sha256.create>;
  /** Offset the next frame must have. */
  expected: number;
  acked: number;
  /** Cost of the frames waiting to be written. */
  pending: number;
  /** Writes, in order. Never rejects. */
  tail: Promise<void>;
  ended?: boolean;
  dead?: boolean;
  discard?: boolean;
}

export const isOpen = (t: Transfer) =>
  t.status !== "done" &&
  t.status !== "declined" &&
  t.status !== "cancelled" &&
  t.status !== "failed";

export class TransferEngine {
  #options: Options;
  #store: PartialStore | null;
  #link?: Link;
  #greeted = false;
  #closed = false;
  #transfers = new Map<string, Transfer>();
  /** `acted`: the user answered this offer, so its outcome belongs in history. */
  /** `auto`: the identity it was accepted from without a click. */
  #offers = new Map<
    string,
    { fingerprint: string; accepted?: boolean; acted?: boolean; restarts?: number; auto?: string }
  >();
  /** Ids accepted without a click, which never happens to the same one twice. */
  #autoAccepted = new Set<string>();
  #outgoing = new Map<string, Outgoing>();
  #incoming = new Map<string, Incoming>();
  #texts = new Map<string, TextItem>();
  /** Refusals made while there was no link. */
  #owed: PeerMessage[] = [];
  #queue: string[] = [];
  #sending = false;
  #fingerprinting = Promise.resolve();
  #notify?: ReturnType<typeof setTimeout>;

  constructor(options: Options) {
    this.#options = options;
    this.#store = options.store === undefined ? idbStore : options.store;
  }

  attach(link: Link) {
    if (this.#closed) return;
    if (this.#link) this.detach();
    this.#link = link;
    this.#greeted = false;
    this.#post({ type: "hello", version: PROTOCOL_VERSION, kind: this.#options.kind });
    for (const message of this.#owed.splice(0)) this.#post(message);
    for (const { id, direction, status } of [...this.#transfers.values()]) {
      if (direction !== "send" || status !== "paused") continue;
      this.#update(id, { status: "offered" });
      this.#sendOffer(id);
    }
    for (const { id, body, status } of this.#texts.values())
      if (status === "sending") this.#post({ type: "text", id, body });
  }

  detach() {
    if (!this.#link) return;
    this.#link = undefined;
    this.#queue = [];
    for (const transfer of [...this.#transfers.values()]) {
      // A file that has fully arrived finishes without the link.
      if (!isOpen(transfer) || this.#incoming.get(transfer.id)?.ended) continue;
      this.#update(transfer.id, { status: "paused" });
    }
    for (const outgoing of this.#outgoing.values()) outgoing.wake?.();
  }

  /** The other device is gone for good. Stored partial files stay until they expire. */
  close(reason: string) {
    if (this.#closed) return;
    this.#closed = true;
    this.#link = undefined;
    for (const transfer of [...this.#transfers.values()]) {
      // A file that has fully arrived still gets saved.
      if (!isOpen(transfer) || this.#incoming.get(transfer.id)?.ended) continue;
      // The member's id never comes back, so its partial could never be resumed.
      this.#drop(transfer.id, true);
      this.#update(transfer.id, { status: "failed", error: reason, canRetry: false });
    }
    for (const text of this.#texts.values())
      if (text.status === "sending") this.#setText({ ...text, status: "failed" });
    for (const outgoing of this.#outgoing.values()) outgoing.wake?.();
    this.#outgoing.clear();
  }

  dispose() {
    this.#closed = true;
    this.#link = undefined;
    clearTimeout(this.#notify);
    for (const id of [...this.#incoming.keys()]) this.#drop(id, false);
    for (const { url } of this.#transfers.values()) if (url) URL.revokeObjectURL(url);
    for (const outgoing of this.#outgoing.values()) outgoing.wake?.();
    this.#outgoing.clear();
  }

  receive(data: string | ArrayBuffer) {
    if (this.#closed || !this.#link) return;
    if (typeof data !== "string") {
      if (this.#greeted) this.#onFrame(data);
      return;
    }
    if (data.length > MAX_CONTROL) return;
    const message = parse(peerMessageSchema, data);
    // The channel is ordered, so anything else first means a different version of Bridge.
    if (!this.#greeted || message?.type === "hello") {
      if (message?.type === "hello" && message.version === PROTOCOL_VERSION) {
        this.#greeted = true;
        if (message.kind) this.#options.onKind?.(message.kind);
      } else {
        this.close("The other device runs a different version of Bridge. Reload both pages.");
        this.#options.onIncompatible?.();
      }
      return;
    }
    if (message) this.#onMessage(message);
  }

  offer(files: Iterable<File>) {
    if (this.#closed) return;
    for (const file of files) {
      const id = newId();
      const outgoing: Outgoing = { file, offset: 0, attempt: 0 };
      this.#outgoing.set(id, outgoing);
      this.#add({ id, direction: "send", name: file.name, size: file.size });
      // Chained so offers arrive in the order the files were chosen.
      this.#fingerprinting = this.#fingerprinting.then(async () => {
        try {
          outgoing.fingerprint = await fingerprint(file);
        } catch {
          return this.#fail(id, "storage", UNREADABLE);
        }
        this.#sendOffer(id);
      });
    }
  }

  sendText(body: string) {
    if (this.#closed || !body) return;
    const id = newId();
    const ok = body.length <= MAX_TEXT;
    this.#setText({
      id,
      peerId: this.#options.peerId,
      direction: "send",
      body,
      status: ok ? "sending" : "failed",
      at: Date.now(),
    });
    if (ok) this.#post({ type: "text", id, body });
  }

  async accept(id: string) {
    const transfer = this.#find(id, "receive", "offered");
    const offer = this.#offers.get(id);
    if (!transfer || !offer || this.#incoming.has(id)) return;

    offer.acted = true;
    // The same file offered under a new id, after the sender reloaded: carry on with what is here.
    for (const [oldId, held] of this.#incoming) {
      const old = this.#transfers.get(oldId)!;
      if (held.ended || old.status !== "paused" || old.size !== transfer.size) continue;
      if (this.#offers.get(oldId)!.fingerprint !== offer.fingerprint) continue;
      this.#incoming.delete(oldId);
      this.#transfers.delete(oldId);
      this.#offers.delete(oldId);
      this.#incoming.set(id, held);
      held.id = id;
      if (held.partial) {
        held.partial.id = id;
        void this.#store?.put(held.partial).catch(() => {});
      }
      offer.accepted = true;
      this.#update(id, { bytes: old.bytes });
      return this.#resume(held);
    }

    if (!this.#options.open && isTooLarge(transfer.size))
      return this.#fail(id, "storage", "This file is too large for this browser.");
    const incoming: Incoming = {
      id,
      hasher: sha256.create(),
      expected: 0,
      acked: 0,
      pending: 0,
      tail: Promise.resolve(),
    };
    this.#incoming.set(id, incoming);
    // Nothing may be awaited before a save dialog opens: it needs the click.
    incoming.tail = this.#prepare(incoming, transfer);
    await incoming.tail;
  }

  decline(id: string) {
    if (!this.#find(id, "receive", "offered")) return;
    this.#offers.get(id)!.acted = true;
    this.#drop(id, true);
    this.#update(id, { status: "declined" });
    this.#post({ type: "decline", id });
  }

  cancel(id: string) {
    const transfer = this.#transfers.get(id);
    if (!transfer || !isOpen(transfer)) return;
    const offer = this.#offers.get(id);
    if (offer) offer.acted = true;
    this.#stop(id, { status: "cancelled" });
    this.#post({ type: "cancel", id });
  }

  retry(id: string) {
    const transfer = this.#transfers.get(id);
    const outgoing = this.#outgoing.get(id);
    if (!transfer?.canRetry || !outgoing?.fingerprint || this.#closed) return;
    outgoing.attempt++; // Stops a send loop that has not noticed the failure yet.
    this.#update(id, {
      status: this.#link ? "offered" : "paused",
      bytes: 0,
      error: undefined,
      canRetry: false,
      resumedFrom: undefined,
    });
    this.#sendOffer(id);
  }

  #sendOffer(id: string) {
    const outgoing = this.#outgoing.get(id);
    const transfer = this.#find(id, "send", "offered");
    if (!outgoing?.fingerprint || !transfer) return;
    this.#post({
      type: "offer",
      id,
      name: transfer.name.slice(-1024),
      size: transfer.size,
      fingerprint: outgoing.fingerprint,
    });
  }

  #onMessage(message: PeerMessage) {
    switch (message.type) {
      case "offer":
        return this.#onOffer(message);
      case "accept": {
        const transfer = this.#find(message.id, "send", "offered");
        const outgoing = this.#outgoing.get(message.id);
        if (!transfer || !outgoing) return;
        if (message.offset > transfer.size)
          return this.#fail(message.id, "protocol", "The other device asked for a wrong position.");
        outgoing.offset = message.offset;
        this.#update(message.id, { status: "queued" });
        this.#queue.push(message.id);
        return void this.#sendQueued();
      }
      case "decline":
        if (this.#find(message.id, "send", "offered"))
          this.#stop(message.id, { status: "declined" });
        return;
      case "cancel": {
        const transfer = this.#transfers.get(message.id);
        if (transfer && isOpen(transfer))
          this.#stop(message.id, { status: "cancelled", error: "Stopped by the other device." });
        return;
      }
      case "error": {
        const transfer = this.#transfers.get(message.id);
        if (!transfer || !isOpen(transfer)) return;
        return this.#stop(message.id, {
          status: "failed",
          error: REMOTE_ERRORS[message.reason],
          canRetry: transfer.direction === "send",
        });
      }
      case "start": {
        const incoming = this.#incoming.get(message.id);
        const status = this.#transfers.get(message.id)?.status;
        if (incoming && (status === "queued" || status === "resuming"))
          this.#update(message.id, { status: "active" });
        return;
      }
      case "end":
        return this.#onEnd(message.id, message.sha256);
      case "ack": {
        const transfer = this.#transfers.get(message.id);
        if (transfer?.direction !== "send") return;
        if (transfer.status !== "active" && transfer.status !== "verifying") return;
        // Nothing can have stored more than was sent.
        const sent = this.#outgoing.get(message.id)?.sent ?? 0;
        if (message.bytes < transfer.bytes || message.bytes > sent) return;
        this.#update(message.id, { bytes: message.bytes });
        return this.#outgoing.get(message.id)?.wake?.();
      }
      case "done": {
        // `ended`: the confirmation was lost with the link and comes again after the re-offer.
        const transfer = this.#transfers.get(message.id);
        if (transfer?.direction === "send" && isOpen(transfer))
          if (this.#outgoing.get(message.id)?.ended)
            this.#stop(message.id, { status: "done", bytes: transfer.size });
        return;
      }
      case "text": {
        const { id, body } = message;
        if (!this.#texts.has(id))
          this.#setText({
            id,
            peerId: this.#options.peerId,
            direction: "receive",
            body,
            status: "received",
            at: Date.now(),
          });
        return this.#post({ type: "text-ack", id });
      }
      case "text-ack": {
        const text = this.#texts.get(message.id);
        if (text?.status === "sending") this.#setText({ ...text, status: "delivered" });
      }
    }
  }

  #onOffer({ id, name, size, fingerprint }: Extract<PeerMessage, { type: "offer" }>) {
    const known = this.#transfers.get(id);
    if (known) {
      const offer = this.#offers.get(id);
      if (!offer || offer.fingerprint !== fingerprint || known.size !== size) return;
      if (known.status === "done") return this.#post({ type: "done", id });
      if (known.status === "declined") return this.#post({ type: "decline", id });
      if (known.status === "cancelled") return this.#post({ type: "cancel", id });
      // Accepted without a click: only the same, still trusted identity carries it on, and a
      // failed one is not tried again unasked.
      const now = offer.auto ? this.#options.sender?.() : undefined;
      if (
        offer.auto &&
        (known.status === "failed" ||
          (known.status === "paused" && !(now?.trusted && now.identity === offer.auto)))
      ) {
        this.#drop(id, true);
        offer.auto = undefined;
        offer.accepted = offer.acted = false;
        this.#update(id, { auto: false });
      }
      const held = this.#incoming.get(id);
      if (known.status === "paused" && held) return void this.#resume(held);
      if (known.status !== "paused" && known.status !== "failed") return;
      if (known.status === "failed" && offer.accepted) {
        offer.restarts = (offer.restarts ?? 0) + 1;
        if (offer.restarts > AUTO_RESTARTS) offer.accepted = offer.acted = false;
      }
      this.#update(id, {
        status: "offered",
        bytes: 0,
        error: undefined,
        resumedFrom: undefined,
      });
      if (offer.accepted && !needsDialog(size)) void this.accept(id);
      return;
    }

    let open = 0;
    for (const transfer of this.#transfers.values()) if (isOpen(transfer)) open++;
    if (open >= MAX_OPEN_OFFERS) return this.#post({ type: "decline", id });
    this.#prune();
    const safe = safeName(name);
    const sender = this.#options.sender?.();
    const auto =
      sender?.trusted && !this.#autoAccepted.has(id) && !needsDialog(size) && !isTooLarge(size)
        ? sender.identity
        : undefined;
    this.#offers.set(id, { fingerprint, auto });
    this.#add({ id, direction: "receive", name: safe, size, ...(auto && { auto: true }) });
    if (auto) {
      this.#autoAccepted.add(id);
      // A set keeps insertion order, so this forgets the oldest.
      if (this.#autoAccepted.size > 5 * MAX_OPEN_OFFERS)
        this.#autoAccepted.delete(this.#autoAccepted.values().next().value!);
      return void this.accept(id);
    }

    // Accepted before this page was reloaded, from the same member: no need to ask again.
    if (needsDialog(size)) return;
    void this.#store
      ?.list()
      .then((partials) => {
        // Asked again here: the link, or the trust, may have changed while storage was read.
        const now = this.#options.sender?.();
        const match = partials.find(
          (p) =>
            p.id === id &&
            p.peerId === this.#options.peerId &&
            p.fingerprint === fingerprint &&
            p.size === size &&
            p.name === safe &&
            (!p.trustedAs || (now?.trusted && p.trustedAs === now.identity)) &&
            !claimed.has(p.key),
        );
        const offer = this.#offers.get(id);
        if (!match || !offer || this.#closed || !this.#find(id, "receive", "offered")) return;
        if (match.trustedAs) {
          // Still unasked: else the record loses its mark and anyone could continue it next time.
          offer.auto = match.trustedAs;
          this.#autoAccepted.add(id);
          this.#update(id, { auto: true });
        }
        return this.accept(id);
      })
      .catch(() => {});
  }

  /** Opens somewhere to put an accepted file, picking up stored blocks of the same file. */
  async #prepare(incoming: Incoming, { name, size }: Transfer) {
    const offer = this.#offers.get(incoming.id)!;
    try {
      let sink: Sink | undefined;
      if (this.#options.open) sink = await this.#options.open(name, size);
      else if (needsDialog(size)) sink = await openSink(name);
      else sink = await this.#blockSink(incoming, offer.fingerprint, name, size);
      if (!sink) {
        // The save dialog was dismissed; the offer stands.
        incoming.dead = true;
        this.#incoming.delete(incoming.id);
        if (this.#transfers.get(incoming.id)?.status === "resuming")
          this.#update(incoming.id, { status: "offered" });
        return;
      }
      incoming.sink = sink;
    } catch {
      if (!incoming.dead)
        this.#fail(incoming.id, "storage", "This device could not create the file.");
      return;
    }
    // The other side may have cancelled, or the user declined, in the meantime.
    if (incoming.dead) {
      if (incoming.discard || !incoming.sink.keeps) incoming.sink.abort();
      if (incoming.partial) claimed.delete(incoming.partial.key);
      return;
    }
    offer.accepted = true;
    this.#reply(incoming);
  }

  async #blockSink(incoming: Incoming, fingerprint: string, name: string, size: number) {
    const store = this.#store;
    if (!store) return blockSink();
    try {
      const found = (await store.list()).find(
        // Only this member's own data: another one must not be able to read it into its file.
        (p) =>
          p.peerId === this.#options.peerId &&
          p.fingerprint === fingerprint &&
          p.size === size &&
          !claimed.has(p.key),
      );
      const key = found?.key ?? newId();
      claimed.add(key);
      const { peerId } = this.#options;
      const trustedAs = this.#offers.get(incoming.id)?.auto;
      incoming.partial = { key, id: incoming.id, peerId, fingerprint, name, size, at: Date.now() };
      if (trustedAs) incoming.partial.trustedAs = trustedAs;
      await store.put(incoming.partial);
      const stored = found ? Math.min(await store.blocks(key), Math.floor(size / BLOCK_SIZE)) : 0;
      for (let index = 0; index < stored && !incoming.dead; index++) {
        const data = await store.readBlock(key, index);
        if (data?.byteLength !== BLOCK_SIZE) throw new Error("stored data is damaged");
        incoming.hasher.update(new Uint8Array(data));
      }
      incoming.expected = incoming.acked = stored * BLOCK_SIZE;
      if (!incoming.dead) this.#update(incoming.id, { bytes: incoming.expected });
      return blockSink({ store, key, stored });
    } catch {
      // Storage is blocked or damaged: receive in memory, from the start.
      if (incoming.partial) claimed.delete(incoming.partial.key);
      incoming.partial = undefined;
      incoming.hasher = sha256.create();
      incoming.expected = incoming.acked = 0;
      return blockSink();
    }
  }

  async #resume(incoming: Incoming) {
    this.#update(incoming.id, { status: "resuming" });
    await incoming.tail;
    this.#reply(incoming);
  }

  /** Asks for the file from where this device is. */
  #reply(incoming: Incoming) {
    const { id, expected: offset, dead } = incoming;
    const status = this.#transfers.get(id)?.status;
    if (dead || !this.#link || (status !== "offered" && status !== "resuming")) return;
    this.#update(id, {
      status: offset ? "resuming" : "queued",
      bytes: offset,
      resumedFrom: offset || undefined,
    });
    this.#post({ type: "accept", id, offset });
  }

  #onFrame(frame: ArrayBuffer) {
    if (frame.byteLength <= HEADER) return;
    const id = toHex(new Uint8Array(frame, 0, 16));
    const incoming = this.#incoming.get(id);
    if (!incoming || incoming.ended || this.#transfers.get(id)?.status !== "active") return;
    const view = new DataView(frame);
    const offset = view.getUint32(16) * 2 ** 32 + view.getUint32(20);
    const length = frame.byteLength - HEADER;
    const { size } = this.#transfers.get(id)!;
    if (offset + length <= incoming.expected) return; // Already here.
    if (offset !== incoming.expected)
      return this.#fail(id, "protocol", "Part of the file went missing on the way.");
    incoming.expected += length;
    if (incoming.expected > size)
      return this.#fail(id, "protocol", "The other device sent more data than it announced.");
    const cost = Math.max(length, MIN_FRAME_COST);
    incoming.pending += cost;
    if (incoming.pending > 2 * WINDOW)
      return this.#fail(id, "protocol", "The other device sent data faster than agreed.");

    const payload = frame.slice(HEADER);
    incoming.tail = incoming.tail.then(async () => {
      if (incoming.dead) return;
      try {
        await incoming.sink!.write(payload);
      } catch {
        if (!incoming.dead) this.#fail(incoming.id, "storage", DISK_FULL);
        return;
      }
      if (incoming.dead) return;
      incoming.pending -= cost;
      incoming.hasher.update(new Uint8Array(payload));
      const stored = this.#transfers.get(incoming.id)!.bytes + length;
      this.#update(incoming.id, { bytes: stored });
      if (stored - incoming.acked >= ACK_EVERY) {
        incoming.acked = stored;
        this.#post({ type: "ack", id: incoming.id, bytes: stored });
      }
    });
  }

  #onEnd(id: string, digest: string) {
    const incoming = this.#incoming.get(id);
    if (!incoming || incoming.ended || this.#transfers.get(id)?.status !== "active") return;
    incoming.ended = true;
    this.#update(id, { status: "verifying" });
    incoming.tail = incoming.tail.then(async () => {
      if (incoming.dead) return;
      const transfer = this.#transfers.get(id)!;
      if (transfer.bytes !== transfer.size)
        return this.#fail(id, "protocol", "The file arrived incomplete.");
      if (toHex(incoming.hasher.digest()) !== digest)
        return this.#fail(id, "integrity", "The file was damaged on the way. Ask for it again.");
      let url: string | undefined;
      try {
        url = await incoming.sink!.close();
      } catch {
        if (!incoming.dead) this.#fail(id, "storage", DISK_FULL);
        return;
      }
      if (incoming.dead) {
        // Cancelled while the file was being finished.
        if (url) URL.revokeObjectURL(url);
        return;
      }
      // The sink is finished, so it must not be aborted from here on.
      incoming.sink = undefined;
      if (incoming.partial) claimed.delete(incoming.partial.key);
      this.#drop(id, false);
      this.#update(id, { status: "done", url });
      this.#post({ type: "done", id });
      this.#options.onReceived?.(this.#transfers.get(id)!);
    });
  }

  async #sendQueued() {
    if (this.#sending) return;
    this.#sending = true;
    for (let id = this.#queue.shift(); id; id = this.#queue.shift()) {
      try {
        await this.#sendFile(id);
      } catch {
        this.#fail(id, "storage", UNREADABLE);
      }
    }
    this.#sending = false;
  }

  /** Returns once the transfer is over or interrupted, so only one file is ever in flight. */
  async #sendFile(id: string) {
    const outgoing = this.#outgoing.get(id);
    const link = this.#link;
    if (!outgoing || !link || !this.#find(id, "send", "queued")) return;
    const { file, offset } = outgoing;
    outgoing.sent = offset;
    const attempt = ++outgoing.attempt;
    const current = () => {
      const transfer = this.#transfers.get(id)!;
      return this.#link === link && outgoing.attempt === attempt && isOpen(transfer)
        ? transfer
        : undefined;
    };
    const sleep = () => new Promise<void>((resolve) => (outgoing.wake = resolve));
    const read = async (from: number, to: number) => {
      const data = await file.slice(from, to).arrayBuffer();
      if (data.byteLength !== to - from) throw new Error("file changed");
      return new Uint8Array(data);
    };

    const hasher = sha256.create();
    if (offset) this.#update(id, { status: "resuming", resumedFrom: offset });
    for (let at = 0; at < offset; at += BLOCK_SIZE) {
      const block = await read(at, Math.min(offset, at + BLOCK_SIZE));
      if (!current()) return;
      hasher.update(block);
    }
    this.#post({ type: "start", id, offset });
    this.#update(id, { status: "active", bytes: offset });

    const payload = Math.max(1, Math.min(MAX_FRAME, link.maxMessageSize || MAX_FRAME) - HEADER);
    const header = fromHex(id);
    for (let at = offset; at < file.size; at += BLOCK_SIZE) {
      const block = await read(at, Math.min(file.size, at + BLOCK_SIZE));
      for (;;) {
        const transfer = current();
        if (!transfer) return;
        if (at + block.length - transfer.bytes <= WINDOW) break;
        await sleep();
      }
      hasher.update(block);
      for (let from = 0; from < block.length; from += payload) {
        const part = block.subarray(from, from + payload);
        const frame = new Uint8Array(HEADER + part.length);
        frame.set(header);
        const view = new DataView(frame.buffer);
        view.setUint32(16, Math.floor((at + from) / 2 ** 32));
        view.setUint32(20, (at + from) >>> 0);
        frame.set(part, HEADER);
        outgoing.sent = at + from + part.length;
        this.#transmit(frame.buffer);
      }
    }
    if (!current()) return;
    outgoing.ended = true;
    this.#update(id, { status: "verifying" });
    this.#post({ type: "end", id, sha256: toHex(hasher.digest()) });
    while (current()) await sleep();
  }

  /** Ends a transfer because of a problem on this side, and tells the other side. */
  #fail(id: string, reason: "integrity" | "storage" | "protocol", error: string) {
    const transfer = this.#transfers.get(id);
    if (!transfer || !isOpen(transfer)) return;
    this.#stop(id, {
      status: "failed",
      error,
      canRetry: transfer.direction === "send" && !!this.#outgoing.get(id)?.fingerprint,
    });
    this.#post({ type: "error", id, reason });
  }

  #stop(id: string, change: Partial<Transfer>) {
    this.#drop(id, true);
    this.#update(id, change);
    const outgoing = this.#outgoing.get(id);
    // A failed send keeps its File so it can be retried.
    if (change.status !== "failed") this.#outgoing.delete(id);
    outgoing?.wake?.();
  }

  /** Forgets the receiving state; `discard` also deletes what was received. */
  #drop(id: string, discard: boolean) {
    const incoming = this.#incoming.get(id);
    if (!incoming) return;
    this.#incoming.delete(id);
    incoming.dead = true;
    incoming.discard = discard;
    // Without a sink yet, #prepare cleans up when it gets one.
    if (!incoming.sink) return;
    if (discard || !incoming.sink.keeps) incoming.sink.abort();
    if (incoming.partial) claimed.delete(incoming.partial.key);
  }

  #find(id: string, direction: Transfer["direction"], status: TransferStatus) {
    const transfer = this.#transfers.get(id);
    return transfer?.direction === direction && transfer.status === status ? transfer : undefined;
  }

  #add(transfer: Pick<Transfer, "id" | "direction" | "name" | "size" | "auto">) {
    this.#transfers.set(transfer.id, {
      ...transfer,
      peerId: this.#options.peerId,
      status: this.#link ? "offered" : "paused",
      bytes: 0,
    });
    this.#changed();
  }

  /** Keeps a peer that offers and cancels endlessly from growing the list without limit. */
  #prune() {
    if (this.#transfers.size < 2 * MAX_OPEN_OFFERS) return;
    for (const transfer of this.#transfers.values()) {
      if (isOpen(transfer) || transfer.url || transfer.direction === "send") continue;
      this.#transfers.delete(transfer.id);
      this.#offers.delete(transfer.id);
      return;
    }
  }

  #update(id: string, change: Partial<Transfer>) {
    const before = this.#transfers.get(id)!;
    const after = { ...before, ...change };
    this.#transfers.set(id, after);
    this.#changed();
    if (!isOpen(before) || isOpen(after)) return;
    // An offer nobody answered is not history, or a peer could push the real entries out.
    if (after.direction === "send" || this.#offers.get(id)?.acted) this.#options.onSettled?.(after);
  }

  #setText(text: TextItem) {
    this.#texts.set(text.id, text);
    if (this.#texts.size > MAX_TEXTS) {
      // Own texts still waiting go last, so a flood cannot drop them before they are delivered.
      const spare = [...this.#texts.values()].find((t) => t.status !== "sending");
      this.#texts.delete((spare ?? text).id);
    }
    this.#changed();
  }

  #changed() {
    this.#notify ??= setTimeout(() => {
      this.#notify = undefined;
      this.#options.onChange([...this.#transfers.values()], [...this.#texts.values()]);
    }, NOTIFY_MS);
  }

  #post(message: PeerMessage) {
    if (this.#link) this.#transmit(JSON.stringify(message));
    else if (message.type === "cancel" || message.type === "decline") this.#owed.push(message);
  }

  #transmit(data: string | ArrayBuffer) {
    try {
      this.#link?.send(data);
    } catch {
      // The channel is closing; detach() follows.
    }
  }
}

const UNREADABLE = "The file could not be read. Choose it again.";
const DISK_FULL = "This device could not save the file. Is the disk full?";
const REMOTE_ERRORS = {
  integrity: "The file was damaged on the way.",
  storage: "The other device could not read or save the file.",
  protocol: "The two devices lost track of the file.",
};

/** Recognises the same file again after a reload, without reading all of it. */
async function fingerprint(file: File) {
  const hasher = sha256.create();
  hasher.update(
    new TextEncoder().encode(JSON.stringify([file.name, file.size, file.lastModified])),
  );
  for (const edge of [
    file.slice(0, FINGERPRINT_EDGE),
    file.slice(Math.max(0, file.size - FINGERPRINT_EDGE)),
  ])
    hasher.update(new Uint8Array(await edge.arrayBuffer()));
  return toHex(hasher.digest());
}

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const fromHex = (hex: string) =>
  Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));

/** crypto.randomUUID is missing on plain-HTTP pages, which is how LAN testing works. */
const newId = () => toHex(crypto.getRandomValues(new Uint8Array(16)));
