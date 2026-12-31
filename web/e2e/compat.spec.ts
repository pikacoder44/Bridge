// Compatibility checks: emulated phones, narrow layouts, touch targets, missing browser APIs and
// pairs of engines. Emulation is not a physical device; see docs/BROWSER_COMPATIBILITY.md.
//   BRIDGE_E2E_WEBKIT_EXEC=/path  launcher for WebKit where Playwright's own cannot find libraries
//   BRIDGE_E2E_NATURAL_ICE=1      WebKit without the capture permission: needs STUN, TURN or Avahi
//   BRIDGE_E2E_RELAY=1            engine pairs use the TURN relay only
import { readFile, truncate, writeFile } from "node:fs/promises";
import * as playwright from "@playwright/test";
import {
  expect,
  test as base,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from "@playwright/test";

type Engine = "chromium" | "firefox" | "webkit";
type Open = (engine: Engine, options?: BrowserContextOptions, init?: string) => Promise<Page>;

const { devices } = playwright;

/** Device descriptors name their own engine and Firefox rejects `isMobile`; keep what applies. */
function emulate(name: string, engine: Engine): BrowserContextOptions {
  const { isMobile, ...options } = devices[name];
  delete (options as { defaultBrowserType?: Engine }).defaultBrowserType;
  return engine === "firefox" ? options : { ...options, isMobile };
}

// WebKit on Linux publishes its mDNS candidate names through Avahi. Where Avahi is not running
// nothing can resolve them and no pair with WebKit connects. A page that holds the microphone
// permission offers its real address instead, so the tests grant it (WebKit's capture is a mock
// under Playwright). Bridge itself never asks, so these runs say nothing about finding a peer.
const capture = `navigator.mediaDevices?.getUserMedia({ audio: true }).catch(() => {});`;
const exposeAddress = !process.env.BRIDGE_E2E_NATURAL_ICE && !process.env.BRIDGE_E2E_RELAY;

// The receiver silently falls back to memory, so count what really reaches IndexedDB.
const countBlocks = `{
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    if (this.name === "blocks") window.__blocks = (window.__blocks ?? 0) + 1;
    return put.apply(this, args);
  };
}`;

const test = base.extend<{ open: Open }>({
  open: async ({ baseURL }, provide) => {
    const browsers: playwright.Browser[] = [];
    const errors: string[] = [];
    await provide(async (engine, options, init) => {
      const executablePath = engine === "webkit" ? process.env.BRIDGE_E2E_WEBKIT_EXEC : undefined;
      const channel = engine === "chromium" ? process.env.BRIDGE_E2E_CHANNEL : undefined;
      const browser = await playwright[engine]
        .launch({ executablePath, channel })
        .catch((error) => {
          // CI installs every browser, so one that does not start there is a failure.
          if (!process.env.CI)
            test.skip(true, `${engine} cannot start here: ${error.message.slice(0, 300)}`);
          throw error;
        });
      browsers.push(browser);
      const context = await browser.newContext({
        baseURL,
        ignoreHTTPSErrors: true, // The local HTTPS front signs its own certificate.
        ...options,
      });
      if (init) await context.addInitScript(init);
      if (engine === "webkit" && exposeAddress) {
        await context.grantPermissions(["microphone"]);
        await context.addInitScript(capture);
      }
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(`${engine}: ${error.message}`));
      await page.goto("/");
      return page;
    });
    for (const browser of browsers) await browser.close();
    expect(errors, "uncaught errors in the page").toEqual([]);
  },
});

const button = (page: Page | Locator, name: string | RegExp) => page.getByRole("button", { name });
const row = (page: Page, name: string) => page.getByTestId("transfer").filter({ hasText: name });

async function createCode(host: Page) {
  await button(host, "Create a code").click();
  return (await host.getByTestId("code").textContent())!;
}

async function pair(host: Page, guest: Page, code?: string) {
  await guest.getByLabel("Enter the code").fill(code ?? (await createCode(host)));
  await button(guest, "Connect").click();
  for (const page of [host, guest])
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Connected to \w+ on/);
}

