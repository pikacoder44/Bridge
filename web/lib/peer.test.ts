import { describe, expect, it, vi } from "vitest";
import { safetyCodeFor } from "./peer";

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
});
