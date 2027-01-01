// Checks that a deployed signalling server tells visitors apart and cannot be lied to about it.
// What to run where: docs/PRODUCTION_DEPLOYMENT.md, "Turning on per-visitor limits".
//   node scripts/probe-limits.mjs <server URL> <allowed origin>
//     First network. Uses up this visitor's sessions, tries to get more with forged headers, prints
//     the command for the second network, and holds the sessions until that has finished.
//   node scripts/probe-limits.mjs <server URL> <allowed origin> --other <code> <first address>
//     Second network, meanwhile. Asks for a session, then again while claiming to be the first.
//     With the code it joins one of the first's sessions, and through that asks the first, before
//     and after, whether the server still counts all of them.
// Exits with 0 only if every check passed. An answer that proves nothing (an HTTP error, a timeout,
// a dropped connection, nonsense) fails the check. It opens about 30 sockets, far from any limit all
// visitors share.
//
// It speaks WebSocket over node:http because Node's own WebSocket hides the HTTP status, and a
// forged header refused with 403 must not look like a server that is down.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const ALLOWANCE = 20;
const FULL = "too-many-attempts";
/** For each connection, and for each answer. Shorter in the tests. */
const TIMEOUT = Number(process.env.PROBE_TIMEOUT_MS) || 15_000;
/** A sleeping free service can take a minute to start. */
const WAKE = Number(process.env.PROBE_WAKE_MS) || 90_000;
/** The server pings every 25 s. */
const SILENT = 70_000;
/** The server's rate limit gives the same error as a full allowance, so stay clear of it. */
const PACE = Math.min(2_000, TIMEOUT);
const MAX_FRAME = 64 * 1024;

const USAGE =
  "usage: node scripts/probe-limits.mjs <server URL> <allowed origin> [--other <code> <address>]";

// Anything that ends the process before a verdict is a failure.
process.exitCode = 1;

let server, origin, family;
let stopping = false;
/** Everything to close at the end: connections, and requests that have no answer yet. */
const open = new Set();

function check(result, what, otherwise) {
  const passed = Boolean(result);
  if (stopping) return passed;
  console.log(passed ? `PASS  ${what}` : `FAIL  ${what}\n      ${otherwise}`);
  return passed;
}