const noise = (size: number) =>
  Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 255));

const choose = (page: Page, name: string, buffer: Buffer) =>
  page
    .getByLabel("Files to send")
    .setInputFiles({ name, mimeType: "application/octet-stream", buffer });

async function sendFile(from: Page, to: Page, name: string, size: number) {
  const buffer = noise(size);
  await choose(from, name, buffer);
  const downloading = to.waitForEvent("download");
  await button(to, `Accept ${name}`).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(name);
  expect((await readFile(await download.path())).equals(buffer)).toBe(true);
  await expect(row(from, name)).toContainText("delivered");
}

async function sendText(from: Page, to: Page, body: string) {
  await from.getByLabel("Text or link").fill(body);
  await button(from, "Send text").click();
  await expect(to.getByTestId("text").filter({ hasText: body })).toBeVisible();
  await expect(from.getByTestId("text").filter({ hasText: body })).toContainText("Delivered");
}

async function exchange(a: Page, b: Page, size: number) {
  await sendFile(a, b, "there.bin", size);
  await sendFile(b, a, "back.bin", size);
  await sendText(a, b, "hello there");
  await sendText(b, a, "https://example.com/back");
}

// The app calls setConfiguration too, which would drop a policy set only in the constructor.
const relayOnly = `{
  const Native = RTCPeerConnection;
  const relay = (config) => ({ ...config, iceTransportPolicy: "relay" });
  window.RTCPeerConnection = class extends Native {
    constructor(config) {
      super(relay(config));
    }
    setConfiguration(config) {
      super.setConfiguration(relay(config));
    }
  };
}`;

// Pairs of engines, each dressed as the device it most resembles.
const PAIRS: [Engine, string, Engine, string][] = [
  ["webkit", "iPhone 15", "chromium", "Pixel 7"],
  ["chromium", "Pixel 7", "webkit", "iPad (gen 7)"],
  ["firefox", "Desktop Firefox", "webkit", "iPhone 15"],
  ["chromium", "Desktop Chrome", "firefox", "Desktop Firefox"],
  ["webkit", "Desktop Safari", "webkit", "iPhone 15"],
];
for (const [a, aDevice, b, bDevice] of PAIRS)
  test(`${a} as ${aDevice} and ${b} as ${bDevice} exchange files and text`, async ({ open }) => {
    test.setTimeout(90_000);
    const relay = !!process.env.BRIDGE_E2E_RELAY;
    const init = relay ? countBlocks + relayOnly : countBlocks;
    const host = await open(a, emulate(aDevice, a), init);
    const guest = await open(b, emulate(bDevice, b), init);
    await pair(host, guest);
    await exchange(host, guest, 12_000_000); // Several stored blocks and ack windows.
    for (const page of [host, guest])
      expect(await page.evaluate("window.__blocks")).toBeGreaterThanOrEqual(11);
    if (relay) await expect(host.getByText("pass through a relay")).toBeVisible();
    const codes = [];
    for (const page of [host, guest]) {
      await page.getByText("Check that nobody is in between").click();
      codes.push(await page.getByTestId("safety-code").textContent());
    }
    expect(codes[0]).toMatch(/^([0-9a-f]{4} ){5}[0-9a-f]{4}$/);
    expect(codes[1]).toBe(codes[0]);
  });

// What phones hand over, and what Safari's engine has to do with it. Chromium sends to WebKit.

test("webkit receives awkward files: empty, unicode, HEIC, same name", async ({ open }) => {
  const host = await open("chromium");
  const guest = await open("webkit", emulate("iPhone 15", "webkit"));
  await pair(host, guest);
  const files = [
    { name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) },
    { name: "Résumé 写真 🌉.pdf", mimeType: "application/pdf", buffer: noise(1000) },
    { name: "IMG_0001.HEIC", mimeType: "", buffer: noise(2000) },
    { name: "IMG_0001.HEIC", mimeType: "", buffer: noise(3000) },
  ];
  const downloads: playwright.Download[] = [];
  guest.on("download", (download) => downloads.push(download));
  await host.getByLabel("Files to send").setInputFiles(files);
  await button(guest, "Accept all").click();
  await expect.poll(() => downloads.length).toBe(files.length);
  const got = await Promise.all(
    downloads.map(async (d) => [d.suggestedFilename(), (await readFile(await d.path())).length]),
  );
  expect(got).toEqual(files.map((file) => [file.name, file.buffer.length]));
});

