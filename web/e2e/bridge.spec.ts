import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import * as playwright from "@playwright/test";
import { expect, test as base, type Page } from "@playwright/test";

const peerBrowser = (process.env.BRIDGE_E2E_PEER ?? "chromium") as "chromium" | "firefox";
const MiB = 1024 * 1024;
// "Directly" is claimed only when both addresses are of a known kind. Chromium learns a Firefox
// peer's address from the connection itself (its .local name does not resolve), so the page says
// only "Connected" there. Neither may claim a relay.
const DIRECT = peerBrowser === "chromium" ? "Connected directly" : /Connected(?! through)/;

/**
 * Runs in every page before the app. It can hold back file frames from a given offset on, which
 * stops a transfer at an exact byte instead of hoping to catch it midway, damage one frame, and
 * close the peer connections. It counts what really left this device.
 */
function instrument() {
  const net = {
    holdFrom: Infinity,
    corrupt: false,
    /** Lowest offset and payload bytes of the frames sent since the last `reset`. */
    first: undefined as number | undefined,
    sent: 0,
    held: [] as (() => void)[],
    connections: [] as RTCPeerConnection[],
    sockets: [] as WebSocket[],
    /** File blocks written to IndexedDB by this page. */
    blocks: 0,
    reset() {
      net.first = undefined;
      net.sent = 0;
    },
    release() {
      net.holdFrom = Infinity;
      for (const send of net.held.splice(0)) send();
    },
  };
  Object.assign(window, { net });
  const Native = RTCPeerConnection;
  window.RTCPeerConnection = class extends Native {
    constructor(config?: RTCConfiguration) {
      super(config);
      net.connections.push(this);
    }
  } as typeof Native;
  window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      net.sockets.push(this);
    }
  };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args) {
    if (this.name === "blocks") net.blocks++;
    return put.apply(this, args);
  };
  const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void;
  RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
    const go = () => {
      if (this.readyState === "open") send.call(this, data);
    };
    if (typeof data === "string") {
      // "end" must not overtake the frames held back before it.
      if (net.held.length && data.includes('"type":"end"')) return void net.held.push(go);
      return go();
    }
    const frame = data as ArrayBuffer;
    const view = new DataView(frame);
    const offset = view.getUint32(16) * 2 ** 32 + view.getUint32(20);
    if (offset >= net.holdFrom) return void net.held.push(go);
    net.first = Math.min(net.first ?? offset, offset);
    net.sent += frame.byteLength - 24;
    if (net.corrupt) {
      net.corrupt = false;
      new Uint8Array(frame)[24] ^= 1;
    }
    go();
  } as RTCDataChannel["send"];
}

type Net = {
  holdFrom: number;
  corrupt: boolean;
  first?: number;
  sent: number;
  held: unknown[];
  connections: RTCPeerConnection[];
  sockets: WebSocket[];
  blocks: number;
  reset(): void;
  release(): void;
};
declare const net: Net;

type NewDevice = (name?: string, browser?: "chromium" | "firefox") => Promise<Page>;

/** Every device is its own browser process, so nothing but the network connects them. */
const test = base.extend<{ device: NewDevice; host: Page; guest: Page }>({
  device: async ({ baseURL }, provide) => {
    const browsers: playwright.Browser[] = [];
    await provide(async (name, type = peerBrowser) => {
      const channel = type === "chromium" ? process.env.BRIDGE_E2E_CHANNEL : undefined;
      const browser = await playwright[type].launch({ channel });
      browsers.push(browser);
      // The local HTTPS front signs its own certificate.
      const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
      await context.addInitScript(instrument);
      const page = await context.newPage();
      // Leaving a busy page asks first; the tests that reload mean it.
      page.on("dialog", (dialog) => dialog.accept());
      await page.goto("/");
      if (name) await rename(page, name);
      return page;
    });
    for (const browser of browsers) await browser.close();
  },
  host: async ({ device }, provide) => provide(await device("Ada", "chromium")),
  guest: async ({ device }, provide) => provide(await device("Bea")),
});

// Hundreds of megabytes each, and /tmp is often held in memory: gone even when a test fails.
test.afterEach(async ({}, info) => {
  for (const name of ["large.bin", "big.bin"]) await rm(info.outputPath(name), { force: true });
});

const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
const row = (page: Page, name: string) => page.getByTestId("transfer").filter({ hasText: name });
// By the name itself: a safety code is hex, and can contain a name such as "bea".
const member = (page: Page, name: string) =>
  page.getByTestId("device").filter({ has: page.getByText(name, { exact: true }) });
const alert = (page: Page) => page.getByRole("main").getByRole("alert");
const connected = (page: Page) =>
  expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Connected to /);
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const traffic = (page: Page) => page.evaluate(() => ({ first: net.first, sent: net.sent }));

async function rename(page: Page, name: string) {
  const field = page.getByLabel("Device name");
  // Filled once the app has hydrated; typing earlier is overwritten.
  await expect(field).not.toHaveValue("");
  await field.fill(name);
  await field.press("Enter");
}

async function createCode(host: Page) {
  await button(host, "Create a code").click();
  return (await host.getByTestId("code").textContent())!;
}

async function join(guest: Page, code: string) {
  await guest.getByLabel("Enter the code").fill(code);
  await button(guest, "Connect").click();
}

