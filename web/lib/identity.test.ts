import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const DAY = 24 * 60 * 60 * 1000;
let made: number;
let lifetime: number;

/** A page of this browser: its own module state, the same database. */
async function tab() {
  vi.resetModules();
  return await import("./identity");
}
const load = async (page: Awaited<ReturnType<typeof tab>>) => {
  await page.prepareCertificate();
  return page.currentCertificate() as unknown as { n: number } | undefined;
};

beforeEach(() => {
  made = 0;
  lifetime = 365 * DAY;
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("RTCPeerConnection", {
    generateCertificate: async () => ({ n: ++made, expires: Date.now() + lifetime }),
  });
});
afterEach(() => vi.unstubAllGlobals());

test("is kept, and two tabs that start together agree", async () => {
  const [a, b] = [await tab(), await tab()];
  const [first, second] = await Promise.all([load(a), load(b)]);
  expect(first).toEqual(second);
  expect(await load(await tab())).toEqual(first);
});

test("is replaced when it expires or is forgotten", async () => {
  lifetime = 0;
  await load(await tab());
  lifetime = 365 * DAY;
  const page = await tab();
  expect((await load(page))?.n).toBe(2);
  await page.forgetIdentity();
  expect((await load(page))?.n).toBe(3);
});

test("works without storage, and is left out without support", async () => {
  vi.stubGlobal("indexedDB", undefined);
  const page = await tab();
  expect((await load(page))?.n).toBe(1);
  await page.forgetIdentity();
  vi.stubGlobal("RTCPeerConnection", class {});
  const bare = await tab();
  expect(bare.prepareCertificate()).toBeUndefined();
  expect(bare.currentCertificate()).toBeUndefined();
});
