import { describe, expect, it, vi } from "vitest";
import { identityOf, Peer, safetyCodeFor } from "./peer";

const sdp = (...prints: string[]) => ({
  sdp: ["v=0", ...prints.map((p) => `a=fingerprint:sha-256 ${p}`), ""].join("\r\n"),
});
const code = (local: string[], remote: string[]) =>
  safetyCodeFor({
    localDescription: sdp(...local),
    remoteDescription: sdp(...remote),
  } as unknown as RTCPeerConnection);

describe("safetyCodeFor", () => {
  it("is the same on both sides, also when a fingerprint is repeated", async () => {
    const shown = await code(["AA"], ["BB"]);
    expect(shown).toMatch(/^([0-9a-f]{4} ){5}[0-9a-f]{4}$/);
    expect(await code(["BB", "BB"], ["AA"])).toBe(shown);
  });

  it("works on plain-HTTP pages, which have no crypto.subtle", async () => {
    const shown = await code(["AA"], ["BB"]);
    vi.stubGlobal("crypto", {});
    expect(await code(["AA"], ["BB"])).toBe(shown);
    vi.unstubAllGlobals();
  });

  it("gives no code when a description names two fingerprints or none", async () => {
    // A decoy put first by a hostile signalling server, before the one WebRTC would use.
    expect(await code(["AA"], ["BB", "EE"])).toBeUndefined();
    expect(await code(["AA", "EE"], ["BB"])).toBeUndefined();
    expect(await code(["AA"], [])).toBeUndefined();
  });

  it("gives no code for a fingerprint line only the browser would read", async () => {
    const hidden = `${sdp("BB").sdp}a= fingerprint:sha-256 EE\r\n`;
    const pc = { localDescription: sdp("AA"), remoteDescription: { sdp: hidden } };
    expect(await safetyCodeFor(pc as unknown as RTCPeerConnection)).toBeUndefined();
  });
});

const print = (byte: string) => Array(32).fill(byte).join(":");
const line = (value: string) => `a=fingerprint:${value}`;
const described = (...lines: string[]) => ["v=0", ...lines, ""].join("\r\n");
const good = described(line(`sha-256 ${print("AA")}`));
const other = described(line(`sha-256 ${print("BB")}`));

describe("identityOf", () => {
  it("is the one SHA-256 fingerprint, also when repeated", () => {
    const repeated = described(...Array(2).fill(line(`SHA-256 ${print("AA")}`)));
    expect(identityOf(good)).toBe(print("aa"));
    expect(identityOf(repeated)).toBe(print("aa"));
  });

  it.each([
    ["none", described()],
    ["two", described(line(`sha-256 ${print("AA")}`), line(`sha-256 ${print("BB")}`))],
    ["a sha-1 decoy", described(line(`sha-1 ${print("BB")}`), line(`sha-256 ${print("AA")}`))],
    ["sha-1 alone", described(line(`sha-1 ${print("AA")}`))],
    ["an odd spelling", described(line(`sha-256 ${print("AA")}`), `a=FingerPrint:x y`)],
    ["a short one", described(line("sha-256 AA:BB"))],
    ["trailing junk", described(line(`sha-256 ${print("AA")} x`))],
    // Firefox connects to the certificate on these lines, decoy or not.
    ...["a= fingerprint:", "a=\tfingerprint:", "a =fingerprint:", " a=fingerprint:"].map(
      (start) => [
        `a decoy before ${JSON.stringify(start)}`,
        described(line(`sha-256 ${print("AA")}`), `${start}sha-256 ${print("BB")}`),
      ],
    ),
  ])("is unknown with %s", (_, sdp) => {
    expect(identityOf(sdp)).toBeUndefined();
  });
});

describe("Peer identity", () => {
  const channel = { onopen: null as (() => void) | null, readyState: "open", binaryType: "" };
  class PC {
    static configured: RTCConfiguration[] = [];
    signalingState = "stable";
    connectionState = "connected";
    localDescription = null;
    constructor(configuration: RTCConfiguration) {
      PC.configured.push(configuration);
    }
    createDataChannel = () => channel;
    async setRemoteDescription() {}
    async setLocalDescription() {}
  }
  const events = { signal() {}, open() {}, message() {}, lost() {}, change() {} };

  async function peer(...sdps: string[]) {
    vi.stubGlobal("RTCPeerConnection", PC);
    const made = new Peer("1", [], events);
    for (const sdp of sdps) await made.describe({ type: "offer", sdp });
    vi.unstubAllGlobals();
    return made;
  }
  const open = async (...sdps: string[]) => {
    const made = await peer(...sdps);
    channel.onopen!();
    return made.identity;
  };

  it("is known only once the channel is open", async () => {
    expect((await peer(good)).identity).toBeUndefined();
    expect(await open(good)).toBe(print("aa"));
    expect(await open(good, good)).toBe(print("aa"));
  });

  it.each([
    ["changes", [good, other]],
    ["goes missing", [good, described()]],
    ["gains a second", [good, described(...good.split("\r\n"), ...other.split("\r\n"))]],
    ["changes back", [good, other, good]],
    ["is missing at first", [described(), good]],
  ])("is void when the fingerprint %s", async (_, sdps) => {
    expect(await open(...sdps)).toBeUndefined();
  });

  it("is void when a later answer that is not applied differs", async () => {
    const made = await peer(good);
    channel.onopen!();
    await made.describe({ type: "answer", sdp: other });
    expect(made.identity).toBeUndefined();
  });

  it("names its certificate when the connection is made", () => {
    vi.stubGlobal("RTCPeerConnection", PC);
    PC.configured = [];
    const certificate = {} as RTCCertificate;
    new Peer("1", [], events, certificate);
    expect(PC.configured.map((c) => c.certificates)).toEqual([[certificate]]);
    vi.unstubAllGlobals();
  });
});