async function pair(host: Page, guest: Page) {
  await join(guest, await createCode(host));
  await connected(host);
  await connected(guest);
}

const choose = (page: Page, ...files: { name: string; buffer: Buffer }[]) =>
  page
    .getByLabel("Files to send")
    .setInputFiles(files.map((file) => ({ mimeType: "text/html", ...file })));

/** Presses `accept` and returns what the receiver's browser then downloads. */
async function receive(page: Page, accept: () => Promise<unknown>) {
  const downloading = page.waitForEvent("download");
  await accept();
  const download = await downloading;
  return { name: download.suggestedFilename(), data: await readFile(await download.path()) };
}

async function expectFile(
  page: Page,
  file: { name: string; buffer: Buffer },
  accept: () => Promise<unknown>,
) {
  const got = await receive(page, accept);
  expect(got.name).toBe(file.name);
  expect(got.data.length).toBe(file.buffer.length);
  expect(sha(got.data)).toBe(sha(file.buffer));
}

test("pairs by code; files, text, links and history arrive intact", async ({ host, guest }) => {
  const code = await createCode(host);
  expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  // Typed in lower case, with the letters people confuse with digits (P2).
  await join(guest, code.toLowerCase().replaceAll("0", "o").replaceAll("1", "l"));
  await connected(host);
  await connected(guest);
  await expect(member(host, "Bea")).toContainText(DIRECT);

  const safety = [];
  for (const page of [host, guest]) {
    await page.getByText("Check that nobody is in between").click();
    // On plain HTTP the page itself could have been altered, and the interface says so.
    const secure = await page.evaluate(() => isSecureContext);
    await expect(page.getByText("This page is not on HTTPS")).toHaveCount(secure ? 0 : 1);
    safety.push(await page.getByTestId("safety-code").textContent());
  }
  expect(safety[0]).toMatch(/^([0-9a-f]{4} ){5}[0-9a-f]{4}$/);
  expect(safety[1]).toBe(safety[0]);

  for (const [from, to, file] of [
    [host, guest, { name: "page.html", buffer: randomBytes(3 * MiB + 17) }],
    [guest, host, { name: "back.bin", buffer: randomBytes(12_345) }],
    [host, guest, { name: "empty.txt", buffer: Buffer.alloc(0) }],
  ] as const) {
    await choose(from, file);
    await expectFile(to, file, () => button(to, `Accept ${file.name}`).click());
    await expect(row(from, file.name)).toContainText("delivered");
  }
  await expect(button(host, "Save back.bin again")).toHaveCount(0);
  await expect(host.getByRole("link", { name: "Save back.bin again" })).toBeVisible();

  const note = "line one\n<img src=x onerror=alert(1)> ünï 漢字";
  const link = "https://example.com/a?b=1#c";
  for (const body of [note, link, "javascript:alert(1)"]) {
    await host.getByLabel("Text or link").fill(body);
    await button(host, "Send text").click();
    const item = guest.getByTestId("text").filter({ hasText: body.split("\n")[0] });
    expect(await item.locator("p").first().textContent()).toBe(body);
    await expect(item.getByRole("link")).toHaveCount(body === link ? 1 : 0);
    await expect(host.getByTestId("text").filter({ hasText: body.split("\n")[0] })).toContainText(
      "Delivered",
    );
  }
  // Over the limit cannot be typed in (T1).
  await host.getByLabel("Text or link").fill("x".repeat(16_001));
  expect((await host.getByLabel("Text or link").inputValue()).length).toBe(16_000);

  await host.reload();
  await connected(host);
  await button(host, "History").click();
  const history = host.getByRole("dialog");
  for (const entry of ["page.html", "back.bin", "empty.txt"])
    await expect(history.getByRole("listitem").filter({ hasText: entry })).toContainText(
      "Completed",
    );
  await button(host, "Clear history").click();
  await expect(history).toContainText("Nothing sent or received yet.");
});

test("a pairing link works once; bad input is explained", async ({ host, guest, device }) => {
  await join(guest, "nope");
  await expect(alert(guest)).toContainText("eight letters and numbers");
  await join(guest, "0000-0000");
  await expect(alert(guest)).toContainText("does not match");
  await rename(guest, "   ");
  await expect(guest.getByLabel("Device name")).toHaveValue("Bea");

  const code = (await createCode(host)).replace("-", "");
  await guest.goto(`/#${code}`);
  await connected(guest);
  expect(new URL(guest.url()).hash).toBe("");

  const late = await device("Cy");
  await late.goto(`/#${code}`);
  await expect(alert(late)).toContainText("does not match");
  await expect(button(late, "Create a code")).toBeEnabled();
  await expect(host.getByTestId("device")).toHaveCount(1);

  // A link opened inside a session does not disturb it.
  await guest.goto("/#ABCDEFGH");
  await expect(alert(guest)).toContainText("Leave the session first");
  await connected(guest);
});

