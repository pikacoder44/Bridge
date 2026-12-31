// Runs probe-limits.mjs against a stand-in for Bridge behind a host's edge, one that can be told to
// misbehave. The real server's limits are tested in server/tests.
//   node --test scripts/probe-limits.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { describe, test } from "node:test";

const SCRIPT = path.join(import.meta.dirname, "probe-limits.mjs");
const ORIGIN = "https://probe.invalid";
const FIRST = "203.0.113.1";

const frame = (text, opcode = 1) => {
  const body = Buffer.from(text);
  const head = body.length > 125 ? [0x80 | opcode, 126, body.length >> 8, body.length & 255] : null;
  return Buffer.concat([Buffer.from(head ?? [0x80 | opcode, body.length]), body]);
};

/** Reads the short, masked frames the probe sends. */
function* frames(state, data) {
  state.buffer = Buffer.concat([state.buffer, data]);
  while (state.buffer.length >= 6) {
    const long = (state.buffer[1] & 127) === 126;
    const length = long ? state.buffer.readUInt16BE(2) : state.buffer[1] & 127;
    const start = long ? 8 : 6;
    if (state.buffer.length < start + length) return;
    const mask = state.buffer.subarray(start - 4, start);
    const body = state.buffer.subarray(start, start + length).map((b, i) => b ^ mask[i % 4]);
    const opcode = state.buffer[0] & 15;
    state.buffer = state.buffer.subarray(start + length);
    yield { opcode, text: Buffer.from(body).toString() };
  }
}

/**
 * Two ports, each one network. Options, all functions of the request where they are functions:
 *   visitor(headers, address)  who the server takes it for; by default the network's own address
 *   edge(headers, count)       "hang", "drop" or a status instead of an answer; 403 for a forged
 *                              CF-Connecting-IP by default, as Render documents
 *   answer(count, server)      text to send instead of the answer to `create`, or "hang" or "drop"
 *   health                     status of /health
 *   ttl                        seconds a code says it lasts
 *   onJoin(server)             runs when the second network has joined
 */
async function bridge(t, options = {}) {
  const sessions = new Map();
  const sockets = new Set();
  let ids = 0;
  let requests = 0;
  let creates = 0;
  const server = {
    /** What the real one does to sessions whose code runs out. */
    expire() {
      for (const session of sessions.values())
        for (const member of session.members)
          member.socket.end(frame(JSON.stringify({ type: "error", code: "expired" })));
      sessions.clear();
    },
    /** The sessions are gone, but nobody tells the sockets. */
    forget(keep = () => false) {
      for (const [id, session] of sessions) if (!keep(session)) sessions.delete(id);
    },
    open: () => sockets.size,
  };
  const edge =
    options.edge ?? ((headers) => (headers["cf-connecting-ip"] ? "403 Forbidden" : undefined));

  function serve(address) {
    const listener = http.createServer((_, response) => {
      response.writeHead(options.health ?? 200).end('{"status":"ok"}');
    });
    listener.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket)).on("error", () => {});
    });
    listener.on("upgrade", (request, socket) => {
      const { headers } = request;
      const instead = edge(headers, ++requests);
      if (instead === "hang") return;
      if (instead === "drop") return socket.destroy();
      if (instead) return socket.end(`HTTP/1.1 ${instead}\r\nContent-Length: 0\r\n\r\n`);
      if (headers.origin !== ORIGIN) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      const accept = createHash("sha1")
        .update(`${headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const owner = options.visitor?.(headers, address) ?? address;
      const send = (to, message) => to.writable && to.write(frame(JSON.stringify(message)));
      const me = { id: `peer-${++ids}`, socket };
      let mine;
      const enter = (session) => {
        mine = session;
        const peers = session.members.map(({ id }) => ({ id, name: "probe", online: true }));
        for (const member of session.members)
          send(member.socket, { type: "peer-joined", peer: { id: me.id, online: true } });
        session.members.push(me);
        const invite = peers.length
          ? null
          : { code: session.code, expiresInSeconds: options.ttl ?? 600 };
        send(socket, { type: "welcome", peerId: me.id, peers, invite });
      };
      socket.on("close", () => {
        for (const member of mine?.members ?? [])
          send(member.socket, { type: "peer-updated", peer: { id: me.id, online: false } });
      });
      // Like the real one, which then loses its error if the pong comes while it closes.
      socket.write(frame("", 9));
      let answered = false;
      const state = { buffer: Buffer.alloc(0) };
      socket.on("data", (data) => {
        for (const { opcode, text } of frames(state, data)) {
          if (opcode === 8) return socket.end(frame("", 8));
          if (opcode === 10 && !answered) return socket.destroy();
          if (opcode !== 1) continue;
          const message = JSON.parse(text);
          answered = true;
          if (message.type === "create") {
            const answer = options.answer?.(++creates, server);
            if (answer === "hang") continue;
            if (answer === "drop") return socket.destroy();
            if (answer) return socket.write(frame(answer));
            const count = [...sessions.values()].filter((s) => s.owner === owner).length;
            if (count >= 20) {
              send(socket, { type: "error", code: "too-many-attempts" });
              return socket.end(frame("", 8));
            }
            const session = { owner, code: `CODE${ids}`, members: [] };
            sessions.set(session.code, session);
            enter(session);
          } else if (message.type === "join") {
            const session = sessions.get(message.code);
            if (!session) send(socket, { type: "error", code: "not-found" });
            else {
              enter(session);
              options.onJoin?.(server);
            }
          } else if (message.type === "signal") {
            const to = mine?.members.find(({ id }) => id === message.to);
            if (to) send(to.socket, { type: "signal", from: me.id, data: message.data });
            else send(socket, { type: "error", code: "peer-unavailable" });
          } else if (message.type === "leave") {
            mine.members = mine.members.filter((member) => member !== me);
            for (const member of mine.members)
              send(member.socket, { type: "peer-left", peerId: me.id });
            return socket.end(frame("", 8));
          }
        }
      });
    });
    t.after(() => {
      listener.close();
      for (const socket of sockets) socket.destroy();
    });
    return new Promise((resolve) => {
      listener.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${listener.address().port}`));
    });
  }
  server.home = await serve(FIRST);
  server.phone = await serve("203.0.113.2");
  return server;
}

