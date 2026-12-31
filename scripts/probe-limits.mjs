// Checks that a deployed signalling server tells visitors apart and cannot be lied to about it.
// What to run where: docs/PRODUCTION_DEPLOYMENT.md, "Turning on per-visitor limits".
//   node scripts/probe-limits.mjs <server URL> <allowed origin>
//     First network. Uses up this visitor's sessions, tries to get more with forged headers, and
//     holds them until Ctrl-C.
//   node scripts/probe-limits.mjs <server URL> <allowed origin> --other <first network's address>
//     Second network, meanwhile. Asks for a session, then again while claiming to be the first.
// Exits with 1 if a check fails. It opens about 25 sockets, far from any limit all visitors share.
const ALLOWANCE = 20;
const [server, origin, mode, first] = process.argv.slice(2);
if (!server || !origin || (mode && !(mode === "--other" && first))) {
  console.error(
    "usage: node scripts/probe-limits.mjs <server URL> <allowed origin> [--other <address>]",
  );
  process.exit(1);
}
const url = new URL("/ws", server.replace(/^http/, "ws"));

/** "welcome", the server's error code, or "refused" if the socket never opened. */
function create(headers = {}) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers: { origin, ...headers } });
    socket.onopen = () => socket.send(JSON.stringify({ type: "create", name: "probe" }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      resolve(message.type === "error" ? message.code : message.type);
    };
    socket.onclose = () => resolve("refused");
  });
}

function check(passed, what, otherwise) {
  console.log(passed ? `PASS  ${what}` : `FAIL  ${what}\n      ${otherwise}`);
  if (!passed) process.exitCode = 1;
}

/** Headers a client can send that something on the way might believe. */
const claim = (address) => ({ "x-forwarded-for": address, "true-client-ip": address });

if (mode === "--other") {
  const plain = await create();
  check(
    plain === "welcome",
    "another visitor gets a session while the first has none left",
    `Got "${plain}". Both count as one visitor, or the first is not holding its sessions.`,
  );
  if (plain === "welcome") {
    const forwarded = await create(claim(first));
    check(
      forwarded === "welcome",
      "X-Forwarded-For and True-Client-IP cannot pass for the first visitor",
      `Got "${forwarded}": the claim was believed.`,
    );
    const cloudflare = await create({ "cf-connecting-ip": first });
    check(
      cloudflare !== "too-many-attempts",
      `CF-Connecting-IP cannot pass for the first visitor (${cloudflare})`,
      "The claim was believed.",
    );
  }
  // Lets the sockets settle: Node on Windows can crash when it exits while one is closing.
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.exit();
}

const answers = [];
// One more than allowed, claiming to be somebody new each time.
for (let i = 1; i <= ALLOWANCE + 1; i++) answers.push(await create(claim(`198.51.100.${i}`)));
const welcomed = answers.filter((answer) => answer === "welcome").length;
check(
  welcomed === ALLOWANCE && answers.at(-1) === "too-many-attempts",
  `one visitor gets ${ALLOWANCE} sessions, whatever it claims`,
  `Got ${welcomed}, and "${answers.at(-1)}" at the end. More: visitors are not told apart, or the ` +
    "claims were believed. Fewer: an earlier run still counts (wait two minutes), or other " +
    "visitors share this allowance.",
);
const forged = await create({ "cf-connecting-ip": "198.51.100.99" });
check(
  forged !== "welcome",
  `a forged CF-Connecting-IP gets no more (${forged})`,
  "Got a session: the header can be forged, so it must not be trusted.",
);
if (process.exitCode) process.exit();
console.log("Holding the sessions. Run with --other from another network, then press Ctrl-C.");
