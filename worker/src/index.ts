// Bridge signalling on Cloudflare: introduces browsers to each other, then gets out of the way.
// File contents, names and shared text never pass through here.
//
// The Worker checks each request and hands its socket to the object that owns it: a Room for each
// pairing session, a Radar for each discovery scope. A Visitor object counts what one address uses.
import { readSettings, type Env, type Settings } from "./config";
import { TICKET, type Ticket } from "./hall";
import { randomId, ROOM, roomNumber } from "./ids";
import { identify, isPrivate, type Client } from "./limits";
import type { ErrorCode, ServerMessage } from "./protocol";
import { ANYONE } from "./visitor";

export { Radar } from "./radar";
export { Room } from "./room";
export { Visitor } from "./visitor";

/** Rooms to try for a new session: 32,768 exist, and most are empty. */
const ROOM_TRIES = 5;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/health" && url.pathname !== "/ws") return status(404);
    if (request.method !== "GET") return status(405);
    if (url.pathname === "/health") return Response.json({ status: "ok" });

    let settings: Settings;
    try {
      settings = readSettings(env);
    } catch (error) {
      // Names the variable, not its value.
      console.error((error as Error).message);
      return status(500);
    }
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return status(426);
    // Browsers always send Origin, so this keeps other sites from using the server.
    const origin = request.headers.get("origin");
    if (origin === null || !settings.origins.includes(origin)) return status(403);
    try {
      return await connect(url.searchParams, request.headers, settings, env, ctx);
    } catch (error) {
      // An object could not be reached: a daily limit of the free plan, or trouble at Cloudflare.
      console.error("An object could not be reached.", (error as Error)?.name);
      return sayAndClose("overloaded", 1013);
    }
  },
} satisfies ExportedHandler<Env>;

async function connect(
  query: URLSearchParams,
  headers: Headers,
  settings: Settings,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const client = identify(headers, settings.trustProxy);
  const visitor = env.VISITOR.idFromName(typeof client === "string" ? client : client.address);
  const place = (room: string, fresh: boolean): Ticket => ({
    conn: randomId(),
    visitor: visitor.toString(),
    known: typeof client !== "string",
    room,
    fresh,
  });
  const admitted = (ticket: Ticket, at: string) => env.VISITOR.get(visitor).admit(ticket.conn, at);
  const enter = async (ticket: Ticket, hall: DurableObjectStub): Promise<Response> => {
    let response: Response | undefined;
    try {
      // A request of our own: nothing the visitor sent reaches the object.
      response = await hall.fetch("https://bridge/", {
        headers: { upgrade: "websocket", [TICKET]: JSON.stringify(ticket) },
      });
      return response;
    } finally {
      if (response?.status !== 101) {
        const held = { sockets: [ticket.conn], sessions: [] };
        ctx.waitUntil(
          env.VISITOR.get(visitor)
            .release(held)
            .catch(() => {}),
        );
      }
    }
  };

  if (query.has("radar")) {
    const scope = scopeOf(settings, client);
    // Said at once, without an object: this is every visitor's answer on a public server.
    if (!scope) return sayAndClose("discovery-off", 1000);
    const ticket = place("", false);
    if (!(await admitted(ticket, `radar:${scope}`))) return status(429);
    return enter(ticket, env.RADAR.get(env.RADAR.idFromName(scope)));
  }

  const wanted = query.get("room");
  if (wanted !== null) {
    if (!ROOM.test(wanted)) return status(400);
    const ticket = place(wanted, false);
    if (!(await admitted(ticket, wanted))) return status(429);
    return enter(ticket, env.ROOM.get(env.ROOM.idFromName(wanted)));
  }

  for (let tries = 0; tries < ROOM_TRIES; tries++) {
    const room = roomNumber();
    const ticket = place(room, true);
    if (!(await admitted(ticket, room))) return status(429);
    const response = await enter(ticket, env.ROOM.get(env.ROOM.idFromName(room)));
    if (response.status !== 409) return response;
  }
  return sayAndClose("overloaded", 1013);
}

/** Who sees whom on the radar; undefined if this visitor may not take part. */
function scopeOf({ discovery }: Settings, client: Client): string | undefined {
  if (discovery === "off") return undefined;
  if (discovery === "server") return "server";
  // Without an address there is no telling who this is near, so it is near nobody.
  if (typeof client === "string") return undefined;
  return isPrivate(client.address) ? "private" : client.address;
}

const status = (code: number) =>
  new Response(null, { status: code, headers: { "cache-control": "no-store" } });

/** A browser cannot read why an upgrade was refused, so this one is accepted and told. */
function sayAndClose(code: ErrorCode, reason: number): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  const message: ServerMessage = { type: "error", code };
  server.send(JSON.stringify(message));
  server.close(reason);
  return new Response(null, { status: 101, webSocket: client });
}

// Which object counts visitors nobody can tell apart is decided by this name.
ANYONE satisfies Client;