/** Starts the probe. `ended` gives its exit code and all it printed. */
function probe(t, ...args) {
  const child = spawn(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, PROBE_TIMEOUT_MS: "1000", PROBE_WAKE_MS: "1200" },
  });
  t.after(() => child.kill());
  let output = "";
  const seen = new Set();
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (text) => {
      output += text;
      for (const look of seen) look();
    });
  const ended = new Promise((resolve) =>
    child.on("close", (code) => {
      for (const look of seen) look();
      // Nothing may end in a crash: no stack trace, no assertion in Node itself.
      assert.doesNotMatch(output, /Assertion|node:internal|^\s+at /m);
      resolve({ code, output });
    }),
  );
  /** The code in the command it prints for the second network. */
  const code = async () => {
    const found = () => /--other (\S+) FIRST-ADDRESS/.exec(output)?.[1];
    await Promise.race([ended, new Promise((resolve) => seen.add(() => found() && resolve()))]);
    assert.ok(found(), output);
    return found();
  };
  return { child, ended, code };
}

/** Both networks, one after the other as in the instructions. */
async function both(t, server, address = FIRST) {
  const first = probe(t, server.home, ORIGIN);
  const code = await first.code();
  const second = probe(t, server.phone, ORIGIN, "--other", code, address);
  return { second: await second.ended, first: await first.ended };
}

async function firstOnly(t, options, expected) {
  const server = await bridge(t, options);
  const { code, output } = await probe(t, server.home, ORIGIN).ended;
  assert.equal(code, 1, output);
  assert.match(output, expected);
  return output;
}