test("webkit refuses a file over 1 GiB instead of filling memory", async ({ open }, info) => {
  const host = await open("chromium");
  const guest = await open("webkit", emulate("iPhone 15", "webkit"));
  await pair(host, guest);
  const path = info.outputPath("huge.bin");
  await writeFile(path, "");
  await truncate(path, 1100 * 1024 * 1024); // Sparse: takes no disk.
  await host.getByLabel("Files to send").setInputFiles(path);
  await expect(row(guest, "huge.bin")).toContainText("too large for this browser");
  await expect(button(guest, "Accept huge.bin")).toHaveCount(0);
  await expect(button(guest, "Decline huge.bin")).toBeVisible();
});

// Holds back every file frame from `holdFrom` on, so a transfer stops at a known place.
const holdFrames = `{
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (data) {
    if (typeof data !== "string") {
      const view = new DataView(data);
      const offset = view.getUint32(16) * 2 ** 32 + view.getUint32(20);
      if (offset >= (window.holdFrom ?? Infinity)) return;
      window.firstSent = Math.min(window.firstSent ?? offset, offset);
    }
    send.call(this, data);
  };
}`;

// iOS drops a suspended page's memory and can close its database connection.
const keepDatabase = `{
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (...args) {
    const request = open.apply(this, args);
    request.addEventListener("success", () => (window.db = request.result));
    return request;
  };
}`;

test("webkit resumes from stored blocks after a reload and a closed database", async ({ open }) => {
  const host = await open("chromium", {}, holdFrames);
  const guest = await open("webkit", emulate("iPhone 15", "webkit"), countBlocks + keepDatabase);
  await pair(host, guest);
  // Larger than the 8 MiB the sender may have unacknowledged, so "end" is never sent.
  const buffer = noise(20 * 1024 * 1024);
  await host.evaluate("window.holdFrom = 5_500_000");
  await choose(host, "big.bin", buffer);
  await button(guest, "Accept big.bin").click();
  await expect.poll(() => guest.evaluate("window.__blocks")).toBe(5);

  await host.evaluate("window.holdFrom = window.firstSent = undefined");
  guest.on("dialog", (dialog) => dialog.accept());
  const downloading = guest.waitForEvent("download");
  await guest.reload();
  const download = await downloading;
  expect((await readFile(await download.path())).equals(buffer)).toBe(true);
  expect(await host.evaluate("window.firstSent")).toBe(5 * 1024 * 1024);
  await expect(row(host, "big.bin")).toContainText("delivered");

  // The browser closes the connection; the next file must still reach IndexedDB.
  await guest.evaluate(`db.close(); db.dispatchEvent(new Event("close")); window.__blocks = 0`);
  await sendFile(host, guest, "after.bin", 3 * 1024 * 1024);
  expect(await guest.evaluate("window.__blocks")).toBe(3);
});

// Layout

const WIDTHS = [320, 375, 414, 768, 1024, 1280];

/** Elements that stick out sideways. The page clips overflow, so scrollWidth would not tell. */
const overflowing = (page: Page) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const contained = (element: Element) => {
      for (let at = element.parentElement; at && at !== document.body; at = at.parentElement)
        if (getComputedStyle(at).overflowX !== "visible") return true;
      return false;
    };
    return [...document.querySelectorAll("body *")]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        if (box.width <= 1 || (box.right <= width + 1 && box.left >= -1)) return false;
        return !contained(element) && !element.closest("nextjs-portal, .sr-only");
      })
      .map((element) => element.outerHTML.slice(0, 120));
  });

