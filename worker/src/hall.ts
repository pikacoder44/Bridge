// What a pairing session and a radar scope have in common: an object that holds sockets.
//
// The object may be evicted from memory between any two events while its sockets stay open, so
// nothing that matters lives in a field only. What belongs to one socket is in its attachment; the
// rest is in storage. There are no timers, which would keep the object in memory: one alarm is set
// for whatever is due next, and everything overdue is applied before each event.
import { DurableObject } from "cloudflare:workers";
import { LIMITS, type Env } from "./config";
import { full, take, type Bucket } from "./limits";
import {
  closes,
  isTooLong,
  parseMessage,
  PING,
  PONG,
  type ClientMessage,
  type ErrorCode,
  type ServerMessage,
} from "./protocol";

/** What the Worker tells the object about a socket it has admitted. */
export interface Ticket {
  conn: string;
  /** The id of the visitor's object, not the address. */
  visitor: string;
  /** Whether that visitor is one address, and not a crowd that cannot be told apart. */
  known: boolean;
  /** The room number; empty for the radar. */
  room: string;
  /** Whether the room was picked for a new session, and must be empty. */
  fresh: boolean;
}

/** Kept with each socket, at most 16 KiB. */
export interface Seat extends Ticket {
  since: number;
  seen: number;
  budget: Bucket;
  /** Whether it takes part: a member of the session, or on the radar. */
  entered: boolean;
  /** Closed by us or by the browser. Nothing more is sent or read. */
  gone: boolean;
}

/** What a visitor's object asks about, to find places it counts that no longer exist. */
export interface Held {
  sockets: string[];
  sessions: string[];
}

export const TICKET = "x-bridge-ticket";

export abstract class Hall<S extends Seat = Seat> extends DurableObject<Env> {
  /** One copy of each attachment, so that two handlers cannot overwrite each other's changes. */
  #seats = new Map<string, S>();
  #turns = new Map<string, Promise<void>>();
  #released = new Map<string, Held>();
  #alarm: number | null | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  // For the room and the radar

  /** An HTTP status to refuse with, or undefined. */
  protected abstract refuses(ticket: Ticket): number | undefined;
  protected abstract seatFor(seat: Seat): S;
  protected abstract handle(ws: WebSocket, seat: S, message: ClientMessage): void | Promise<void>;
  /** The socket of someone who took part is gone. */
  protected abstract left(seat: S): void;
  /** Applies what is due. */
  protected abstract expire(now: number): void;
  /** When `expire` has something to do next. */
  protected abstract deadlines(): number[];
  /** Writes what changed. */
  protected abstract persist(): void;
  /** Whether the stored state can go once the last socket has. */
  protected abstract isEmpty(): boolean;
  protected abstract hasSession(id: string): boolean;

  // Events

  override async fetch(request: Request): Promise<Response> {
    // Only the Worker can reach this, and it builds the request itself.
    const ticket = JSON.parse(request.headers.get(TICKET)!) as Ticket;
    this.#tidy();
    const refused = this.sockets().length >= LIMITS.socketsPerObject ? 503 : this.refuses(ticket);
    if (refused) {
      await this.#settle();
      return new Response(null, { status: refused });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    const now = Date.now();
    const seat = this.seatFor({
      ...ticket,
      since: now,
      seen: now,
      budget: full(LIMITS.messages),
      entered: false,
      gone: false,
    });
    this.ctx.acceptWebSocket(server, [seat.conn]);
    this.save(server, seat);
    await this.#settle();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const { conn } = this.seat(ws);
    // Entering waits for the visitor's object. What the same socket sends meanwhile waits its turn;
    // other sockets do not.
    const before = this.#turns.get(conn);
    const turn = (async () => {
      await before;
      await this.#receive(ws, data);
    })();
    this.#turns.set(conn, turn);
    await turn;
    if (this.#turns.get(conn) === turn) this.#turns.delete(conn);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.#closed(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.#closed(ws);
  }

  override async alarm(): Promise<void> {
    this.#alarm = null;
    this.#tidy();
    await this.#settle();
  }

  /** Which of these still exist. */
  async audit({ sockets, sessions }: Held): Promise<Held> {
    this.#tidy();
    const open = new Set(this.sockets().map((ws) => this.seat(ws).conn));
    const held = {
      sockets: sockets.filter((conn) => open.has(conn)),
      sessions: sessions.filter((id) => this.hasSession(id)),
    };
    await this.#settle();
    return held;
  }

  async #closed(ws: WebSocket) {
    const seat = this.seat(ws);
    this.#tidy();
    this.drop(ws);
    this.#seats.delete(seat.conn);
    await this.#settle();
  }

  async #receive(ws: WebSocket, data: string | ArrayBuffer) {
    const seat = this.seat(ws);
    if (seat.gone) return;
    const entered = seat.entered;
    try {
      seat.seen = Date.now();
      this.#tidy();
      if (!seat.gone) await this.#read(ws, seat, data);
      if (!seat.gone) this.save(ws, seat);
      await this.#settle();
    } catch (error) {
      // Most likely a daily limit of the free plan. Only its kind is logged: a message could quote
      // what was being stored.
      console.error("A message could not be handled.", (error as Error)?.name);
      // Whoever is already in can go on signalling, which stores nothing. What could not be stored
      // is tried again with the next event.
      if (!entered) this.fail(ws, "overloaded");
    }
  }