test("three devices: choose the receiver, send concurrently, rename, leave", async ({
  host,
  guest,
  device,
}) => {
  const third = await device("Cy");
  await pair(host, guest);
  await button(host, "Add device").click();
  await join(third, (await host.getByTestId("code").textContent())!);
  for (const page of [host, guest, third]) {
    await expect(page.getByTestId("device")).toHaveCount(2);
    await expect(page.getByTestId("device").filter({ hasText: DIRECT })).toHaveCount(2);
  }

  await rename(third, "Cyrus");
  for (const page of [host, guest]) await expect(member(page, "Cyrus")).toBeVisible();

  // Both transfers are stopped halfway, so they are provably in flight at the same moment.
  await host.evaluate((at) => (net.holdFrom = at), 2 * MiB);
  const files = [
    { name: "for-bea.bin", buffer: randomBytes(5 * MiB), to: guest, peer: "Bea" },
    { name: "for-cy.bin", buffer: randomBytes(4 * MiB), to: third, peer: "Cyrus" },
  ];
  const downloads = [];
  for (const file of files) {
    await member(host, file.peer).getByRole("radio").check();
    await choose(host, file);
    downloads.push(file.to.waitForEvent("download"));
    await button(file.to, `Accept ${file.name}`).click();
  }
  for (const file of files) {
    await expect(row(file.to, file.name)).toContainText("Receiving 2.1 MB");
    await expect(row(host, file.name)).toContainText(`To ${file.peer}`);
  }
  await expect(row(guest, "for-cy.bin")).toHaveCount(0);
  await expect(row(third, "for-bea.bin")).toHaveCount(0);
  await host.evaluate(() => net.release());
  for (const [i, file] of files.entries()) {
    const path = await (await downloads[i]).path();
    expect(sha(await readFile(path))).toBe(sha(file.buffer));
  }

  await host.getByLabel("Text or link").fill("only for cyrus");
  await button(host, "Send text").click();
  await expect(third.getByTestId("text")).toContainText("only for cyrus");
  await expect(guest.getByTestId("text")).toHaveCount(0);

  await button(third, "Leave session").click();
  await expect(button(third, "Create a code")).toBeEnabled();
  for (const page of [host, guest]) await expect(page.getByTestId("device")).toHaveCount(1);

  // A page that vanishes without unloading sends no goodbye. Chromium notices only when its ICE
  // consent checks go unanswered, about 5 seconds later.
  await guest.close();
  await expect(member(host, "Bea")).toContainText("Offline", { timeout: 10_000 });
  await expect(button(host, "Choose files")).toBeDisabled();
});

test("accept all, decline and cancel, from either side", async ({ host, guest }) => {
  await pair(host, guest);
  const batch = [
    { name: "one.txt", buffer: randomBytes(10) },
    { name: "two.txt", buffer: randomBytes(20) },
  ];
  await choose(host, ...batch);
  await button(guest, "Accept all").click();
  for (const { name } of batch) await expect(row(host, name)).toContainText("delivered");
  // Nothing leaves before the receiver accepts (F1).
  await host.evaluate(() => net.reset());

  await choose(host, { name: "no.txt", buffer: randomBytes(1) });
  await button(guest, "Decline no.txt").click();
  await expect(row(host, "no.txt")).toContainText("Declined by the other device");

  await choose(host, { name: "oops.txt", buffer: randomBytes(1) });
  await expect(row(guest, "oops.txt")).toBeVisible();
  await button(host, "Cancel oops.txt").click();
  await expect(row(guest, "oops.txt")).toContainText("Stopped by the other device");
  expect((await traffic(host)).sent).toBe(0);

  await host.evaluate((at) => (net.holdFrom = at), MiB);
  await choose(
    host,
    { name: "stop.bin", buffer: randomBytes(3 * MiB) },
    { name: "next.bin", buffer: randomBytes(100) },
  );
  await button(guest, "Accept all").click();
  await expect(row(guest, "stop.bin")).toContainText("Receiving 1.0 MB");
  await expect(row(host, "next.bin")).toContainText("next in line");
  await button(guest, "Cancel stop.bin").click();
  await expect(row(host, "stop.bin")).toContainText("Stopped by the other device", {
    timeout: 2_000,
  });
  await expect(row(guest, "stop.bin")).toContainText("Cancelled");
  // The queue moves on. The frames held for the cancelled file are stale and ignored.
  const downloading = guest.waitForEvent("download");
  await host.evaluate(() => net.release());
  expect((await downloading).suggestedFilename()).toBe("next.bin");
});

test("damaged data is refused and a retry delivers it", async ({ host, guest }) => {
  await pair(host, guest);
  const file = { name: "fragile.bin", buffer: randomBytes(3 * MiB) };
  let downloads = 0;
  guest.on("download", () => downloads++);
  await host.evaluate(() => (net.corrupt = true));
  await choose(host, file);
  await button(guest, "Accept fragile.bin").click();
  await expect(row(guest, "fragile.bin")).toContainText("damaged on the way");
  await expect(row(host, "fragile.bin")).toContainText("damaged on the way");
  expect(downloads).toBe(0);
  // Accepted once already, so the retry needs no second prompt.
  await expectFile(guest, file, () => button(host, "Retry fragile.bin").click());
  await expect(row(host, "fragile.bin")).toContainText("delivered");
});

// An interrupted transfer. The sender stops inside the thirteenth 1 MiB block, after nine frames of
// 64 KiB (24 bytes of each are the header), so a resume from a block boundary shows as such.
const SIZE = 32 * MiB + 321;
const HELD = 12 * MiB + 9 * (64 * 1024 - 24);

