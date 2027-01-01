import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env as provided } from "cloudflare:workers";
import { afterEach, expect } from "vitest";
import { LIMITS, type Env } from "../src/config";
import worker from "../src/index";

export const env = provided as unknown as Env;
export const ORIGIN = "https://bridge.test";
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const shipped = structuredClone(LIMITS);
afterEach(() => void Object.assign(LIMITS, structuredClone(shipped)));

let addresses = 0;
/** An address no test has used. */
export const visitor = () => `198.18.${++addresses >> 8}.${addresses & 255}`;

export type Message = Record<string, any>;

export class Socket {
  #queue: Message[] = [];
  #waiting: (() => void)[] = [];
  closed = false;
  code?: number;

  constructor(readonly ws: WebSocket) {
    const wake = () => this.#waiting.splice(0).forEach((resolve) => resolve());
    ws.addEventListener("message", ({ data }) => {
      this.#queue.push(JSON.parse(data as string));
      wake();
    });
    ws.addEventListener("close", ({ code }) => {
      this.closed = true;
      this.code = code;
      wake();
    });
    ws.accept();
  }

  send(message: Message) {
    this.ws.send(JSON.stringify(message));
  }

  /** The next message, or null once the server closes the socket. */
  async next(): Promise<Message | null> {
    const until = Date.now() + 5000;
    while (!this.#queue.length) {
      if (this.closed) return null;
      if (Date.now() > until) throw new Error("the server went silent");
      await Promise.race([new Promise<void>((r) => this.#waiting.push(r)), sleep(1000)]);
    }
    return this.#queue.shift()!;
  }

  async expect(type: string): Promise<Message> {
    const message = await this.next();
    expect(message, `expected ${type}`).toMatchObject({ type });
    return message!;
  }

  async error(code: string) {
    expect(await this.next()).toEqual({ type: "error", code });
  }

  /** The error, and then the end. */
  async refused(code: string) {
    await this.error(code);
    expect(await this.next()).toBeNull();
  }

  /** Nothing is queued: the next thing to arrive answers a message sent now. */
  async quiet() {
    this.send({ type: "signal", to: "nobody", data: 0 });
    await this.error("peer-unavailable");
  }

  close() {
    this.ws.close(1000);
  }
}

export interface Open {
  ip?: string | null;
  headers?: Record<string, string>;
  settings?: Partial<Env>;
}

/** What the Worker answers to an upgrade. `query` is what the browser puts in the address. */
export async function upgrade(query = "", { ip = visitor(), headers, settings }: Open = {}) {
  const request = new Request(`https://signalling.test/ws${query}`, {
    headers: {
      upgrade: "websocket",
      origin: ORIGIN,
      ...(ip === null ? {} : { "cf-connecting-ip": ip }),
      ...headers,
    },
  });
  return worker.fetch(
    request as Parameters<typeof worker.fetch>[0],
    { ...env, ...settings },
    createExecutionContext(),
  );
}

export async function open(query = "", options?: Open): Promise<Socket> {
  const response = await upgrade(query, options);
  expect(response.status).toBe(101);
  return new Socket(response.webSocket!);
}

export const roomOf = (secret: string) => secret.slice(0, 3);
const at = (secret: string) => `?room=${roomOf(secret)}`;

export interface Device {
  socket: Socket;
  welcome: Message;
  id: string;
  token: string;
  code: string;
}

async function enter(query: string, message: Message, options?: Open): Promise<Device> {
  const socket = await open(query, options);
  socket.send(message);
  const welcome = await socket.expect("welcome");
  return {
    socket,
    welcome,
    id: welcome.peerId,
    token: welcome.resumeToken,
    code: welcome.invite?.code,
  };
}

export const create = (options?: Open) => enter("", { type: "create", name: "Host" }, options);
export const join = (code: string, name = "Guest", options?: Open) =>
  enter(at(code), { type: "join", code, name }, options);
export const resume = (token: string, options?: Open) =>
  enter(at(token), { type: "resume", resumeToken: token }, options);

/** Two devices in one session, with the host's join notices consumed. */
export async function pair(): Promise<[Device, Device]> {
  const host = await create();
  const guest = await join(host.code);
  await host.socket.expect("peer-joined");
  await host.socket.expect("invite");
  return [host, guest];
}

export async function invite({ socket }: Device): Promise<string> {
  socket.send({ type: "invite" });
  return (await socket.expect("invite")).invite.code;
}

export async function refuses(query: string, message: Message, code: string, options?: Open) {
  const socket = await open(query, options);
  socket.send(message);
  await socket.error(code);
  return socket;
}

export const refusesJoin = (code: string, error = "not-found") =>
  refuses(at(code), { type: "join", code, name: "Guest" }, error);
export const refusesResume = (token: string) =>
  refuses(at(token), { type: "resume", resumeToken: token }, "resume-failed");

export const room = (secret: string) => env.ROOM.get(env.ROOM.idFromName(roomOf(secret)));
export const visitorOf = (name: string) => env.VISITOR.get(env.VISITOR.idFromName(name));

/** `runInDurableObject`, whose own types are too deep for the compiler with these classes. */
export const inside = runInDurableObject as unknown as <T>(
  stub: object,
  run: (instance: any, state: DurableObjectState) => T | Promise<T>,
) => Promise<T>;