/** Controls smaller than 44 by 44 px. Links inside running text are exempt. */
const smallTargets = (page: Page) =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        "button, a[href], input:not([type=radio]), textarea, summary, label:has(input)",
      ),
    ]
      .filter((element) => {
        const box = element.getBoundingClientRect();
        if (box.width <= 1 || box.height <= 1 || element.closest("p, [inert]")) return false;
        return box.width < 43.5 || box.height < 43.5;
      })
      .map((element) => {
        const { width, height } = element.getBoundingClientRect();
        const label = element.getAttribute("aria-label") ?? element.textContent;
        return `${element.tagName} "${label}" ${Math.round(width)}x${Math.round(height)}`;
      }),
  );

/** Safari on iPhone zooms the page when a field with text under 16 px takes focus. */
const zoomingFields = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("input, textarea, select")]
      .filter((field) => field.getBoundingClientRect().width > 1)
      .filter((field) => !["radio", "checkbox"].includes((field as HTMLInputElement).type))
      .filter((field) => parseFloat(getComputedStyle(field).fontSize) < 16)
      .map((field) => field.outerHTML.slice(0, 120)),
  );

async function fits(page: Page, state: string) {
  const size = page.viewportSize()!;
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: size.height });
    expect.soft(await overflowing(page), `${state}: overflow at ${width} px`).toEqual([]);
    expect.soft(await smallTargets(page), `${state}: small targets at ${width} px`).toEqual([]);
    expect.soft(await zoomingFields(page), `${state}: fields that zoom at ${width} px`).toEqual([]);
  }
  await page.setViewportSize(size);
}

for (const [engine, device] of [
  ["chromium", "Pixel 7"],
  ["webkit", "iPhone SE"],
] as const)
  test(`${engine} as ${device}: fits from 320 to 1280 px with 44 px targets`, async ({ open }) => {
    test.setTimeout(90_000);
    const host = await open(engine, emulate(device, engine));
    const guest = await open("chromium");
    // The detectors must be able to fail.
    await host.evaluate(() =>
      document.body.insertAdjacentHTML(
        "beforeend",
        `<button id="probe" style="width:2000px;height:10px">probe</button>`,
      ),
    );
    expect(await overflowing(host)).toHaveLength(1);
    expect(await smallTargets(host)).toHaveLength(1);
    await host.evaluate(() => document.getElementById("probe")!.remove());
    await host.evaluate(() =>
      document.body.insertAdjacentHTML("beforeend", `<input id="probe" style="font-size:12px">`),
    );
    expect(await zoomingFields(host)).toHaveLength(1);
    await host.evaluate(() => document.getElementById("probe")!.remove());
    await fits(host, "start");
    await host.getByLabel("Enter the code").fill("nope");
    await button(host, "Connect").click();
    await fits(host, "bad code");

    const code = await createCode(host);
    await fits(host, "showing a code");
    await pair(host, guest, code);

    const long = "a-very-long-file-name-without-any-spaces-".repeat(4);
    await choose(guest, `${long}.bin`, noise(10));
    await choose(guest, "second.bin", noise(10));
    await expect(button(host, "Accept all")).toBeVisible();
    await sendText(guest, host, `https://example.com/${long}`);
    await fits(host, "offers and a long link");
    await button(host, "Accept all").click();
    await expect(row(host, "second.bin")).toContainText("saved");
    await button(host, "Add device").click();
    await expect(host.getByTestId("code")).toBeVisible();
    await fits(host, "received, adding a device");

    for (const name of ["History", "Settings", "Help"]) {
      await button(host, name).click();
      const dialog = host.getByRole("dialog");
      await expect(dialog).toBeVisible();
      if (name === "Help") await dialog.getByText("Technical details").click();
      await fits(host, `${name} dialog`);
      await button(host, "Close").click();
      await expect(dialog).toBeHidden();
    }
  });

// Missing APIs, removed from both devices before the app loads.

const without = (object: string, property: string) =>
  `Object.defineProperty(${object}, "${property}", { configurable: true, get: () => undefined });
   delete ${object}.${property === "subtle" ? "nothing" : property};`;
const gone = (object: string, property: string) =>
  `delete ${object}.prototype.${property}; delete window.${property};`;