/** A file on disk, so that choosing it again after a reload finds the same modification time. */
async function makeFile(path: string, size = SIZE) {
  const buffer = randomBytes(size);
  await writeFile(path, buffer);
  return buffer;
}

async function startHeld(host: Page, guest: Page, path: string) {
  await pair(host, guest);
  await host.evaluate((at) => (net.holdFrom = at), HELD);
  await host.getByLabel("Files to send").setInputFiles(path);
  await button(guest, "Accept big.bin").click();
  // The receiver has stored everything that was let through. Between Chromium and Firefox a data
  // channel now and then all but stops for about 4 s, without Bridge too (docs/TESTING.md).
  await expect(row(guest, "big.bin")).toContainText("Receiving 13.2 MB of 33.6 MB", {
    timeout: 20_000,
  });
}

test("receiver reload mid-transfer resumes from the stored blocks", async ({
  host,
  guest,
}, info) => {
  const path = info.outputPath("big.bin");
  const buffer = await makeFile(path);
  await startHeld(host, guest, path);
  const before = (await traffic(host)).sent;
  expect(before).toBe(HELD);

  await host.evaluate(() => {
    net.reset();
    net.holdFrom = Infinity;
    net.held.length = 0;
  });
  // No second prompt (S2): the download starts by itself.
  const got = await receive(guest, () => guest.reload());
  expect(sha(got.data)).toBe(sha(buffer));
  // The last whole 1 MiB block before the interruption, not zero (S1).
  expect(await traffic(host)).toEqual({ first: 12 * MiB, sent: SIZE - 12 * MiB });
  await expect(row(host, "big.bin")).toContainText("delivered");
});

test("a dropped peer connection mid-transfer resumes without a prompt", async ({
  host,
  guest,
}, info) => {
  const path = info.outputPath("big.bin");
  const buffer = await makeFile(path);
  await startHeld(host, guest, path);
  await host.evaluate(() => net.reset());

  const downloading = guest.waitForEvent("download", { timeout: 25_000 });
  await guest.evaluate(() => net.connections.at(-1)!.close());
  await host.evaluate(() => {
    net.holdFrom = Infinity;
    net.held.length = 0;
  });
  const download = await downloading;
  expect(sha(await readFile(await download.path()))).toBe(sha(buffer));
  // The same page kept every byte it had, so only the rest is sent again.
  expect(await traffic(host)).toEqual({ first: HELD, sent: SIZE - HELD });
  await expect(row(host, "big.bin")).toContainText("delivered");
  await expect(row(guest, "big.bin")).toContainText("saved");
});

test("sender reload, then choosing the file again, resumes", async ({ host, guest }, info) => {
  const path = info.outputPath("big.bin");
  const buffer = await makeFile(path);
  await startHeld(host, guest, path);

  await host.reload();
  await connected(host);
  await expect(row(guest, "big.bin")).toContainText("choose the file again on the other device");

  // A changed file of the same name and size must not reuse the stored part (S4).
  const other = { name: "big.bin", buffer: randomBytes(SIZE) };
  await choose(host, other);
  await button(guest, "Decline big.bin").click();
  expect((await traffic(host)).sent).toBe(0);

  await host.getByLabel("Files to send").setInputFiles(path);
  // A new offer: the receiver is asked again (S3).
  const got = await receive(guest, () => button(guest, "Accept big.bin").click());
  expect(sha(got.data)).toBe(sha(buffer));
  expect(await traffic(host)).toEqual({ first: HELD, sent: SIZE - HELD });
  await expect(row(host, "big.bin").filter({ hasText: "delivered" })).toBeVisible();
  await expect(row(guest, "big.bin").filter({ hasText: "choose the file again" })).toHaveCount(0);
});

test("a network drop mid-transfer recovers when the network returns", async ({
  host,
  guest,
}, info) => {
  const path = info.outputPath("big.bin");
  const buffer = await makeFile(path);
  await startHeld(host, guest, path);
  await host.evaluate(() => net.reset());

  // Emulated: Playwright's offline switch leaves open sockets and WebRTC alone, so close them too.
  await guest.context().setOffline(true);
  await guest.evaluate(() => {
    net.sockets.at(-1)!.close();
    net.connections.at(-1)!.close();
  });
  await expect(member(host, "Bea")).toContainText(/Offline|Reconnecting/, { timeout: 15_000 });
  await expect(guest.getByText("Reconnecting to the Bridge server")).toBeVisible();
  await host.evaluate(() => {
    net.holdFrom = Infinity;
    net.held.length = 0;
  });

  const downloading = guest.waitForEvent("download", { timeout: 40_000 });
  await guest.context().setOffline(false);
  const download = await downloading;
  expect(sha(await readFile(await download.path()))).toBe(sha(buffer));
  expect(await traffic(host)).toEqual({ first: HELD, sent: SIZE - HELD });
  await expect(guest.getByText("Reconnecting to the Bridge server")).toHaveCount(0);
  await expect(row(host, "big.bin")).toContainText("delivered");
});

test("a pairing link opened during a transfer shows a notice", async ({ host, guest }) => {
  await pair(host, guest);
  await choose(host, { name: "waiting.bin", buffer: randomBytes(10) });
  await expect(row(guest, "waiting.bin")).toBeVisible();
  await guest.goto("/#ABCDEFGH");
  await expect(alert(guest)).toContainText("Leave the session first");
  await expect(row(guest, "waiting.bin")).toBeVisible();
});

