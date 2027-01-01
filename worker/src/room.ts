// One pairing session: members, pairing code, resume tokens, grace periods and the signals between
// members. The same rules as server/src/state.rs.
import { iceServers, LIMITS, MAX_MEMBERS, readSettings, type Env } from "./config";
import { Hall, type Held, type Seat, type Ticket } from "./hall";
import { fingerprint, pairingCode, randomId, resumeToken } from "./ids";
import { full, take, type Bucket } from "./limits";
import type { ClientMessage, ErrorCode, Invite, PeerInfo, ServerMessage } from "./protocol";

interface RoomSeat extends Seat {
  member?: string;
  /** Here, not in storage: a rename would otherwise write a row, and rows are limited per day. */
  name?: string;
  failed: number;
}

interface Member {
  id: string;
  name: string;
  /** SHA-256 of the resume token. */
  token: string;
  visitor: string;
  /** Its socket, or null while it is offline and may come back before `until`. */
  conn: string | null;
  until: number;
}

interface Session {
  id: string;
  room: string;
  /** The object of the visitor who created it, for their allowance. */
  owner: string;
  created: number;
  /** Whether anyone ever joined. If not, the session dies with its code. */
  joined: boolean;
  code: { value: string; until: number; wrong: number } | null;
  invites: Bucket;
  members: Member[];
}

export class Room extends Hall<RoomSeat> {
  #session: Session | undefined;
  #dirty = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#session = ctx.storage.kv.get<Session>("session");
    if (!this.#session) return;
    for (const ws of ctx.getWebSockets()) {
      const { member: id, name, conn } = this.seat(ws);
      const member = this.#session.members.find((m) => m.id === id && m.conn === conn);
      if (member && name) member.name = name;
    }
  }

  // Hall

  protected refuses({ fresh }: Ticket) {
    // Also while another creator is still on the way in.
    return fresh && (this.#session || this.sockets().length) ? 409 : undefined;
  }

  protected seatFor(seat: Seat): RoomSeat {
    return { ...seat, failed: 0 };
  }

  protected hasSession(id: string) {
    return this.#session?.id === id;
  }

  protected isEmpty() {
    return !this.#session;
  }

  protected persist() {
    if (!this.#dirty) return;
    if (this.#session) this.ctx.storage.kv.put("session", this.#session);
    else this.ctx.storage.kv.delete("session");
    this.#dirty = false;
  }

  protected deadlines() {
    const session = this.#session;
    if (!session) return [];
    const offline = session.members.filter((m) => m.conn === null).map((m) => m.until);
    return session.code ? [session.code.until, ...offline] : offline;
  }

  protected left({ member: id, conn }: RoomSeat) {
    const member = this.#session?.members.find((m) => m.id === id);
    // Not if a resumed socket has taken over.
    if (member?.conn === conn) this.#disconnect(member);
  }

  protected expire(now: number) {
    const session = this.#session;
    if (!session) return;
    // Sockets that ended without an event, as in a deployment.
    for (const member of session.members)
      if (member.conn !== null && !this.socketOf(member.conn)) {
        this.release(member.visitor, { sockets: [member.conn], sessions: [] });
        this.#disconnect(member);
      }
    if (session.code && session.code.until <= now) {
      if (!session.joined) return this.#expired(session);
      session.code = null;
      this.#dirty = true;
      this.#broadcast({ type: "invite", invite: null });
    }
    for (const member of session.members.filter((m) => m.conn === null && m.until <= now))
      this.#remove(member);
  }

  protected async handle(ws: WebSocket, seat: RoomSeat, message: ClientMessage) {
    const session = this.#session;
    const member = session?.members.find((m) => m.id === seat.member && m.conn === seat.conn);
    if (!seat.entered) return this.#enter(ws, seat, message);
    if (!session || !member) return this.drop(ws);
    switch (message.type) {
      case "invite":
        return this.#invite(ws, session);
      case "rename":
        seat.name = member.name = message.name;
        return this.#broadcast({ type: "peer-updated", peer: info(member) }, member);
      case "signal": {
        const target = session.members.find((m) => m.id === message.to && m !== member);
        const socket = this.socketOf(target?.conn ?? null);
        if (!socket) return this.fail(ws, "peer-unavailable");
        return this.send(socket, { type: "signal", from: member.id, data: message.data });
      }
      case "leave":
        this.#remove(member);
        return this.drop(ws);
      default:
        return this.fail(ws, "bad-message");
    }
  }

  // Entering

  async #enter(ws: WebSocket, seat: RoomSeat, message: ClientMessage) {
    switch (message.type) {
      case "create": {
        if (!seat.fresh) return this.fail(ws, "bad-message");
        const id = randomId();
        const allowed = await this.visitor(seat.visitor).attempt({ room: seat.room, session: id });
        // Everything may have changed while waiting.
        if (!allowed) return this.fail(ws, "too-many-attempts");
        if (seat.gone || this.#session)
          return this.release(seat.visitor, { sockets: [], sessions: [id] });
        this.#session = {
          id,
          room: seat.room,
          owner: seat.visitor,
          created: Date.now(),
          joined: false,
          code: null,
          invites: full(LIMITS.invites),
          members: [],
        };
        this.#newCode(this.#session);
        this.#admit(ws, seat, this.#session, message.name);
        return;
      }
      case "join": {
        const allowed = await this.visitor(seat.visitor).attempt();
        if (seat.gone) return;
        if (!allowed) return this.fail(ws, "too-many-attempts");
        return this.#join(ws, seat, message.code, message.name);
      }
      // Not rate limited beyond the upgrade: join spam must not stop sessions recovering.
      case "resume":
        return this.#resume(ws, seat, message.resumeToken);
      case "announce":
        return this.fail(
          ws,
          readSettings(this.env).discovery === "off" ? "discovery-off" : "bad-message",
        );
      default:
        return this.fail(ws, "bad-message");
    }
  }

  #join(ws: WebSocket, seat: RoomSeat, code: string, name: string) {
    const session = this.#session;
    if (!session?.code || session.code.value !== code || session.code.until <= Date.now()) {
      if (session) this.#countGuess(session);
      return this.#refuse(ws, seat, "not-found");
    }
    if (session.members.length >= MAX_MEMBERS) return this.fail(ws, "session-full");
    session.code = null;
    if (!session.joined)
      // A first device that dropped while waiting now gets the full grace period.
      for (const member of session.members)
        if (member.conn === null) member.until = Date.now() + LIMITS.grace;
    session.joined = true;
    const member = this.#admit(ws, seat, session, name);
    this.#broadcast({ type: "peer-joined", peer: info(member) }, member);
    this.#broadcast({ type: "invite", invite: null }, member);
  }

  #resume(ws: WebSocket, seat: RoomSeat, token: string) {
    const session = this.#session;
    const hash = fingerprint(token);
    const member = session?.members.find((m) => m.token === hash);
    if (!session || !member) return this.#refuse(ws, seat, "resume-failed");
    const replaced = this.socketOf(member.conn);
    this.#seatMember(ws, seat, session, member);
    if (replaced) this.drop(replaced);
    this.#broadcast({ type: "peer-updated", peer: info(member) }, member);
  }

