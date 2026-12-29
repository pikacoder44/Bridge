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
  /** True while an ICE restart has been tried and has not yet helped. */
  restarted = false;
  #channel: RTCDataChannel;
  #closed = false;
  #ice?: RTCIceTransport;
  /** Candidates found before our description went out; null once it has. */
  #held: Signal[] | null = [];

  constructor(
    readonly conn: string,
    iceServers: RTCIceServer[],
    private events: PeerEvents,
  ) {
    const pc = (this.pc = new RTCPeerConnection({ iceServers }));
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

  async offer(iceRestart = false) {
    if (iceRestart) this.pc.restartIce();
    await this.#describe();
  }

  /** Applies the other side's description, and answers if it was an offer. */
  async describe(description: RTCSessionDescriptionInit) {
    // A late or repeated answer has nothing to apply to.
    if (description.type === "answer" && this.pc.signalingState !== "have-local-offer") return;
    await this.pc.setRemoteDescription(description);
    if (description.type === "offer") await this.#describe();
  }

  async candidate(candidate: RTCIceCandidateInit) {
    await this.pc.addIceCandidate(candidate);
  }

  close() {
    this.#closed = true;
    if (this.#ice) this.#ice.onselectedcandidatepairchange = null;
    this.pc.onicecandidate = this.pc.onconnectionstatechange = null;
    this.#channel.onopen = this.#channel.onclose = this.#channel.onmessage = null;
    this.pc.close();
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
  // Exactly one distinct value per side: otherwise a decoy line could be hashed while WebRTC uses
  // another, so no code is shown.
  const fingerprints: string[] = [];
  for (const description of [pc.localDescription, pc.remoteDescription]) {
    const lines = description?.sdp.matchAll(/^a=fingerprint:(.+)$/gm) ?? [];
    const values = new Set(Array.from(lines, (line) => line[1].trim().toLowerCase()));
    if (values.size !== 1) return undefined;
    fingerprints.push(...values);
  }
  const text = new TextEncoder().encode(fingerprints.sort().join("\n"));
  const digest = sha256(text);
  const hex = Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, "0"));
  return hex.join("").match(/.{4}/g)!.join(" ");
}