test("a connection dropped while its route is unknown leaves no error", async ({ host, guest }) => {
  // Product defect: lib/session.ts #discard and #remove do not clear member.routeTimer, and
  // #inspect calls getStats() before checking the peer is current. Seen in Firefox as an uncaught
  // "InvalidStateError: Peer connection is closed". Stubbed here so that it happens every time.
  const errors: string[] = [];
  host.on("pageerror", (error) => errors.push(error.message));
  await host.evaluate(() => {
    RTCPeerConnection.prototype.getStats = function (this: RTCPeerConnection) {
      return this.signalingState === "closed"
        ? Promise.reject(new DOMException("Peer connection is closed", "InvalidStateError"))
        : Promise.resolve(new Map() as RTCStatsReport);
    };
  });
  await pair(host, guest);
  await button(guest, "Leave session").click();
  await host.waitForTimeout(2_000); // Past the next route retry; there is no event for "no error".
  expect(errors).toEqual([]);
});

test("receives a file over 256 MiB without a save dialog", async ({ host, guest }, info) => {
  test.setTimeout(90_000);
  // Plain-HTTP pages, Safari and Firefox have no save dialog. Where there is one, take it away.
  await guest.evaluate(() => Object.assign(window, { showSaveFilePicker: undefined }));
  await pair(host, guest);
  const path = info.outputPath("large.bin");
  const expected = sha(await makeFile(path, 270 * MiB));
  await host.getByLabel("Files to send").setInputFiles(path);
  const downloading = guest.waitForEvent("download", { timeout: 80_000 });
  const started = Date.now();
  await button(guest, "Accept large.bin").click();
  const download = await downloading;
  console.log(`${Math.round(270 / ((Date.now() - started) / 1000))} MiB/s into browser storage`);
  expect(sha(await readFile(await download.path()))).toBe(expected);
  // Received through IndexedDB, not the silent fallback to memory.
  expect(await guest.evaluate(() => net.blocks)).toBe(270);
  await expect(row(host, "large.bin")).toContainText("delivered");
});

test("streams a file over 256 MiB to disk", async ({ host, guest }, info) => {
  test.setTimeout(90_000);
  test.skip(!(await guest.evaluate(() => isSecureContext)), "needs HTTPS or localhost");
  // The save dialog cannot be driven, so stand in a real file handle from the browser's storage.
  await guest.evaluate(() =>
    Object.assign(window, {
      showSaveFilePicker: async () =>
        (await navigator.storage.getDirectory()).getFileHandle("large", { create: true }),
    }),
  );
  await pair(host, guest);
  const path = info.outputPath("large.bin");
  const expected = sha(await makeFile(path, 270 * MiB));
  await host.getByLabel("Files to send").setInputFiles(path);
  await button(guest, "Accept large.bin").click();
  const started = Date.now();
  await expect(row(host, "large.bin")).toContainText("delivered", { timeout: 80_000 });
  console.log(`${Math.round(270 / ((Date.now() - started) / 1000))} MiB/s`);
  expect((await stat(path)).size).toBe(270 * MiB);
  const digest = await guest.evaluate(async () => {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle("large");
    const hash = await crypto.subtle.digest(
      "SHA-256",
      await (await handle.getFile()).arrayBuffer(),
    );
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  });
  expect(digest).toBe(expected);
});

test.describe("through the TURN relay only", () => {
  test.skip(!process.env.BRIDGE_E2E_RELAY, "set BRIDGE_E2E_RELAY=1 with Coturn running");

  test.beforeEach(async ({ host, guest }) => {
    for (const page of [host, guest]) {
      // The app calls setConfiguration too, which would drop a policy set only in the constructor.
      await page.addInitScript(() => {
        const Native = RTCPeerConnection;
        const relay = (config?: RTCConfiguration): RTCConfiguration => ({
          ...config,
          iceTransportPolicy: "relay",
        });
        window.RTCPeerConnection = class extends Native {
          constructor(config?: RTCConfiguration) {
            super(relay(config));
          }
          setConfiguration(config?: RTCConfiguration) {
            super.setConfiguration(relay(config));
          }
        } as typeof Native;
      });
      await page.reload();
    }
  });

  async function relayed(page: Page) {
    await expect(page.getByTestId("device")).toContainText("Connected through a relay");
    await expect(page.getByText("pass through a relay")).toBeVisible();
  }

  test("sends a file", async ({ host, guest }) => {
    await pair(host, guest);
    await relayed(host);
    await relayed(guest);
    const file = { name: "relayed.bin", buffer: randomBytes(5 * MiB) };
    await choose(host, file);
    await expectFile(guest, file, () => button(guest, "Accept relayed.bin").click());
  });

  test("resumes after the receiver reloads", async ({ host, guest }, info) => {
    const path = info.outputPath("big.bin");
    const buffer = await makeFile(path);
    await startHeld(host, guest, path);
    await host.evaluate(() => {
      net.reset();
      net.holdFrom = Infinity;
      net.held.length = 0;
    });
    const got = await receive(guest, () => guest.reload());
    expect(sha(got.data)).toBe(sha(buffer));
    expect(await traffic(host)).toEqual({ first: 12 * MiB, sent: SIZE - 12 * MiB });
    await relayed(host);
  });
});

