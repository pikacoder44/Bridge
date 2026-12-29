// Checks a deployed signalling server's per-visitor session allowance (docs/PRODUCTION_DEPLOYMENT.md).
//   node scripts/probe-limits.mjs https://name.onrender.com https://app.example [--one]
// Without --one: asks for 21 sessions, claiming a new address each time, and holds them until Ctrl-C.
// With --one: asks for a single session and exits. Run that from a second network meanwhile.
const [server, origin, mode] = process.argv.slice(2);
if (!server || !origin) {
  console.error("usage: node scripts/probe-limits.mjs <server URL> <allowed origin> [--one]");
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

if (mode === "--one") {
  console.log(await create());
  process.exit();
}
const answers = [];
for (let i = 1; i <= 21; i++)
  answers.push(await create({ "x-forwarded-for": `198.51.100.${i}` }));
const welcomed = answers.filter((answer) => answer === "welcome").length;
console.log(`${welcomed} of 21 sessions created; the last answer was "${answers.at(-1)}".`);
console.log(
  welcomed === 20
    ? "An allowance applies and a forged X-Forwarded-For does not get round it."
    : "No allowance of 20: the address is unverified, forgeable, or an earlier run still counts.",
);
console.log(`Forged CF-Connecting-IP: ${await create({ "cf-connecting-ip": "198.51.100.99" })}`);
console.log("Holding the sessions. Run with --one from another network, then press Ctrl-C.");
