// One WebRTC connection attempt to one other member. Policy (when to retry) lives in session.ts.
import { sha256 } from "@noble/hashes/sha2.js";
import type { Signal } from "./protocol";
import type { Link } from "./transfer";

const MAX_MESSAGE = 64 * 1024;

export interface PeerEvents {
  signal(data: Signal): void;
  open(link: Link): void;
  message(data: string | ArrayBuffer): void;
  /** The channel closed while this attempt was still in use. */
  lost(): void;
  /** The connection state changed. */
  change(): void;
}

export class Peer {
  readonly pc: RTCPeerConnection;
  readonly startedAt = Date.now();
  /** True once the channel has opened. */
  opened = false;
  #channel: RTCDataChannel;
  #closed = false;
  /** Settles on close(). A closed connection's own pending promises never do. */
  #gone!: () => void;
  #whenClosed = new Promise<void>((resolve) => (this.#gone = resolve));
  #ice?: RTCIceTransport;
  /** Candidates found before our description went out; null once it has. */
  #held: Signal[] | null = [];
  /** The other side's fingerprint; null once it cannot be relied on. */
  #pinned?: string | null;
  #certificates?: RTCCertificate[];

  constructor(
    readonly conn: string,
    iceServers: RTCIceServer[],
    private events: PeerEvents,
    certificate?: RTCCertificate,
  ) {
    let pc;
    try {
      this.#certificates = certificate && [certificate];
      pc = new RTCPeerConnection(this.#configuration(iceServers));
    } catch (error) {
      if (!certificate) throw error;
      // A certificate this browser will not take: connect anyway, unrecognised.
      this.#certificates = undefined;
      pc = new RTCPeerConnection(this.#configuration(iceServers));
    }
    this.pc = pc;
    // Negotiated up front, so both sides hold the channel before any message can arrive.
    const channel = (this.#channel = pc.createDataChannel("bridge", { negotiated: true, id: 0 }));
    channel.binaryType = "arraybuffer";
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate?.candidate) return;
      const { sdpMid, sdpMLineIndex, usernameFragment } = candidate;
      const signal = {
        conn,
        candidate: { candidate: candidate.candidate, sdpMid, sdpMLineIndex, usernameFragment },
      };
      // The other side drops a candidate that arrives before the description it belongs to.
      if (this.#held) this.#held.push(signal);
      else events.signal(signal);
    };
    pc.onconnectionstatechange = () => events.change();
    channel.onopen = () => {
      this.opened = true;
      // Not in every browser. The route can change, or be named, after the channel opens.
      this.#ice = pc.sctp?.transport?.iceTransport;
      if (this.#ice)
        this.#ice.onselectedcandidatepairchange = () => {
          if (this.healthy) events.change();
        };
      events.open({
        send: (data) => {
          // Text and binary are separate overloads; a closed channel is reported through lost().
          if (channel.readyState === "open") channel.send(data as string);
        },
        maxMessageSize: Math.min(MAX_MESSAGE, pc.sctp?.maxMessageSize || MAX_MESSAGE),
      });
    };
    channel.onclose = () => events.lost();
    channel.onmessage = ({ data }) => events.message(data);
  }

  get healthy() {
    return this.#channel.readyState === "open" && this.pc.connectionState === "connected";
  }

  /** Who the other side is, proven by the DTLS handshake. Only known on an open channel. */
  get identity() {
    return this.opened ? (this.#pinned ?? undefined) : undefined;
  }

  async offer() {
    await Promise.race([this.#describe(), this.#whenClosed]);
  }

  /** Applies the other side's description, and answers if it was an offer. */
  async describe(description: RTCSessionDescriptionInit) {
    // Every description received counts, also one that is then not applied.
    this.#pin(description.sdp ?? "");
    // A late or repeated answer has nothing to apply to.
    if (description.type === "answer" && this.pc.signalingState !== "have-local-offer") return;
    const apply = async () => {
      await this.pc.setRemoteDescription(description);
      if (description.type === "offer" && !this.#closed) await this.#describe();
    };
    await Promise.race([apply(), this.#whenClosed]);
  }

  async candidate(candidate: RTCIceCandidateInit) {
    await Promise.race([this.pc.addIceCandidate(candidate), this.#whenClosed]);
  }

  close() {
    this.#closed = true;
    this.#gone();
    if (this.#ice) this.#ice.onselectedcandidatepairchange = null;
    this.pc.onicecandidate = this.pc.onconnectionstatechange = null;
    this.#channel.onopen = this.#channel.onclose = this.#channel.onmessage = null;
    this.pc.close();
  }

  #configuration(iceServers: RTCIceServer[]): RTCConfiguration {
    const certificates = this.#certificates;
    return certificates ? { iceServers, certificates } : { iceServers };
  }

  /** The first description decides. The live link may still use its certificate after a change. */
  #pin(sdp: string) {
    const found = identityOf(sdp);
    if (this.#pinned === undefined) this.#pinned = found ?? null;
    else if (found !== this.#pinned) this.#pinned = null;
  }

  async #describe() {
    this.#held = [];
    await this.pc.setLocalDescription();
    const description = this.pc.localDescription;
    if (this.#closed || !description) return;
    const { type, sdp } = description;
    if (type !== "offer" && type !== "answer") return;
    this.events.signal({ conn: this.conn, description: { type, sdp } });
    for (const signal of this.#held ?? []) this.events.signal(signal);
    this.#held = null;
  }
}

/**
 * The one fingerprint a description names. Undefined if there are none, several distinct ones, or
 * any line mentioning a fingerprint that is not written exactly the usual way: browsers parse SDP
 * more loosely than a pattern does (Firefox honours "a= fingerprint:" and " a=fingerprint:"), so a
 * line this does not fully understand could be the one the connection is checked against.
 */
function fingerprintOf(sdp: string): string | undefined {
  const values = new Set<string>();
  for (const line of sdp.split("\n")) {
    if (!/fingerprint/i.test(line)) continue;
    const value = /^a=fingerprint:(sha-[0-9]+ [0-9a-f:]+)$/i.exec(line.trimEnd())?.[1];
    if (!value) return undefined;
    values.add(value.toLowerCase());
  }
  return values.size === 1 ? [...values][0] : undefined;
}

/** The fingerprint as an identity: only a full SHA-256 one. */
export function identityOf(sdp: string): string | undefined {
  return /^sha-256 ((?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/.exec(fingerprintOf(sdp) ?? "")?.[1];
}

type Stats = Record<string, unknown>;

/** The candidate pair in use, with both of its candidates. */
export async function selectedPair(pc: RTCPeerConnection) {
  const stats = new Map<string, Stats>();
  (await pc.getStats()).forEach((report) => stats.set(report.id, report));
  const all = [...stats.values()];
  const chosen = all.find((r) => r.type === "transport" && r.selectedCandidatePairId);
  const pair = chosen
    ? stats.get(String(chosen.selectedCandidatePairId))
    : all.find((r) => r.type === "candidate-pair" && r.nominated && r.state === "succeeded");
  if (!pair) return undefined;
  return {
    local: stats.get(String(pair.localCandidateId)),
    remote: stats.get(String(pair.remoteCandidateId)),
    roundTripTime: pair.currentRoundTripTime as number | undefined,
  };
}

/**
 * A digest of both DTLS certificate fingerprints. It is equal on both devices unless something in
 * the middle, such as a malicious signalling server, replaced a certificate. 96 bits.
 * Not `crypto.subtle`, which plain-HTTP pages lack. There the code is only as trustworthy as the
 * page, which anyone on the network could have altered; the interface says so.
 */
export async function safetyCodeFor(pc: RTCPeerConnection): Promise<string | undefined> {
  // Exactly one understood value per side: otherwise a decoy line could be hashed while WebRTC
  // uses another, so no code is shown.
  const fingerprints: string[] = [];
  for (const description of [pc.localDescription, pc.remoteDescription]) {
    const value = fingerprintOf(description?.sdp ?? "");
    if (!value) return undefined;
    fingerprints.push(value);
  }
  const text = new TextEncoder().encode(fingerprints.sort().join("\n"));
  const digest = sha256(text);
  const hex = Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, "0"));
  return hex.join("").match(/.{4}/g)!.join(" ");
}