test("a session the server forgot does not claim to be reconnecting", async ({ host, guest }) => {
  // Product defect: lib/session.ts #onForgotten sets server: "reconnecting" and drops the token,
  // so "Reconnecting to the Bridge server" stays on screen although nothing will ever reconnect.
  let socket: playwright.WebSocketRoute | undefined;
  await host.routeWebSocket(/\/ws(\?|$)/, (route) => {
    socket = route;
    route.connectToServer();
  });
  await pair(host, guest);
  socket!.send(JSON.stringify({ type: "error", code: "resume-failed" }));
  await expect(alert(host)).toContainText("The server no longer knows this session");
  await expect(host.getByText("Reconnecting to the Bridge server")).toHaveCount(0);
});

/** Starts the Cloudflare server as `pnpm start:worker` does, keeping its storage in `state`. */
async function startWorker(origin: string, state: string) {
  const settings = { ALLOWED_ORIGINS: origin, TRUST_PROXY: "false" };
  const child = spawn(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      "dev",
      "--show-interactive-dev-session=false",
      `--persist-to=${state}`,
      ...Object.entries(settings).flatMap(([key, value]) => ["--var", `BRIDGE_${key}:${value}`]),
    ],
    // A group of its own: killing Wrangler alone would leave the runtime it started.
    { cwd: "../worker", stdio: "ignore", detached: process.platform !== "win32" },
  );
  const answers = () =>
    fetch("http://127.0.0.1:8080/health").then(
      (response) => response.ok,
      () => false,
    );
  await expect.poll(answers, { timeout: 30_000 }).toBe(true);
  return async () => {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", `${child.pid}`, "/t", "/f"]);
    else process.kill(-child.pid!, "SIGKILL");
    await expect.poll(answers).toBe(false);
  };
}