const blockedStorage = `for (const area of ["localStorage", "sessionStorage"])
  Object.defineProperty(window, area, {
    get() { throw new DOMException("blocked", "SecurityError"); },
  });`;

const MISSING = {
  showSaveFilePicker: [`delete window.showSaveFilePicker;`, `"showSaveFilePicker" in window`],
  wakeLock: [gone("Navigator", "wakeLock"), `"wakeLock" in navigator`],
  clipboard: [gone("Navigator", "clipboard"), `!!navigator.clipboard`],
  "crypto.subtle and randomUUID": [
    `${without("Crypto.prototype", "subtle")} delete Crypto.prototype.randomUUID;`,
    `!!crypto.subtle || "randomUUID" in crypto`,
  ],
  indexedDB: [without("window", "indexedDB"), `!!window.indexedDB`],
  "indexedDB that refuses to open": [
    `IDBFactory.prototype.open = () => { throw new DOMException("no", "InvalidStateError"); };`,
    `(() => { try { indexedDB.open("x"); return true; } catch { return false; } })()`,
  ],
  "storage that throws": [
    blockedStorage,
    `(() => { try { return !!localStorage; } catch { return false; } })()`,
  ],
} satisfies Record<string, [init: string, stillThere: string]>;

const ALL = Object.values(MISSING)
  .filter((_, index) => index !== 5) // indexedDB is already gone.
  .map(([init]) => init)
  .join("\n");

async function exchangeWithout(open: Open, engines: [Engine, Engine], init: string, check: string) {
  const host = await open(engines[0], {}, init);
  const guest = await open(engines[1], {}, init);
  for (const page of [host, guest]) expect(await page.evaluate(check)).toBe(false);
  const code = await createCode(host);
  await button(host, "Copy link").click();
  await expect(button(host, "Copied")).toBeVisible();
  await pair(host, guest, code);
  await exchange(host, guest, 3_000_000);
  await button(guest.getByTestId("text").first(), "Copy text").click();
  await expect(guest.getByTestId("text").first()).toContainText("Copied");
  return host;
}

for (const [name, [init, check]] of Object.entries(MISSING))
  test(`transfer and text work without ${name}`, async ({ open }) => {
    const host = await exchangeWithout(open, ["chromium", "chromium"], init, check);
    // Hashed with @noble/hashes, so it does not depend on crypto.subtle.
    await expect(host.getByText("Check that nobody is in between")).toHaveCount(1);
  });

for (const engines of [
  ["chromium", "chromium"],
  ["webkit", "webkit"],
  ["firefox", "firefox"],
] as [Engine, Engine][])
  test(`${engines[0]}: transfer and text work with all of them missing`, async ({ open }) => {
    await exchangeWithout(open, engines, ALL, MISSING.clipboard[1]);
  });

test("webkit as iPhone SE answers a request without leaving an open panel", async ({ open }) => {
  const phone = await open("webkit", emulate("iPhone SE", "webkit"));
  const other = await open("chromium");
  await pair(other, phone);
  await button(phone, "Help").click();
  await choose(other, "over-help.bin", noise(10));
  const dialog = phone.getByRole("dialog");
  await expect(dialog.getByRole("region", { name: "Incoming" })).toBeVisible();
  const downloading = phone.waitForEvent("download");
  await button(dialog, "Accept over-help.bin").tap();
  await downloading;
  await expect(row(other, "over-help.bin")).toContainText("delivered");
  await expect(dialog).toBeVisible();
});

// A phone user switches to another page and back; the tab must take its place again.
for (const engine of ["chromium", "firefox", "webkit"] as Engine[])
  test(`${engine}: leaving the page and coming back restores the session`, async ({ open }) => {
    const other = await open("chromium");
    const page = await open(engine);
    await pair(other, page);
    await page.goto("about:blank");
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^Connected to /);
    await expect(other.getByRole("heading", { level: 1 })).toHaveText(/^Connected to /);
    await sendText(other, page, "after coming back");
    await sendFile(page, other, "after.bin", 1_000_000);
  });