describe("probe-limits", { concurrency: 4 }, () => {
  test("a server that tells visitors apart passes, and nothing stays open", async (t) => {
    const server = await bridge(t);
    const { first, second } = await both(t, server);
    assert.equal(second.code, 0, second.output);
    assert.equal(first.code, 0, first.output);
    assert.equal(second.output.match(/^PASS/gm).length, 3);
    assert.equal(first.output.match(/^PASS/gm).length, 3);
    assert.match(first.output, /forged CF-Connecting-IP gets no more \(refused with 403\)/);
    assert.equal(server.open(), 0);
  });

  test("a proxy that replaces a forged CF-Connecting-IP passes too", async (t) => {
    const { first, second } = await both(t, await bridge(t, { edge: () => undefined }));
    assert.deepEqual([first.code, second.code], [0, 0], first.output + second.output);
    assert.match(first.output, /gets no more \(ignored\)/);
    assert.match(second.output, /first visitor \(ignored\)/);
  });

  test("visitors who all count as one fail", async (t) => {
    const { first, second } = await both(t, await bridge(t, { visitor: () => "everybody" }));
    assert.deepEqual([first.code, second.code], [1, 1]);
    assert.match(
      second.output,
      /FAIL {2}another visitor gets a session[^]*Both count as one visitor/,
    );
    assert.match(first.output, /FAIL {2}the second network finished/);
  });

  // In each of these all visitors count as one, and would pass for two if nobody looked whether the
  // first still holds its sessions.
  const everybody = () => "everybody";

  test("sessions that expired before the second network started prove nothing", async (t) => {
    const server = await bridge(t, { visitor: everybody });
    const first = probe(t, server.home, ORIGIN);
    const code = await first.code();
    server.expire();
    const ended = await first.ended;
    assert.equal(ended.code, 1);
    assert.match(ended.output, /FAIL {2}the second network finished\n.*expired/);
    const second = await probe(t, server.phone, ORIGIN, "--other", code, FIRST).ended;
    assert.equal(second.code, 1);
    assert.match(second.output, /FAIL {2}The first network's sessions have ended/);
    assert.doesNotMatch(second.output, /PASS/);
  });

  test("sessions that expire while the second network asks prove nothing", async (t) => {
    let sinceJoin;
    const options = {
      visitor: everybody,
      onJoin: () => (sinceJoin = 0),
      // The first create after the join is the first network's own check. Then they expire.
      answer: (_, server) => void (++sinceJoin === 2 && server.expire()),
    };
    const { first, second } = await both(t, await bridge(t, options));
    assert.deepEqual([first.code, second.code], [1, 1]);
    assert.match(first.output, /A held session ended first/);
    assert.match(second.output, /FAIL {2}Nothing was shown: .* did not last/);
    assert.doesNotMatch(second.output, /PASS/);
  });

  test("sessions the server forgot, with their sockets still open, prove nothing", async (t) => {
    const { first, second } = await both(
      t,
      await bridge(t, {
        visitor: everybody,
        onJoin: (made) => made.forget((session) => session.members.length > 1),
      }),
    );
    assert.deepEqual([first.code, second.code], [1, 1]);
    assert.match(second.output, /not all held: asking for one more gave a session/);
    assert.doesNotMatch(second.output, /PASS/);
  });

  test("the first network gives up when nobody comes", async (t) => {
    const output = await firstOnly(t, { ttl: 1 }, /FAIL {2}the second network finished/);
    assert.match(output, /did not finish in time/);
  });

  test("the second network disappearing half-way fails the first", async (t) => {
    let second;
    const server = await bridge(t, { onJoin: () => second.child.kill("SIGKILL") });
    const first = probe(t, server.home, ORIGIN);
    const code = await first.code();
    second = probe(t, server.phone, ORIGIN, "--other", code, FIRST);
    const { code: exit, output } = await first.ended;
    assert.equal(exit, 1);
    assert.match(output, /The second network left before it had finished/);
  });

  test("the first network disappearing half-way fails the second at once", async (t) => {
    let first;
    const server = await bridge(t, { onJoin: () => first.child.kill("SIGKILL") });
    first = probe(t, server.home, ORIGIN);
    const second = probe(t, server.phone, ORIGIN, "--other", await first.code(), FIRST);
    const { code, output } = await second.ended;
    assert.equal(code, 1);
    assert.match(output, /FAIL {2}.*not all held: the first network is gone/);
  });

  const forged = (headers) => headers["cf-connecting-ip"];

  for (const [what, instead, shown] of [
    ["a 502", "502 Bad Gateway", "HTTP 502"],
    ["a 429", "429 Too Many Requests", "HTTP 429"],
    ["a dropped connection", "drop", "ECONNRESET"],
    ["silence", "hang", "no answer within 1 s"],
  ])
    test(`${what} is no refusal of a forged header`, async (t) => {
      const edge = (headers) => (forged(headers) ? instead : undefined);
      await firstOnly(
        t,
        { edge },
        new RegExp(`FAIL {2}a forged CF.*\\n.*Cannot tell: it got ${shown}`),
      );

      // The same on the second network only.
      const other = (headers) =>
        forged(headers) && (forged(headers) === FIRST ? instead : "403 Forbidden");
      const { first, second } = await both(t, await bridge(t, { edge: other }));
      assert.deepEqual([first.code, second.code], [1, 1]);
      assert.match(second.output, new RegExp(`FAIL {2}CF-Conn.*\\n.*Cannot tell: it got ${shown}`));
    });

  test("a 403 proves nothing if the request without the header fails as well", async (t) => {
    const edge = (headers, count) =>
      forged(headers) ? "403 Forbidden" : count > 22 ? "502 Bad Gateway" : undefined;
    await firstOnly(t, { edge }, /FAIL {2}a forged CF.*\n.*without it got HTTP 502/);
  });

  test("a 502 is neither a session nor a full allowance", async (t) => {
    await firstOnly(
      t,
      { edge: (_, count) => (count === 21 ? "502 Bad Gateway" : undefined) },
      /FAIL {2}one visitor gets 20 sessions.*\n.*after 20 sessions came HTTP 502/,
    );
    const server = await bridge(t, {
      edge: (headers) =>
        forged(headers)
          ? "403 Forbidden"
          : headers["x-forwarded-for"] === FIRST
            ? "502 Bad Gateway"
            : undefined,
    });
    const { second } = await both(t, server);
    assert.equal(second.code, 1);
    assert.match(second.output, /FAIL {2}X-Forwarded-For.*\n.*Cannot tell: got HTTP 502/);
  });

  test("headers that are believed fail", async (t) => {
    await firstOnly(
      t,
      { visitor: (headers) => headers["x-forwarded-for"] },
      /FAIL {2}one visitor gets 20 sessions.*\n.*Got 21/,
    );
    const believing = { edge: () => undefined, visitor: forged };
    await firstOnly(t, believing, /FAIL {2}a forged CF.*\n.*was believed/);

    // Only the second network's edge believes them.
    const visitor = (headers, address) =>
      address === FIRST ? address : (forged(headers) ?? headers["x-forwarded-for"]);
    const { second } = await both(t, await bridge(t, { edge: () => undefined, visitor }));
    assert.equal(second.code, 1);
    assert.match(second.output, /FAIL {2}X-Forwarded-For.*\n.*was believed/);
    assert.match(second.output, /FAIL {2}CF-Connecting-IP.*\n.*was believed/);
  });

  test("answers that make no sense fail", async (t) => {
    for (const [answer, shown] of [
      ["not json", "a malformed message"],
      ["null", "a malformed message"],
      ['{"type":"welcome"}', "a malformed message"],
      ["drop", "the connection was dropped"],
      ["hang", "no answer within 1 s"],
    ])
      await firstOnly(t, { answer: () => answer }, new RegExp(`after 0 sessions came ${shown}`));
  });

  test("a server that is down, starting or not Bridge fails", async (t) => {
    await firstOnly(t, { health: 502 }, /FAIL {2}.*not a running Bridge server.*HTTP 502/);
    // Nothing listens on port 1.
    const { code, output } = await probe(t, "http://127.0.0.1:1", ORIGIN).ended;
    assert.equal(code, 1);
    assert.match(output, /FAIL {2}.*ECONNREFUSED/);
  });

  test("an origin the server does not allow is named as the likely cause", async (t) => {
    const { home } = await bridge(t);
    const { code, output } = await probe(t, home, "https://other.invalid").ended;
    assert.equal(code, 1);
    assert.match(output, /came HTTP 403. Is the origin in BRIDGE_ALLOWED_ORIGINS/);
  });

  test("wrong arguments fail with a message", async (t) => {
    const { home } = await bridge(t);
    for (const [args, shown] of [
      [[], /usage/],
      [[home], /usage/],
      [["bridge.example", ORIGIN], /start with https/],
      [[home, ORIGIN, "--other"], /usage/],
      [[home, ORIGIN, "--other", "CODE"], /usage/],
      [[home, ORIGIN, "--other", "CODE", "192.168.1.5"], /not a public IPv4 address/],
      [[home, ORIGIN, "--other", "CODE", "2001:db8::1"], /not a public IPv4 address/],
    ]) {
      const { code, output } = await probe(t, ...args).ended;
      assert.equal(code, 1);
      assert.match(output, shown);
    }
  });

  // Windows has no such signal to send: there kill() just ends the process.
  test("Ctrl-C closes everything", { skip: process.platform === "win32" }, async (t) => {
    const server = await bridge(t);
    const first = probe(t, server.home, ORIGIN);
    await first.code();
    first.child.kill("SIGINT");
    assert.equal((await first.ended).code, 130);
    assert.equal(server.open(), 0);
  });
});