// Run alone, like the next one.
test("the Cloudflare server is killed and restarted, and the session goes on", async ({
  host,
  guest,
  baseURL,
}, info) => {
  test.skip(
    !process.env.BRIDGE_E2E_RESTART || process.env.BRIDGE_E2E_BACKEND !== "worker",
    "set BRIDGE_E2E_RESTART=1 and BRIDGE_E2E_BACKEND=worker with port 8080 free",
  );
  test.setTimeout(120_000);
  const { origin } = new URL(baseURL!);
  const state = info.outputPath("state");
  const exchange = async (name: string) => {
    const file = { name, buffer: randomBytes(3 * MiB) };
    await choose(host, file);
    await expectFile(guest, file, () => button(guest, `Accept ${name}`).click());
  };
  let kill = await startWorker(origin, state);
  try {
    await pair(host, guest);
    await kill();
    const reconnecting = (page: Page) => page.getByText("Reconnecting to the Bridge server");
    await expect(reconnecting(host)).toBeVisible();
    await exchange("server-down.bin");

    kill = await startWorker(origin, state);
    for (const page of [host, guest])
      await expect(reconnecting(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(host.getByText("The server no longer knows this session")).toHaveCount(0);
    await exchange("server-back.bin");
    // Through the server this time: a page that comes back needs it to connect again.
    await guest.reload();
    for (const page of [host, guest]) await connected(page);
    await exchange("after-reload.bin");
  } finally {
    await kill();
  }
});

// Run alone, with `next start` on the base URL and port 8080 free: the test owns the server.
test("the signalling server is killed and restarted during a session", async ({
  host,
  guest,
  device,
  baseURL,
}) => {
  test.skip(
    !process.env.BRIDGE_E2E_RESTART || process.env.BRIDGE_E2E_BACKEND === "worker",
    "set BRIDGE_E2E_RESTART=1 with port 8080 free",
  );
  test.setTimeout(60_000);
  const start = async () => {
    const child = spawn("../server/target/release/bridge-server", {
      env: {
        BRIDGE_BIND: "127.0.0.1:8080", // Or a PORT in the environment would decide.
        ...process.env,
        BRIDGE_ALLOWED_ORIGINS: new URL(baseURL!).origin,
      },
      stdio: "ignore",
    });
    const healthy = () =>
      fetch("http://127.0.0.1:8080/health").then(
        (response) => response.ok,
        () => false,
      );
    await expect.poll(healthy).toBe(true);
    return child;
  };
  const exchange = async (name: string) => {
    const file = { name, buffer: randomBytes(3 * MiB) };
    await choose(host, file);
    await expectFile(guest, file, () => button(guest, `Accept ${name}`).click());
    await expect(row(host, name)).toContainText("delivered");
  };
  let server = await start();
  try {
    await pair(host, guest);
    server.kill("SIGKILL");
    await expect(host.getByText("Reconnecting to the Bridge server")).toBeVisible();
    await exchange("server-down.bin");

    server = await start();
    for (const page of [host, guest])
      await expect(alert(page)).toContainText("The server no longer knows this session", {
        timeout: 30_000,
      });
    await exchange("server-back.bin");

    // Leaving and pairing again works against the new server.
    // The server cannot tell the other device, so it learns from the closed connection.
    await button(host, "Leave session").click();
    await button(guest, "Pair again").click();
    await pair(host, guest);

    server.kill("SIGKILL");
    const late = await device("Cy");
    await late.clock.install();
    await button(late, "Create a code").click();
    await expect(
      late.getByRole("heading", { name: "Still reaching the Bridge server" }),
    ).toBeVisible();
    // Past the whole retry budget, without waiting for it.
    await late.clock.fastForward(100_000);
    await expect(alert(late)).toContainText("Could not reach the Bridge server");
  } finally {
    server.kill("SIGKILL");
  }
});

test("home asks before it ends a session", async ({ host, guest }) => {
  await pair(host, guest);
  await host.getByRole("link", { name: "Bridge home" }).click();
  await button(host, "Stay connected").click();
  await expect(host.getByRole("alertdialog")).toHaveCount(0);
  await connected(host);
  await connected(guest);

  await host.getByRole("link", { name: "Bridge home" }).click();
  await button(host, "Leave connection").click();
  await expect(button(host, "Create a code")).toBeEnabled();
  await expect(guest.getByTestId("device")).toHaveCount(0);
  // Already home: nothing to ask.
  await host.getByRole("link", { name: "Bridge home" }).click();
  await expect(host.getByRole("alertdialog")).toHaveCount(0);
});

test("files, texts and links chime once each, and only with sound on", async ({ host, guest }) => {
  const toggle = button(guest, "Sound for incoming items");
  // On in a fresh browser; each browser keeps its own choice across reloads.
  for (const on of ["true", "false", "true"]) {
    await expect(toggle).toHaveAttribute("aria-pressed", on);
    await guest.reload();
    await expect(toggle).toHaveAttribute("aria-pressed", on);
    await expect(button(host, "Sound for incoming items")).toHaveAttribute("aria-pressed", "true");
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await guest.evaluate(() => {
    const start = OscillatorNode.prototype.start;
    Object.assign(window, { notes: 0 });
    OscillatorNode.prototype.start = function (this: OscillatorNode, when?: number) {
      (window as unknown as { notes: number }).notes++;
      start.call(this, when);
    };
  });
  const notes = () => guest.evaluate(() => (window as unknown as { notes: number }).notes);
  await pair(host, guest);
  await choose(host, { name: "quiet.txt", buffer: randomBytes(1) });
  await expect(row(guest, "quiet.txt")).toBeVisible();
  expect(await notes()).toBe(0);

  // Turning it on plays it once, and does not replay what is already waiting.
  await toggle.click();
  await expect.poll(notes).toBe(2);
  await choose(host, { name: "loud.txt", buffer: randomBytes(1) });
  await expect.poll(notes).toBe(4);
  let expected = 4;
  for (const body of ["a note", "https://example.com/"]) {
    await host.getByLabel("Text or link").fill(body);
    await button(host, "Send text").click();
    await expect.poll(notes).toBe((expected += 2));
  }
  // What you send yourself is silent, and nor does a redraw or a reconnection replay anything.
  await button(guest, "Decline quiet.txt").click();
  await guest.getByLabel("Text or link").fill("a reply");
  await button(guest, "Send text").click();
  await guest.evaluate(() => net.connections.at(-1)!.close());
  await connected(guest);
  await expect(row(guest, "loud.txt")).toBeVisible();
  await guest.waitForTimeout(1_000); // There is no event for "nothing played".
  expect(await notes()).toBe(expected);
});

test("several requests on a small screen, without motion", async ({ host, guest }) => {
  await guest.setViewportSize({ width: 320, height: 568 });
  await guest.emulateMedia({ reducedMotion: "reduce" });
  await pair(host, guest);
  const long = `${"a-very-long-file-name-without-spaces".repeat(5)}.pdf`;
  await choose(host, { name: long, buffer: randomBytes(10) });
  const card = guest.getByRole("region", { name: "Incoming" });
  await expect(card).toBeVisible();
  const height = () => button(guest, `Accept ${long}`).boundingBox();
  const before = await height();
  await choose(host, { name: "second.png", buffer: randomBytes(10) });
  await expect(card).toContainText("2 files");
  await expect(card).toContainText("Photo or image");
  // A later request never moves the buttons of an earlier one.
  expect(await height()).toEqual(before);
  expect(await card.evaluate((node) => getComputedStyle(node).animationName)).toBe("none");
  expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  expect(await guest.title()).toBe("(2) Incoming, Bridge");

  // Still on screen after scrolling to the end of the page.
  await guest.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(card).toBeInViewport();
  await button(guest, "Accept all").click();
  await expect(card).toHaveCount(0);
  expect(await guest.title()).not.toContain("Incoming");
  for (const name of [long, "second.png"]) await expect(row(host, name)).toContainText("delivered");
});

test("a request is reachable inside whichever panel is open", async ({ host, guest }) => {
  await guest.setViewportSize({ width: 320, height: 568 });
  await pair(host, guest);
  const card = guest.getByRole("region", { name: "Incoming" });
  for (const panel of ["History", "Settings", "Help"]) {
    await button(guest, panel).click();
    const dialog = guest.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const name = `${panel}.txt`;
    await choose(host, { name, buffer: randomBytes(5) });
    await expect(dialog.getByRole("region", { name: "Incoming" })).toBeVisible();
    await expect(card).toHaveCount(1);
    // The panel's own Close stays clear of the card.
    const close = (await button(guest, "Close").boundingBox())!;
    expect((await card.boundingBox())!.y).toBeGreaterThanOrEqual(close.y + close.height);
    const got = await receive(guest, () => button(guest, `Accept ${name}`).click());
    expect(got.name).toBe(name);
    await expect(card).toHaveCount(0);
    await expect(dialog).toBeFocused();
    await guest.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});

test("requests can be answered from the keyboard without losing focus", async ({
  host,
  guest,
  device,
}) => {
  const third = await device("Cy");
  await pair(host, guest);
  await button(host, "Add device").click();
  await join(third, (await host.getByTestId("code").textContent())!);
  await expect(third.getByTestId("device")).toHaveCount(2);
  // Only once Cy is connected: a connection made after the choice would take over.
  await expect(member(host, "Cy")).toContainText(/Connected/);
  await member(host, "Bea").getByRole("radio").check();
  await choose(host, { name: "from-ada.txt", buffer: randomBytes(3) });
  await member(third, "Bea").getByRole("radio").check();
  await member(guest, "Cy").getByRole("radio").check();
  await choose(third, { name: "from-cy.txt", buffer: randomBytes(3) });
  const card = guest.getByRole("region", { name: "Incoming" });
  await expect(card).toContainText("2 files");
  await expect(card).toContainText("From Ada");
  await expect(card).toContainText("From Cy");

  // Leaving is asked with the safe answer focused, even with a request in the dialog.
  await guest.getByRole("link", { name: "Bridge home" }).press("Enter");
  await expect(button(guest, "Stay connected")).toBeFocused();
  await expect(guest.getByRole("alertdialog").getByRole("region")).toBeVisible();
  await guest.keyboard.press("Enter");
  await expect(guest.getByRole("alertdialog")).toHaveCount(0);

  const accept = button(guest, "Accept from-ada.txt");
  await expect(accept).toBeEnabled();
  await accept.press("Enter");
  await expect(card).toBeFocused();
  await button(guest, "Decline from-cy.txt").press("Space");
  await expect(card).toHaveCount(0);
  await expect(guest.getByRole("heading", { level: 1 })).toBeFocused();
  await expect(row(host, "from-ada.txt")).toContainText("delivered");
});

/** Whose row is the "Send to" choice. */
const chosen = (page: Page, name: string) => member(page, name).getByRole("radio");

test("the newest connection is selected, by hand or through a refresh", async ({
  host,
  guest,
  device,
}) => {
  await pair(host, guest);
  await expect(chosen(host, "Bea")).toBeChecked();
  const third = await device("Cy");
  await button(host, "Add device").click();
  await join(third, (await host.getByTestId("code").textContent())!);
  await expect(chosen(host, "Cy")).toBeChecked();

  // The user's own choice stands, until the page is loaded again.
  await chosen(host, "Bea").check();
  await expect(chosen(host, "Bea")).toBeChecked();
  await host.reload();
  await expect(member(host, "Bea")).toContainText(/Connected/);
  await expect(member(host, "Cy")).toContainText(/Connected/);
  await expect(chosen(host, "Cy")).toBeChecked();

  // The selected one goes: the newest of those left.
  await third.close();
  await expect(member(host, "Cy")).toContainText("Offline", { timeout: 30_000 });
  await expect(chosen(host, "Bea")).toBeChecked();
});

test("an unsent message is not moved to a device that has just arrived", async ({
  host,
  guest,
  device,
}) => {
  await pair(host, guest);
  await host.getByLabel("Text or link").fill("half written");
  const third = await device("Cy");
  await button(host, "Add device").click();
  await join(third, (await host.getByTestId("code").textContent())!);
  await expect(member(host, "Cy")).toContainText(/Connected/);
  await expect(chosen(host, "Bea")).toBeChecked();
  await expect(host.getByLabel("Text or link")).toHaveValue("half written");
});

test("a disconnected device can be removed, and its trust stays", async ({
  host,
  guest,
  device,
}) => {
  await pair(host, guest);
  const third = await device("Cy");
  await button(host, "Add device").click();
  await join(third, (await host.getByTestId("code").textContent())!);
  await expect(member(host, "Cy")).toContainText(/Connected/);
  await expect(button(host, "Remove Cy")).toHaveCount(0);
  await member(host, "Cy")
    .getByRole("switch", { name: /Always accept/ })
    .click();
  await host
    .getByRole("alertdialog")
    .getByRole("button", { name: "Always accept", exact: true })
    .click();

  await third.close();
  await expect(member(host, "Cy")).toContainText("Offline", { timeout: 30_000 });
  await expect(button(host, "Remove Bea")).toHaveCount(0);

  await button(host, "Remove Cy").click();
  const question = host.getByRole("alertdialog", { name: "Remove Cy?" });
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(member(host, "Cy")).toHaveCount(1);

  await button(host, "Remove Cy").click();
  await question.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(member(host, "Cy")).toHaveCount(0);
  await expect(chosen(host, "Bea")).toBeChecked();

  await host.reload();
  await expect(member(host, "Bea")).toContainText(/Connected/);
  await expect(member(host, "Cy")).toHaveCount(0);
  await button(host, "Settings").click();
  await expect(host.getByRole("region", { name: "Trusted devices" })).toContainText("Cy");
});