  #refuse(ws: WebSocket, seat: RoomSeat, code: ErrorCode) {
    seat.failed += 1;
    this.fail(ws, seat.failed >= LIMITS.failedJoins ? "too-many-attempts" : code);
  }

  /** The room number in a code is not secret, so guesses are also counted for each code, whoever
   *  makes them. */
  #countGuess(session: Session) {
    if (!session.code) return;
    session.code.wrong += 1;
    this.#dirty = true;
    if (session.code.wrong < LIMITS.wrongGuesses) return;
    // No later than the old one would have: guessing must not keep a forgotten code alive.
    const { until } = session.code;
    this.#newCode(session).until = until;
    this.#broadcast({ type: "invite", invite: invite(session) });
  }

  #admit(ws: WebSocket, seat: RoomSeat, session: Session, name: string): Member {
    const member = { id: randomId(), name, token: "", visitor: "", conn: null, until: 0 };
    session.members.push(member);
    this.#seatMember(ws, seat, session, member);
    return member;
  }

  /** Puts a member on this socket, with a new token, and welcomes it. */
  #seatMember(ws: WebSocket, seat: RoomSeat, session: Session, member: Member) {
    const token = resumeToken(session.room);
    member.token = fingerprint(token);
    member.conn = seat.conn;
    member.visitor = seat.visitor;
    seat.entered = true;
    seat.member = member.id;
    seat.name = member.name;
    this.save(ws, seat);
    this.#dirty = true;
    this.send(ws, {
      type: "welcome",
      peerId: member.id,
      resumeToken: token,
      peers: session.members.filter((m) => m !== member).map(info),
      iceServers: iceServers(readSettings(this.env)),
      invite: invite(session),
      heartbeatSeconds: LIMITS.heartbeat / 1000,
    });
  }

  // Changes

  /** Replaces the session's code and tells everyone. A session asking too often is told the code it
   *  already has. */
  #invite(ws: WebSocket, session: Session) {
    if (!take(session.invites, LIMITS.invites))
      return this.send(ws, { type: "invite", invite: invite(session) });
    this.#newCode(session);
    this.#broadcast({ type: "invite", invite: invite(session) });
  }

  #newCode(session: Session) {
    let value = pairingCode(session.room);
    while (value === session.code?.value) value = pairingCode(session.room);
    let until = Date.now() + LIMITS.codeTtl;
    // An unjoined session dies with its code, so this also bounds how long renewing keeps it.
    if (!session.joined) until = Math.min(until, session.created + LIMITS.unjoinedLifetime);
    this.#dirty = true;
    return (session.code = { value, until, wrong: 0 });
  }

  /** The socket closed without `leave`: keep the member for the grace period. */
  #disconnect(member: Member) {
    const session = this.#session;
    if (!session) return;
    const grace = session.joined ? LIMITS.grace : Math.min(LIMITS.grace, LIMITS.unjoinedGrace);
    member.conn = null;
    member.until = Date.now() + grace;
    this.#dirty = true;
    this.#broadcast({ type: "peer-updated", peer: info(member) }, member);
  }

  #remove(member: Member) {
    const session = this.#session;
    if (!session) return;
    session.members = session.members.filter((m) => m !== member);
    this.#dirty = true;
    if (session.members.length) this.#broadcast({ type: "peer-left", peerId: member.id });
    else this.#end(session);
  }

  #expired(session: Session) {
    const sockets = session.members.flatMap((m) => this.socketOf(m.conn) ?? []);
    this.#end(session);
    for (const ws of sockets) this.fail(ws, "expired");
  }

  #end(session: Session) {
    this.#session = undefined;
    this.#dirty = true;
    const ended: Held = { sockets: [], sessions: [session.id] };
    this.release(session.owner, ended);
  }

  #broadcast(message: ServerMessage, except?: Member) {
    for (const member of this.#session?.members ?? [])
      if (member !== except) this.send(this.socketOf(member.conn), message);
  }
}

const info = ({ id, name, conn }: Member): PeerInfo => ({ id, name, online: conn !== null });

const invite = ({ code }: Session): Invite | null =>
  code && {
    code: code.value,
    expiresInSeconds: Math.max(0, Math.ceil((code.until - Date.now()) / 1000)),
  };
