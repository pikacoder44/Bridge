// One radar scope (docs/DISCOVERY_AND_TRUST.md): who is around, and invitations between them. Exists
// only while BRIDGE_DISCOVERY is on. The same rules as server/src/presence.rs.
import { LIMITS, type Env } from "./config";
import { Hall, type Seat } from "./hall";
import { full, take, type Bucket } from "./limits";
import type { ClientMessage, DeviceKind, RadarDevice, RingResult } from "./protocol";

interface Device {
  name: string;
  kind: DeviceKind;
  visible: boolean;
}

interface RadarSeat extends Seat {
  device?: Device;
  rings: Bucket;
  changes: Bucket;
  /** The invitation waiting for this device's answer. */
  ringing?: { from: string; until: number };
}

/** Who may not invite whom for a while. The visitor too, so that reconnecting does not undo it. */
interface Declined {
  from: string;
  visitor?: string;
  by: string;
  until: number;
}

const MAX_DECLINED = 1000;

type Announce = Extract<ClientMessage, { type: "announce" }>;

export class Radar extends Hall<RadarSeat> {
  #declined: Declined[];
  #dirty = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#declined = ctx.storage.kv.get<Declined[]>("declined") ?? [];
  }

  protected refuses() {
    return undefined;
  }

  protected seatFor(seat: Seat): RadarSeat {
    return { ...seat, rings: full(LIMITS.rings), changes: full(LIMITS.changes) };
  }

  protected hasSession() {
    return false;
  }

  protected isEmpty() {
    return !this.#declined.length;
  }

  protected persist() {
    if (this.#dirty) this.ctx.storage.kv.put("declined", this.#declined);
    this.#dirty = false;
  }

  protected deadlines() {
    return [
      ...this.#declined.map((d) => d.until),
      ...this.#devices().flatMap(([, seat]) => seat.ringing?.until ?? []),
    ];
  }

  protected expire(now: number) {
    if (this.#declined.some((d) => d.until <= now)) {
      this.#declined = this.#declined.filter((d) => d.until > now);
      this.#dirty = true;
    }
    for (const [ws, seat] of this.#devices())
      if (seat.ringing && seat.ringing.until <= now) this.#endRing(ws, seat);
  }

  protected left(gone: RadarSeat) {
    if (gone.ringing) {
      const inviter = this.socketOf(gone.ringing.from);
      this.send(inviter, { type: "ring-result", to: gone.conn, result: "gone" });
    }
    for (const [ws, seat] of this.#devices())
      if (seat.ringing?.from === gone.conn) this.#endRing(ws, seat);
    if (gone.device?.visible) this.#publish();
  }

  protected async handle(ws: WebSocket, seat: RadarSeat, message: ClientMessage) {
    if (message.type === "announce") return this.#announce(ws, seat, message);
    if (!seat.device) return this.fail(ws, "bad-message");
    switch (message.type) {
      case "ring": {
        const { to, code } = message;
        // The allowance of the visitor outlasts this socket.
        const allowed = await this.visitor(seat.visitor).ring();
        if (seat.gone) return;
        const result = allowed ? this.#ring(seat, seat.device, to, code) : "limited";
        return this.send(ws, { type: "ring-result", to, result });
      }
      case "answer-ring":
        return this.#answer(ws, seat, message.from, message.accept);
      default:
        return this.fail(ws, "bad-message");
    }
  }

  #announce(ws: WebSocket, seat: RadarSeat, { name, kind, visible }: Announce) {
    const before = seat.device;
    const listed = this.#devices().filter(([, other]) => other.device?.visible).length;
    if (visible && !before?.visible && listed >= LIMITS.visibleDevices)
      return this.fail(ws, "too-many-attempts");
    const changed = before
      ? before.visible !== visible || (visible && (before.name !== name || before.kind !== kind))
      : visible;
    // Each one costs a message to every socket in the scope.
    if (before && changed && !take(seat.changes, LIMITS.changes))
      return this.fail(ws, "too-many-attempts");
    seat.device = { name, kind, visible };
    seat.entered = true;
    this.save(ws, seat);
    if (changed) this.#publish();
    else this.#tell(ws, seat);
  }

  #ring(seat: RadarSeat, device: Device, to: string, code: string): RingResult {
    const now = Date.now();
    const { conn: id, visitor, known } = seat;
    if (!take(seat.rings, LIMITS.rings)) return "limited";
    const socket = this.socketOf(to);
    const target = socket && this.seat(socket);
    // Unlisted, elsewhere and unknown are one answer, so that ids cannot be probed.
    if (!target?.device?.visible || to === id) return "gone";
    const cooling = this.#declined.some(
      (d) =>
        d.until > now &&
        (((d.from === id || (known && d.visitor === visitor)) && d.by === to) ||
          (d.from === to && d.by === id)),
    );
    if (cooling) return "limited";
    if (target.ringing && target.ringing.until > now) return "busy";
    if (this.#devices().some(([, s]) => s.ringing?.from === id && s.ringing.until > now))
      return "limited";
    target.ringing = { from: id, until: now + LIMITS.ringTtl };
    this.save(socket!, target);
    this.send(socket, { type: "ringing", from: describe(id, device), code });
    return "delivered";
  }

  #answer(ws: WebSocket, seat: RadarSeat, from: string, accept: boolean) {
    const now = Date.now();
    if (seat.ringing?.from !== from || seat.ringing.until <= now)
      // Too late, or never invited: whatever the browser still shows can go.
      return this.send(ws, { type: "ring-ended", from });
    seat.ringing = undefined;
    const socket = this.socketOf(from);
    if (!accept && this.#declined.length < MAX_DECLINED) {
      const inviter = socket && this.seat(socket);
      this.#declined.push({
        from,
        visitor: inviter?.known ? inviter.visitor : undefined,
        by: seat.conn,
        until: now + LIMITS.declineCooldown,
      });
      this.#dirty = true;
    }
    const result = accept ? "accepted" : "declined";
    this.send(socket, { type: "ring-result", to: seat.conn, result });
  }

  #endRing(ws: WebSocket, seat: RadarSeat) {
    const { from } = seat.ringing!;
    seat.ringing = undefined;
    this.save(ws, seat);
    this.send(ws, { type: "ring-ended", from });
  }

  /** Everyone who has announced, listed or not. */
  #devices(): [WebSocket, RadarSeat][] {
    return this.sockets()
      .map((ws): [WebSocket, RadarSeat] => [ws, this.seat(ws)])
      .filter(([, seat]) => seat.entered);
  }

  #listed(): RadarDevice[] {
    return this.#devices().flatMap(([, { conn, device }]) =>
      device?.visible ? describe(conn, device) : [],
    );
  }

  #tell(ws: WebSocket, { conn }: RadarSeat, listed = this.#listed()) {
    this.send(ws, {
      type: "present",
      devices: listed.filter((device) => device.id !== conn),
      heartbeatSeconds: LIMITS.heartbeat / 1000,
    });
  }

  #publish() {
    const listed = this.#listed();
    for (const [ws, seat] of this.#devices()) this.#tell(ws, seat, listed);
  }
}

const describe = (id: string, { name, kind }: Device): RadarDevice => ({ id, name, kind });
