// What one visitor uses: rate limits, open sockets and sessions. One object for each address, one
// for all visitors whose address could not be verified, and one for everybody where addresses are
// not trusted at all. It never stores or logs the address itself.
import { DurableObject } from "cloudflare:workers";
import { LIMITS, type Env } from "./config";
import type { Held } from "./hall";
import { full, isFull, take, type Bucket, type Limit } from "./limits";

/** Where a socket or session lives, so that it can be checked. */
interface Place {
  /** A room number, or a radar scope after "radar:". */
  at: string;
  since: number;
}

interface State {
  upgrades: Bucket;
  attempts: Bucket;
  rings: Bucket;
  sockets: Record<string, Place>;
  sessions: Record<string, Place>;
  audited: number;
}

export const ANYONE = "anyone" as const;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** When to look whether everything here can be forgotten. */
const FORGET = 2 * MINUTE;
/** How often to check that what is counted still exists, in case a release was lost. */
const AUDIT = 60 * MINUTE;
/** The same, when this visitor is refused something: someone is waiting. */
const AUDIT_FULL = 10 * MINUTE;
/** A place this new may not have been taken yet. */
const SETTLING = MINUTE;

export class Visitor extends DurableObject<Env> {
  #state: State;
  #shared: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#shared = ctx.id.equals(env.VISITOR.idFromName(ANYONE));
    this.#state = ctx.storage.kv.get<State>("state") ?? {
      upgrades: full(this.#rate(LIMITS.upgrades)),
      attempts: full(this.#rate(LIMITS.attempts)),
      rings: full(this.#rate(LIMITS.ringAttempts)),
      sockets: {},
      sessions: {},
      audited: 0,
    };
  }

  /** Counts a new socket, or refuses it. */
  async admit(conn: string, at: string): Promise<boolean> {
    const { upgrades, sockets } = this.#state;
    let allowed = take(upgrades, this.#rate(LIMITS.upgrades));
    if (allowed && !this.#shared) {
      allowed = await this.#hasRoom("sockets", LIMITS.socketsPerVisitor);
      if (allowed) sockets[conn] = { at, since: Date.now() };
    }
    await this.#save();
    return allowed;
  }

  /** Counts a request to create or join, and the session to be created. */
  async attempt(create?: { room: string; session: string }): Promise<boolean> {
    const { attempts, sessions } = this.#state;
    let allowed = take(attempts, this.#rate(LIMITS.attempts));
    if (allowed && create && !this.#shared) {
      allowed = await this.#hasRoom("sessions", LIMITS.sessionsPerVisitor);
      if (allowed) sessions[create.session] = { at: create.room, since: Date.now() };
    }
    await this.#save();
    return allowed;
  }

  /** Counts an invitation on the radar. */
  async ring(): Promise<boolean> {
    const allowed = take(this.#state.rings, this.#rate(LIMITS.ringAttempts));
    await this.#save();
    return allowed;
  }

  /** Gives places back. Safe to repeat. */
  async release({ sockets, sessions }: Held): Promise<void> {
    if (this.#shared) return;
    for (const conn of sockets) delete this.#state.sockets[conn];
    for (const id of sessions) delete this.#state.sessions[id];
    await this.#save();
  }

  override async alarm(): Promise<void> {
    if (this.#holds()) await this.#audit();
    const { upgrades, attempts, rings } = this.#state;
    const idle =
      isFull(upgrades, this.#rate(LIMITS.upgrades)) &&
      isFull(attempts, this.#rate(LIMITS.attempts)) &&
      isFull(rings, this.#rate(LIMITS.ringAttempts));
    // No different from a visitor never seen before.
    if (idle && !this.#holds()) return this.ctx.storage.deleteAll();
    await this.#save();
  }

  #rate(limit: Limit) {
    return this.#shared ? limit.shared : limit.visitor;
  }

  #holds() {
    const { sockets, sessions } = this.#state;
    return Object.keys(sockets).length + Object.keys(sessions).length > 0;
  }

  async #hasRoom(what: "sockets" | "sessions", most: number): Promise<boolean> {
    const count = () => Object.keys(this.#state[what]).length;
    if (count() < most) return true;
    if (Date.now() - this.#state.audited < AUDIT_FULL) return false;
    await this.#audit();
    return count() < most;
  }

  /** Asks each room about the places counted here, and forgets those that are gone. */
  async #audit() {
    const now = Date.now();
    this.#state.audited = now;
    const asked = new Map<string, Held>();
    for (const what of ["sockets", "sessions"] as const)
      for (const [id, place] of Object.entries(this.#state[what])) {
        if (now - place.since < SETTLING) continue;
        const held = asked.get(place.at) ?? { sockets: [], sessions: [] };
        held[what].push(id);
        asked.set(place.at, held);
      }
    await Promise.all(
      [...asked].map(async ([at, held]) => {
        // Without an answer nothing is known, so the places stay counted.
        const kept = await this.#hall(at)
          .audit(held)
          .catch(() => held);
        for (const what of ["sockets", "sessions"] as const)
          for (const id of held[what]) if (!kept[what].includes(id)) delete this.#state[what][id];
      }),
    );
  }

  #hall(at: string) {
    const { ROOM, RADAR } = this.env;
    return at.startsWith("radar:")
      ? RADAR.get(RADAR.idFromName(at.slice("radar:".length)))
      : ROOM.get(ROOM.idFromName(at));
  }

  async #save() {
    this.ctx.storage.kv.put("state", this.#state);
    const wanted = Date.now() + (this.#holds() ? AUDIT : FORGET);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || wanted < alarm) await this.ctx.storage.setAlarm(wanted);
  }
}