/** One WebSocket. Emits "message" for each JSON message, and settles `lost` once when it ends. */
class Connection extends EventEmitter {
  #socket;
  #buffer = Buffer.alloc(0);
  #parts = [];
  #closing = false;
  #heard = false;
  #pong = null;
  #settle;
  /** Set for a session someone has joined: the server would keep it for five minutes after a drop. */
  leaves = false;
  /** Why it ended, or null while it is open. */
  ended = null;
  lost = new Promise((resolve) => (this.#settle = resolve));

  constructor(socket, head) {
    super();
    this.#socket = socket;
    open.add(this);
    socket.setTimeout(SILENT, () => this.#end("the server went silent"));
    socket.on("error", (error) => this.#end(reason(error)));
    socket.on("close", () => this.#end("the connection was dropped"));
    socket.on("data", (data) => this.#read(data));
    if (head.length) this.#read(head);
  }

  #end(why) {
    if (this.ended === null) {
      this.ended = why;
      this.#settle(why);
    }
    open.delete(this);
    this.#socket.destroy();
  }

  #read(data) {
    this.#buffer = Buffer.concat([this.#buffer, data]);
    while (this.ended === null && this.#buffer.length >= 2) {
      const [first, second] = this.#buffer;
      let length = second & 0x7f;
      let start = 2;
      if (length === 126) {
        if (this.#buffer.length < 4) return;
        length = this.#buffer.readUInt16BE(2);
        start = 4;
      }
      // 127 announces more than 64 KiB, and a server never masks. Bridge sends neither.
      if (length === 127 || second & 0x80 || length > MAX_FRAME)
        return this.#end("a malformed frame");
      if (this.#buffer.length < start + length) return;
      const payload = this.#buffer.subarray(start, start + length);
      this.#buffer = this.#buffer.subarray(start + length);
      this.#frame(first, payload);
    }
  }

  #frame(first, payload) {
    const opcode = first & 0x0f;
    if (opcode === 0x9) {
      // The server pings at once, and closes right after an error. A pong that crosses with that
      // resets the connection, and the error is lost. So the first pong waits for the answer.
      if (this.#heard) this.#write(0xa, payload);
      else this.#pong = payload;
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x8) {
      this.#write(0x8, payload);
      return this.#end("the server closed it");
    }
    if (opcode !== 0x1 && !(opcode === 0x0 && this.#parts.length))
      return this.#end("a malformed frame");
    this.#parts.push(payload);
    if (!(first & 0x80)) return;
    const text = Buffer.concat(this.#parts).toString();
    this.#parts = [];
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return this.#end("a malformed message");
    }
    if (typeof message?.type !== "string") return this.#end("a malformed message");
    this.#heard = true;
    if (this.#pong && message.type !== "error") this.#write(0xa, this.#pong);
    this.#pong = null;
    this.emit("message", message);
    // The server says why and then closes.
    if (message.type === "error" && message.code === "expired") this.#end("expired");
  }

  #write(opcode, payload) {
    if (!this.#socket.writable) return;
    const mask = randomBytes(4);
    const long = payload.length > 125;
    const header = Buffer.alloc(long ? 4 : 2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | (long ? 126 : payload.length);
    if (long) header.writeUInt16BE(payload.length, 2);
    this.#socket.write(Buffer.concat([header, mask, payload.map((byte, i) => byte ^ mask[i % 4])]));
  }

  send(message) {
    this.#write(0x1, Buffer.from(JSON.stringify(message)));
  }

  /** Sends, and waits for the answer: `{ message }`, or `{ failed }` with the reason. */
  ask(message, isAnswer, within = TIMEOUT) {
    return new Promise((resolve) => {
      const finish = (outcome) => {
        clearTimeout(timer);
        this.off("message", listen);
        resolve(outcome);
      };
      const listen = (answer) => isAnswer(answer) && finish({ message: answer });
      const timer = setTimeout(
        () => finish({ failed: `no answer within ${within / 1000} s` }),
        within,
      );
      this.on("message", listen);
      this.lost.then((why) => finish({ failed: why }));
      this.send(message);
    });
  }

  /** A server on Cloudflare does not ping. It asks to be pinged, in exactly these bytes. */
  beat(seconds) {
    if (!(seconds > 0)) return;
    const ping = () => this.#write(0x1, Buffer.from('{"type":"ping"}'));
    const timer = setInterval(ping, seconds * 1000);
    this.lost.then(() => clearInterval(timer));
  }

  /** Says goodbye, and does not wait long for the other side to. */
  close() {
    if (this.#closing || this.ended !== null) return;
    this.#closing = true;
    if (this.leaves) this.send({ type: "leave" });
    this.#write(0x8, Buffer.from([0x03, 0xe8]));
    this.#socket.end();
    setTimeout(() => this.#end("closed here"), 1_000);
  }
}

const reason = (error) => error.code ?? error.message;

/** Starts a request that `cleanUp` can abort. */
function start(path, headers) {
  const request = (server.protocol === "https:" ? https : http).request({
    // Without the brackets of an IPv6 address.
    host: server.hostname.replace(/^\[|\]$/g, ""),
    port: server.port,
    path,
    family,
    agent: false,
    headers: { "user-agent": "node", ...headers },
  });
  const entry = { close: () => request.destroy() };
  open.add(entry);
  const timer = setTimeout(
    () => request.destroy(new Error(`no answer within ${TIMEOUT / 1000} s`)),
    TIMEOUT,
  );
  request.on("close", () => {
    clearTimeout(timer);
    open.delete(entry);
  });
  return { request, answered: () => clearTimeout(timer) };
}

/** `{ connection }`, `{ status }` if HTTP refused the upgrade, or `{ failed }`. */
function connect(path, headers) {
  if (stopping) return Promise.resolve({ failed: "stopped" });
  return new Promise((resolve) => {
    const key = randomBytes(16).toString("base64");
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    const { request, answered } = start(path, {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": key,
      origin,
      ...headers,
    });
    request.on("upgrade", (response, socket, head) => {
      answered();
      if (response.statusCode !== 101 || response.headers["sec-websocket-accept"] !== accept) {
        socket.on("error", () => {});
        socket.destroy();
        return resolve({ failed: "a malformed WebSocket handshake" });
      }
      resolve({ connection: new Connection(socket, head) });
    });
    request.on("response", (response) => {
      resolve({ status: response.statusCode });
      request.destroy();
    });
    request.on("error", (error) => resolve({ failed: reason(error) }));
    // Also after an answer, when it changes nothing.
    request.on("close", () => resolve({ failed: "the connection was dropped" }));
    request.end();
  });
}

const isWelcome = (message) =>
  typeof message.peerId === "string" &&
  Array.isArray(message.peers) &&
  message.peers.every((peer) => typeof peer?.id === "string");

/** Opens a socket and creates or joins: `{ welcome, connection }`, `{ code }` for the server's error,
 *  `{ status }` or `{ failed }`. */
async function enter(message, headers = {}) {
  // Where a server on Cloudflare finds the session. The Rust one ignores it.
  const path = message.code ? `/ws?room=${message.code.slice(0, 3)}` : "/ws";
  const { connection, ...refused } = await connect(path, headers);
  if (!connection) return refused;
  const outcome = await connection.ask(
    message,
    ({ type }) => type === "welcome" || type === "error",
  );
  const answer = outcome.message;
  if (answer?.type === "welcome" && isWelcome(answer)) {
    connection.beat(answer.heartbeatSeconds);
    return { welcome: answer, connection };
  }
  connection.close();
  if (answer?.type === "error" && typeof answer.code === "string") return { code: answer.code };
  return { failed: outcome.failed ?? "a malformed message" };
}

let lastCreate = 0;
function create(headers) {
  lastCreate = Date.now();
  return enter({ type: "create", name: "probe" }, headers);
}

function describe({ welcome, code, status, failed }) {
  if (welcome) return "a session";
  if (code) return `"${code}"`;
  return status ? `HTTP ${status}` : failed;
}

/** Headers a client can send that something on the way might believe. */
const claim = (address) => ({ "x-forwarded-for": address, "true-client-ip": address });

/** Waits for a sleeping service, so that its start is not taken for an answer. */
async function wake() {
  const until = Date.now() + WAKE;
  for (let last, said = false; ;) {
    last = await health();
    if (last === null) return;
    if (stopping || Date.now() >= until)
      throw new Error(`${server.origin} is not a running Bridge server: /health gave ${last}.`);
    if (!said) console.log(`Waiting for the server to start (${last})`);
    said = true;
    await sleep(PACE);
  }
}

/** Null if the server is up, or what it answered. */
function health() {
  return new Promise((resolve) => {
    const { request } = start("/health", {});
    request.on("response", (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (text) => {
        body += text;
        if (body.length > 1_000) request.destroy();
      });
      response.on("end", () => {
        if (response.statusCode !== 200) return resolve(`HTTP ${response.statusCode}`);
        resolve(/^\s*\{\s*"status"\s*:\s*"ok"\s*\}\s*$/.test(body) ? null : "something else");
      });
      response.on("error", (error) => resolve(reason(error)));
    });
    request.on("error", (error) => resolve(reason(error)));
    request.on("close", () => resolve("something else"));
    request.end();
  });
}

/** What came of a request with a forged CF-Connecting-IP. A 403 only counts next to the same
 *  request without the header reaching Bridge, which is what `control` says. */
function judgeForged(outcome, controlAnswered, control, isBelieved) {
  if (isBelieved(outcome))
    return { otherwise: "The header was believed, so it must not be trusted." };
  if (!controlAnswered)
    return { otherwise: `Cannot tell: the same request without it got ${describe(control)}.` };
  if (outcome.status === 403) return { how: "refused with 403" };
  if (outcome.welcome || outcome.code === FULL) return { how: "ignored" };
  return {
    otherwise: `Cannot tell: it got ${describe(outcome)}, not 403 or an answer from Bridge.`,
  };
}

async function firstNetwork() {
  const held = [];
  let last;
  // One more than allowed, claiming to be somebody new each time.
  for (let i = 1; i <= ALLOWANCE + 1; i++) {
    last = await create(claim(`198.51.100.${i}`));
    if (!last.welcome) break;
    held.push(last);
  }
  const allowed = check(
    held.length === ALLOWANCE && last.code === FULL,
    `one visitor gets ${ALLOWANCE} sessions, whatever it claims`,
    last.welcome
      ? `Got ${held.length}: visitors are not told apart, or the claims were believed.`
      : last.code === FULL
        ? `Got only ${held.length}: an earlier run still counts (wait a few minutes), or other ` +
          "visitors share this allowance."
        : `Cannot tell: after ${held.length} sessions came ${describe(last)}.` +
          (last.status === 403 ? " Is the origin in BRIDGE_ALLOWED_ORIGINS?" : ""),
  );
  if (!allowed) return false;

  const forged = await create({ "cf-connecting-ip": "198.51.100.99" });
  const control = await create();
  const verdict = judgeForged(forged, control.code === FULL, control, ({ welcome }) => welcome);
  if (
    !check(
      !verdict.otherwise,
      `a forged CF-Connecting-IP gets no more${verdict.how ? ` (${verdict.how})` : ""}`,
      verdict.otherwise,
    )
  )
    return false;

  /** Null if the server still counts every session, or what is wrong. */
  async function problem() {
    const gone = () => held.find(({ connection }) => connection.ended !== null)?.connection.ended;
    await sleep(Math.max(0, lastCreate + PACE - Date.now()));
    if (gone()) return `a held session ended: ${gone()}`;
    const again = await create();
    again.connection?.close();
    if (gone()) return `a held session ended: ${gone()}`;
    if (again.code !== FULL) return `asking for one more gave ${describe(again)}, not "${FULL}"`;
    return null;
  }

  const { connection, welcome } = held[0];
  const { code, expiresInSeconds } = welcome.invite ?? {};
  if (typeof code !== "string" || !(expiresInSeconds > 0))
    throw new Error("The server sent no pairing code.");
  const finished = new Promise((resolve) => {
    let other;
    connection.on("message", async (message) => {
      if (message.type === "peer-joined") {
        other = message.peer?.id;
        connection.leaves = true;
      }
      const left =
        (message.type === "peer-left" && message.peerId === other) ||
        (message.type === "peer-updated" && message.peer?.id === other && !message.peer.online);
      if (other && left) resolve({ otherwise: "The second network left before it had finished." });
      if (message.type !== "signal" || message.from !== other) return;
      const { probe, id, passed } = message.data ?? {};
      if (probe === "held?") {
        const data = { probe: "held", id, problem: await problem() };
        connection.send({ type: "signal", to: other, data });
      }
      if (probe === "done")
        resolve({ passed: passed === true, otherwise: "A check failed there. See its output." });
    });
  });
  const lost = Promise.race(held.map((session) => session.connection.lost)).then((why) => ({
    otherwise: `A held session ended first: ${why}. Start again with this command in three minutes.`,
  }));

  console.log(
    `\nHolding the sessions. Within ${Math.floor(expiresInSeconds / 60)} minutes, run on a second network:\n\n` +
      `node scripts/probe-limits.mjs ${server.origin} ${origin} --other ${code} FIRST-ADDRESS\n\n` +
      `FIRST-ADDRESS is this network's public IPv${family} address. Leave this running; it ends by itself.\n`,
  );
  const deadline = new AbortController();
  const result = await Promise.race([
    finished,
    lost,
    sleep(expiresInSeconds * 1000 + TIMEOUT, null, { signal: deadline.signal }).then(
      () => ({ otherwise: "It did not finish in time." }),
      () => ({}),
    ),
  ]);
  deadline.abort();
  return check(result.passed, "the second network finished", result.otherwise);
}

async function secondNetwork(code, firstAddress) {
  const joined = await enter({ type: "join", code, name: "probe" });
  if (!joined.welcome)
    throw new Error(
      joined.code === "not-found"
        ? "The first network's sessions have ended, or the code is mistyped or used. Start again on " +
            "the first network."
        : `Could not reach the first network's session: ${describe(joined)}.`,
    );
  const { connection, welcome } = joined;
  connection.leaves = true;
  const first = welcome.peers[0]?.id;

  /** Null if the first network says its sessions are all still held, or what is wrong. */
  async function problem() {
    const id = randomUUID();
    const { message, failed } = await connection.ask(
      { type: "signal", to: first, data: { probe: "held?", id } },
      ({ type, from, data, peer }) =>
        type === "error" ||
        type === "peer-left" ||
        (type === "peer-updated" && !peer?.online) ||
        (type === "signal" && from === first && data?.id === id),
      // It waits, connects and asks before it answers.
      PACE + 3 * TIMEOUT,
    );
    if (failed) return failed;
    if (message.type !== "signal") return "the first network is gone";
    if (message.data.probe !== "held") return "a malformed message";
    return message.data.problem === null ? null : String(message.data.problem);
  }

  let passed = false;
  try {
    const before = await problem();
    if (before) throw new Error(`The first network's sessions are not all held: ${before}.`);

    const plain = await create();
    const forwarded = plain.welcome && (await create(claim(firstAddress)));
    const cloudflare = plain.welcome && (await create({ "cf-connecting-ip": firstAddress }));
    const control = plain.welcome && (await create());

    // The answers above only mean something if the first had none left all along.
    const after = await problem();
    if (after)
      throw new Error(`Nothing was shown: the first network's sessions did not last: ${after}.`);

    passed = check(
      plain.welcome,
      "another visitor gets a session while the first has none left",
      plain.code === FULL ? "Both count as one visitor." : `Cannot tell: got ${describe(plain)}.`,
    );
    if (passed) {
      passed = check(
        forwarded.welcome,
        "X-Forwarded-For and True-Client-IP cannot pass for the first visitor",
        forwarded.code === FULL
          ? "The claim was believed."
          : `Cannot tell: got ${describe(forwarded)}.`,
      );
      const believed = ({ code }) => code === FULL;
      const verdict = judgeForged(cloudflare, Boolean(control.welcome), control, believed);
      passed =
        check(
          !verdict.otherwise,
          `CF-Connecting-IP cannot pass for the first visitor${verdict.how ? ` (${verdict.how})` : ""}`,
          verdict.otherwise,
        ) && passed;
    }
  } finally {
    connection.send({ type: "signal", to: first, data: { probe: "done", passed } });
  }
  return passed;
}

/** Addresses the internet never sees, such as the one `ipconfig` shows. */
const unroutable = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
])
  unroutable.addSubnet(network, bits);

async function main() {
  const [rawServer, rawOrigin, mode, code, address, ...extra] = process.argv.slice(2);
  const other = mode === "--other" && code && address;
  if (!rawServer || !rawOrigin || (mode && !other) || extra.length) throw new Error(USAGE);
  const web = (text) => /^https?:$/.test(URL.parse(text)?.protocol);
  if (!web(rawServer) || !web(rawOrigin))
    throw new Error(`Both addresses start with https:// or http://.\n${USAGE}`);
  server = new URL(rawServer);
  origin = new URL(rawOrigin).origin;

  // One family for every connection: over IPv4 and IPv6 in turn, one computer is two visitors.
  const host = server.hostname.replace(/^\[|\]$/g, "");
  family = await lookup(host, { family: 4 }).then(
    () => 4,
    () => lookup(host, { family: 6 }).then(() => 6),
  );
  if (other && (isIP(address) !== family || (family === 4 && unroutable.check(address))))
    throw new Error(`${address} is not a public IPv${family} address.`);

  await wake();
  return other ? secondNetwork(code, address) : firstNetwork();
}

/** Closes what is open. The process then ends by itself: process.exit() while a socket is closing
 *  can crash Node on Windows. */
function cleanUp() {
  stopping = true;
  for (const entry of [...open]) entry.close();
}

const interrupted = new Promise((resolve) => {
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => resolve("interrupted"));
});
try {
  const result = await Promise.race([main(), interrupted]);
  if (result === "interrupted") {
    console.log("Stopped before it had finished.");
    process.exitCode = 130;
  } else {
    process.exitCode = result === true ? 0 : 1;
  }
} catch (error) {
  console.error(`FAIL  ${error.message}`);
} finally {
  cleanUp();
}