  async #read(ws: WebSocket, seat: S, data: string | ArrayBuffer) {
    if (typeof data !== "string") return this.fail(ws, "bad-message");
    if (isTooLong(data)) return this.drop(ws, 1009);
    if (!take(seat.budget, LIMITS.messages)) return this.fail(ws, "too-many-attempts");
    const message = parseMessage(data);
    if (!message) return this.fail(ws, "bad-message");
    await this.handle(ws, seat, message);
  }

  // Sockets

  protected sockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => this.#isLive(ws));
  }

  protected socketOf(conn: string | null): WebSocket | undefined {
    if (conn === null) return undefined;
    return this.ctx.getWebSockets(conn).find((ws) => this.#isLive(ws));
  }

  #isLive(ws: WebSocket) {
    return ws.readyState === WebSocket.OPEN && !this.seat(ws).gone;
  }

  protected seat(ws: WebSocket): S {
    const stored = ws.deserializeAttachment() as S;
    const known = this.#seats.get(stored.conn);
    if (known) return known;
    if (!stored.gone) this.#seats.set(stored.conn, stored);
    return stored;
  }

  protected save(ws: WebSocket, seat: S) {
    this.#seats.set(seat.conn, seat);
    ws.serializeAttachment(seat);
  }

  protected send(ws: WebSocket | undefined, message: ServerMessage) {
    try {
      ws?.send(JSON.stringify(message));
    } catch {
      // It closed this moment. Its close event does the rest.
    }
  }

  protected fail(ws: WebSocket, code: ErrorCode) {
    this.send(ws, { type: "error", code });
    if (closes(code)) this.drop(ws);
  }

  /** Ends a socket and gives its place back. Safe to repeat. */
  protected drop(ws: WebSocket, status = 1000) {
    const seat = this.seat(ws);
    if (seat.gone) return;
    seat.gone = true;
    try {
      ws.serializeAttachment(seat);
      ws.close(status);
    } catch {
      // Already closed by the other side.
    }
    this.release(seat.visitor, { sockets: [seat.conn], sessions: [] });
    if (seat.entered) this.left(seat);
  }

  protected release(visitor: string, { sockets, sessions }: Held) {
    const held = this.#released.get(visitor) ?? { sockets: [], sessions: [] };
    held.sockets.push(...sockets);
    held.sessions.push(...sessions);
    this.#released.set(visitor, held);
  }

  protected visitor(id: string) {
    return this.env.VISITOR.get(this.env.VISITOR.idFromString(id));
  }

  // Time

  #tidy() {
    const now = Date.now();
    for (const ws of this.sockets()) {
      const seat = this.seat(ws);
      const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      const silent = now - Math.max(seat.seen, pinged) > LIMITS.silentAfter;
      const late = !seat.entered && now - seat.since >= LIMITS.enterWithin;
      if (silent || late) this.drop(ws);
    }
    this.expire(now);
  }

  /** Runs at the end of every event. */
  async #settle() {
    for (const [visitor, held] of this.#released)
      // If this fails, the visitor's own audit finds out later.
      this.ctx.waitUntil(
        this.visitor(visitor)
          .release(held)
          .catch(() => {}),
      );
    this.#released.clear();

    const sockets = this.sockets();
    if (!sockets.length && this.isEmpty()) {
      this.#alarm = null;
      await this.ctx.storage.deleteAlarm();
      // Leaves no trace of the session, and nothing that counts towards stored data.
      await this.ctx.storage.deleteAll();
      return;
    }
    this.persist();
    await this.#schedule(sockets);
  }

  /** Each change of the alarm is a row written, so one that is early enough is left alone. */
  async #schedule(sockets: WebSocket[]) {
    const now = Date.now();
    const due = Math.min(
      ...this.deadlines(),
      ...sockets
        .map((ws) => this.seat(ws))
        .filter((seat) => !seat.entered)
        .map((seat) => seat.since + LIMITS.enterWithin),
    );
    const wanted = Math.min(due, sockets.length ? now + LIMITS.sweep : Infinity);
    this.#alarm ??= await this.ctx.storage.getAlarm();
    const keep =
      this.#alarm !== null &&
      this.#alarm <= wanted &&
      this.#alarm >= Math.min(due, now + LIMITS.sweep / 2);
    if (keep || wanted === Infinity) return;
    await this.ctx.storage.setAlarm(wanted);
    this.#alarm = wanted;
  }
}
