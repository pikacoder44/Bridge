// Radar discovery and trusted devices (docs/DISCOVERY_AND_TRUST.md), against the real server.
// Every device is its own browser process with its own profile on disk, so that "close the browser
// and open it again" means what it says for localStorage and IndexedDB.
//   BRIDGE_E2E_WEBKIT_EXEC=/path  launcher for WebKit, see compat.spec.ts
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as playwright from "@playwright/test";
import {
  expect,
  test as base,
  type BrowserContextOptions,
  type Download,
  type Locator,
  type Page,
} from "@playwright/test";

type Engine = "chromium" | "firefox" | "webkit";

/** What a test sees of a device: its page and every signalling message that left or reached it. */
interface Device {
  page: Page;
  engine: Engine;
  name: string;
  sent: Record<string, unknown>[];
  received: Record<string, unknown>[];
  downloads: Download[];
  /** Closes the browser and starts it again on the same profile. */
  restart(): Promise<void>;
}

interface Options extends BrowserContextOptions {
  clock?: boolean;
}

/** Runs before the app. Records what Bridge does with its peer connections; changes nothing. */
function watchConnections() {
  // `certified`: whether each connection was made with the stored certificate.
  const rtc = {
    connections: [] as RTCPeerConnection[],
    certified: [] as boolean[],
    channels: [] as (RTCDataChannel & { muted?: boolean })[],
  };
  Object.assign(window, { rtc });
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Native {
    constructor(config?: RTCConfiguration) {
      super(config);
      rtc.connections.push(this);
      rtc.certified.push(!!config?.certificates?.length);
    }
    createDataChannel(label: string, options?: RTCDataChannelInit) {
      const channel = super.createDataChannel(label, options);
      rtc.channels.push(channel);
      return channel;
    }
  };
  // Holds back file frames from `holdFrom` on, so a transfer stops at a known place.
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: never) {
    if ((this as { muted?: boolean }).muted) return;
    const bytes = data as unknown;
    if (typeof bytes !== "string") {
      const view = new DataView(bytes as ArrayBuffer);
      const offset = view.getUint32(16) * 2 ** 32 + view.getUint32(20);
      if (offset >= ((window as { holdFrom?: number }).holdFrom ?? Infinity)) return;
    }
    send.call(this, data);
  };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: [unknown, IDBValidKey?]) {
    const counted = window as { blocks?: number };
    if (this.name === "blocks") counted.blocks = (counted.blocks ?? 0) + 1;
    return put.apply(this, args);
  };
}

// WebKit offers its real address only with this permission (compat.spec.ts explains).
const capture = `navigator.mediaDevices?.getUserMedia({ audio: true }).catch(() => {});`;

/** A name no other test uses: everyone on this server is on the same radar. */
const unique = (name: string) => `${name}-${randomBytes(3).toString("hex")}`;

type Open = (engine: Engine, name: string, options?: Options) => Promise<Device>;

const test = base.extend<{ open: Open }>({
  open: async ({ baseURL }, provide, info) => {
    const contexts: playwright.BrowserContext[] = [];
    const errors: string[] = [];
    await provide(async (engine, name, { clock, ...options } = {}) => {
      const profile = info.outputPath(
        `profile-${contexts.length}-${randomBytes(3).toString("hex")}`,
      );
      const device = { engine, name, sent: [], received: [], downloads: [] } as unknown as Device;
      let context: playwright.BrowserContext;
      const start = async () => {
        const executablePath = engine === "webkit" ? process.env.BRIDGE_E2E_WEBKIT_EXEC : undefined;
        const channel = engine === "chromium" ? process.env.BRIDGE_E2E_CHANNEL : undefined;
        context = await playwright[engine]
          .launchPersistentContext(profile, {
            executablePath,
            channel,
            baseURL,
            ignoreHTTPSErrors: true,
            ...options,
          })
          .catch((error) => {
            // CI installs every browser, so one that does not start there is a failure.
            if (!process.env.CI)
              test.skip(true, `${engine} cannot start here: ${error.message.slice(0, 300)}`);
            throw error;
          });
        contexts.push(context);
        await context.addInitScript(watchConnections);
        if (engine === "webkit") {
          await context.grantPermissions(["microphone"]);
          await context.addInitScript(capture);
        }
        if (clock) await context.clock.install();
        const page = context.pages()[0] ?? (await context.newPage());
        page.on("pageerror", (error) => errors.push(`${engine}: ${error.message}`));
        page.on("download", (download) => device.downloads.push(download));
        page.on("websocket", (socket) => {
          const keep = (list: Record<string, unknown>[]) => (frame: { payload: string | Buffer }) =>
            list.push(JSON.parse(String(frame.payload)));
          socket.on("framesent", keep(device.sent));
          socket.on("framereceived", keep(device.received));
        });
        device.page = page;
        await page.goto("/");
        await ready(page);
      };
      device.restart = async () => {
        await context.close();
        await start();
      };
      await start();
      await rename(device, name);
      return device;
    });
    for (const context of contexts) await context.close();
    expect(errors, "uncaught errors in the page").toEqual([]);
  },
});

// One file at a time: the radar is shared by everyone on the server, and rings are rate limited.
test.describe.configure({ mode: "default" });

const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole("button", { name, exact: typeof name === "string" });

/**
 * Waits for the app to start after a page load. The server sends "Device name" empty; the app fills
 * it in when it starts, and anything typed or clicked before that is lost. On a busy disk WebKit has
 * taken 8 s to get there, so this wait, and only this one, is longer than the default.
 */
async function ready(page: Page) {
  await expect(page.getByLabel("Device name"), "Bridge has started").toHaveValue(/./, {
    timeout: 20_000,
  });
}

async function rename({ page }: Device, name: string) {
  const field = page.getByLabel("Device name");
  await field.fill(name);
  await field.press("Enter");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("bridge.name"))).toBe(name);
}

const row = (d: Device, other: Device | string) =>
  d.page.getByTestId("device").filter({ hasText: typeof other === "string" ? other : other.name });
const trustSwitch = (d: Device, other: Device | string) =>
  row(d, other).getByRole("switch", { name: /^Always accept from this device/ });

async function createCode({ page }: Device) {
  await button(page, "Create a code").click();
  return (await page.getByTestId("code").textContent())!;
}

async function join(guest: Device, code: string) {
  await guest.page.getByLabel("Enter the code").fill(code);
  await button(guest.page, "Connect").click();
}

async function connected(a: Device, b: Device) {
  for (const [device, other] of [
    [a, b],
    [b, a],
  ])
    await expect(row(device, other).first()).toContainText(/Connected/);
}

async function pair(host: Device, guest: Device) {
  await join(guest, await createCode(host));
  await connected(host, guest);
}

async function leave(...devices: Device[]) {
  for (const { page } of devices) {
    // The other side may already have been put back to the start.
    const out = button(page, "Leave session");
    if (await out.isVisible()) await out.click();
    const again = button(page, "Pair again");
    await expect(button(page, "Create a code").or(again)).toBeVisible();
    if (await again.isVisible()) await again.click();
    await expect(button(page, "Create a code")).toBeVisible();
  }
}

/** With more than one other device, "Send to" must be chosen first. */
async function sendTo(from: Device, to: Device) {
  await row(from, to).getByRole("radio").check();
}

const noise = (size: number) => randomBytes(size);

const choose = (from: Device, name: string, buffer: Buffer) =>
  from.page
    .getByLabel("Files to send")
    .setInputFiles({ name, mimeType: "application/octet-stream", buffer });

async function arrived(to: Device, name: string, buffer: Buffer, timeout = 5_000) {
  const names = () => to.downloads.map((d) => d.suggestedFilename());
  await expect.poll(names, { timeout }).toContain(name);
  const download = to.downloads.find((d) => d.suggestedFilename() === name)!;
  expect((await readFile(await download.path())).equals(buffer), `${name} bytes`).toBe(true);
}

/** The file arrives although nobody on the receiving side touches anything. */
async function sendsUnasked(from: Device, to: Device, size = 2_000_000) {
  const name = `${unique("auto")}.bin`;
  const buffer = noise(size);
  await choose(from, name, buffer);
  await arrived(to, name, buffer);
  await expect(button(to.page, `Accept ${name}`)).toHaveCount(0);
  await expect(to.page.getByTestId("transfer").filter({ hasText: name })).toContainText(
    "Accepted automatically because this device is trusted.",
  );
  await expect(from.page.getByTestId("transfer").filter({ hasText: name })).toContainText(
    "delivered",
  );
}

/** The file waits for a click, and arrives after it. */
async function sendsWhenAccepted(from: Device, to: Device, size = 100_000) {
  const name = `${unique("asked")}.bin`;
  const buffer = noise(size);
  await choose(from, name, buffer);
  const accept = button(to.page, `Accept ${name}`);
  await expect(accept).toBeVisible();
  // An accepted file would be done well within this; a waiting one has not sent a byte.
  await to.page.waitForTimeout(1000);
  expect(to.downloads.map((d) => d.suggestedFilename())).not.toContain(name);
  await expect(accept).toBeVisible();
  await accept.click();
  await arrived(to, name, buffer);
}

async function textsArrive(from: Device, to: Device) {
  for (const body of [unique("hello"), `https://example.com/${unique("link")}`]) {
    await from.page.getByLabel("Text or link").fill(body);
    await button(from.page, "Send text").click();
    await expect(to.page.getByTestId("text").filter({ hasText: body })).toBeVisible();
    await expect(from.page.getByTestId("text").filter({ hasText: body })).toContainText(
      "Delivered",
    );
    if (body.startsWith("https"))
      await expect(to.page.getByRole("link", { name: body })).toBeVisible();
  }
}

async function safetyCode(d: Device, other: Device) {
  await row(d, other).getByText("Check that nobody is in between").click();
  return (await row(d, other).getByTestId("safety-code").textContent())!;
}

async function trust(d: Device, other: Device) {
  await trustSwitch(d, other).click();
  const dialog = d.page.getByRole("alertdialog");
  const code = (await dialog.getByTestId("trust-safety-code").textContent())!;
  await button(dialog, "Always accept").click();
  await expect(trustSwitch(d, other)).toBeChecked();
  return code;
}

async function openSettings({ page }: Device) {
  await button(page, "Settings").click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  return dialog;
}

const trustedList = (dialog: Locator) =>
  dialog.getByRole("region", { name: "Trusted devices" }).getByRole("listitem");

type Rtc = {
  connections: RTCPeerConnection[];
  certified: boolean[];
  channels: { muted?: boolean }[];
};

const link = ({ page }: Device) =>
  page.evaluate(() => {
    const { rtc } = window as unknown as { rtc: Rtc };
    const pc = rtc.connections.at(-1)!;
    // Between replacements the latest one may be closed, where Firefox throws on its description.
    const local = pc.signalingState === "closed" ? null : pc.localDescription;
    const sdp = local?.sdp ?? "";
    return {
      count: rtc.connections.length,
      certified: rtc.certified,
      offers: local?.type === "offer",
      open: pc.connectionState === "connected",
      closed: rtc.connections.slice(0, -1).every((old) => old.signalingState === "closed"),
      fingerprint: /a=fingerprint:(.+)/.exec(sdp)?.[1].trim(),
    };
  });

/** Nothing sent on the current channel arrives any more, though it still looks open. */
const mute = ({ page }: Device) =>
  page.evaluate(() => {
    (window as unknown as { rtc: Rtc }).rtc.channels.at(-1)!.muted = true;
  });

type From = "offerer" | "answerer" | "both";

/** Tells a page, or both, that the connection dropped, and waits for the one new connection. */
async function replace(a: Device, b: Device, from: From = "offerer") {
  const before = [await link(a), await link(b)];
  const targets = [a, b].filter(
    (_, i) => from === "both" || before[i].offers === (from === "offerer"),
  );
  await Promise.all(
    targets.map(({ page }) =>
      page.evaluate(() => {
        const pc = (window as unknown as { rtc: Rtc }).rtc.connections.at(-1)!;
        Object.defineProperty(pc, "connectionState", {
          configurable: true,
          get: () => "disconnected",
        });
        // Firefox does not run the handler for a dispatched event, so it is called.
        void pc.onconnectionstatechange!(new Event("connectionstatechange"));
      }),
    ),
  );
  // The offerer waits 5 s for a connection to heal, the answerer 10 s.
  await expect
    .poll(async () => (await Promise.all([a, b].map(link))).map((l) => [l.count, l.open]), {
      timeout: 20_000,
    })
    .toEqual(before.map((l) => [l.count + 1, true]));
  for (const [i, device] of [a, b].entries()) {
    const after = await link(device);
    expect(after.closed, "old connections are closed").toBe(true);
    expect(after.certified.at(-1), "made with the certificate").toBe(true);
    expect(after.fingerprint, "same certificate").toBe(before[i].fingerprint);
  }
  await connected(a, b);
}

// Trust, between engines. The first of each pair is the one that trusts.

const PAIRS: [Engine, Engine][] = [
  ["chromium", "chromium"],
  ["chromium", "firefox"],
  ["firefox", "chromium"],
  ["firefox", "firefox"],
  ["chromium", "webkit"],
  ["webkit", "chromium"],
  ["webkit", "firefox"],
];

for (const [a, b] of PAIRS)
  test(`${a} trusts ${b}: one way, through reload, new session and browser restart, until revoked`, async ({
    open,
  }) => {
    test.setTimeout(120_000);
    const truster = await open(a, unique("Truster"));
    const trusted = await open(b, unique("Trusted"));
    await pair(truster, trusted);

    // Untrusted: manual in both directions, texts and links as ever.
    await sendsWhenAccepted(trusted, truster);
    await sendsWhenAccepted(truster, trusted);
    await expect(trustSwitch(truster, trusted)).not.toBeChecked();

    const shown = await trust(truster, trusted);
    expect(shown).toBe(await safetyCode(trusted, truster));
    await expect(row(truster, trusted).getByText("Trusted", { exact: true })).toBeVisible();

    await sendsUnasked(trusted, truster, 6_000_000);
    await textsArrive(trusted, truster);
    // One way only.
    await expect(trustSwitch(trusted, truster)).not.toBeChecked();
    await sendsWhenAccepted(truster, trusted);
    // Nothing about trust is told to anyone.
    for (const d of [truster, trusted])
      expect(JSON.stringify([d.sent, d.received])).not.toMatch(
        /"trust(ed|edAt|edId)?":|bridge\.trusted/i,
      );

    // A reload, on both sides in turn: the session resumes and the identity is the stored one.
    for (const d of [truster, trusted]) {
      await d.page.reload();
      await ready(d.page);
      await connected(truster, trusted);
      await expect(trustSwitch(truster, trusted)).toBeChecked();
      await sendsUnasked(trusted, truster);
    }

    await leave(truster, trusted);
    await pair(truster, trusted);
    await expect(trustSwitch(truster, trusted)).toBeChecked();
    await sendsUnasked(trusted, truster);

    // Both browsers closed: the certificate has to come back from disk.
    await leave(truster, trusted);
    await truster.restart();
    await trusted.restart();
    await pair(truster, trusted);
    await expect(trustSwitch(truster, trusted)).toBeChecked();
    await sendsUnasked(trusted, truster);
    await expect(trustSwitch(trusted, truster)).not.toBeChecked();

    await trustSwitch(truster, trusted).click();
    await expect(trustSwitch(truster, trusted)).not.toBeChecked();
    await sendsWhenAccepted(trusted, truster);
    await textsArrive(trusted, truster);
    const settings = await openSettings(truster);
    await expect(trustedList(settings)).toHaveCount(0);
  });

// Apart from the above, so that a failing replacement does not hide what follows it.
for (const [a, b] of PAIRS)
  test(`${a} trusts ${b}: a replaced connection keeps the certificate, the trust and the link`, async ({
    open,
  }) => {
    const truster = await open(a, unique("Truster"));
    const trusted = await open(b, unique("Trusted"));
    await pair(truster, trusted);
    await trust(truster, trusted);
    await replace(truster, trusted);
    await expect(trustSwitch(truster, trusted)).toBeChecked();
    await sendsUnasked(trusted, truster);
    await textsArrive(truster, trusted);
    await textsArrive(trusted, truster);
  });

const REPLACED: [Engine, Engine][] = [
  ["chromium", "firefox"],
  ["firefox", "chromium"],
  ["chromium", "chromium"],
];

for (const [a, b] of REPLACED)
  test(`${a} and ${b}: replaced again and again, by either side or both, without a loop`, async ({
    open,
  }) => {
    test.setTimeout(180_000);
    const x = await open(a, unique("First"));
    const y = await open(b, unique("Second"));
    await pair(x, y);
    for (const from of ["offerer", "answerer", "both", "offerer", "both"] as From[]) {
      await replace(x, y, from);
      await textsArrive(x, y);
      await textsArrive(y, x);
    }
    // Longer than both grace periods: a late request or timer would show by now.
    const counts = async () => [(await link(x)).count, (await link(y)).count];
    await x.page.waitForTimeout(12_000);
    expect(await counts()).toEqual([6, 6]);
  });

for (const [a, b] of REPLACED)
  test(`${a} and ${b}: what was sent into a dead link arrives once on the new one`, async ({
    open,
  }) => {
    test.setTimeout(120_000);
    const receiver = await open(a, unique("Receiver"));
    const sender = await open(b, unique("Sender"));
    await pair(receiver, sender);

    // A text, and a file nobody has been asked about, both lost on the way.
    await mute(sender);
    await mute(receiver);
    const body = unique("lost");
    await sender.page.getByLabel("Text or link").fill(body);
    await button(sender.page, "Send text").click();
    const small = noise(100_000);
    await choose(sender, "asked.bin", small);
    await replace(receiver, sender, "both");
    const text = (d: Device) => d.page.getByTestId("text").filter({ hasText: body });
    await expect(text(sender)).toContainText("Delivered");
    await expect(text(receiver)).toHaveCount(1);
    // Still not accepted by anyone.
    const accept = button(receiver.page, "Accept asked.bin");
    await expect(accept).toBeVisible();
    expect(receiver.downloads).toHaveLength(0);
    await accept.click();
    await arrived(receiver, "asked.bin", small);

    // A file cut off halfway, which carries on by itself.
    const big = noise(20 * 1024 * 1024);
    await sender.page.evaluate("window.holdFrom = 5_500_000");
    await choose(sender, "big.bin", big);
    await button(receiver.page, "Accept big.bin").click();
    await expect
      .poll(() => receiver.page.evaluate("window.blocks"), { timeout: 30_000 })
      .toBeGreaterThanOrEqual(5);
    await mute(sender);
    await mute(receiver);
    await sender.page.evaluate("window.holdFrom = undefined");
    await replace(receiver, sender);
    // 15 MB still to move, which on a loaded machine has taken longer than the default.
    await arrived(receiver, "big.bin", big, 30_000);
    await expect(sender.page.getByTestId("transfer").filter({ hasText: "big.bin" })).toContainText(
      "delivered",
    );
    expect(receiver.downloads.map((d) => d.suggestedFilename())).toEqual(["asked.bin", "big.bin"]);
  });

test("revoking in Settings restores approval at once and survives a reload", async ({ open }) => {
  const truster = await open("chromium", unique("Truster"));
  const trusted = await open("chromium", unique("Trusted"));
  await pair(truster, trusted);
  await trust(truster, trusted);
  await sendsUnasked(trusted, truster);

  const settings = await openSettings(truster);
  await expect(trustedList(settings)).toContainText(trusted.name);
  await button(settings, new RegExp(`^Remove ${trusted.name} from trusted devices`)).click();
  await expect(trustedList(settings)).toHaveCount(0);
  await button(settings, "Close").click();
  await expect(trustSwitch(truster, trusted)).not.toBeChecked();
  await sendsWhenAccepted(trusted, truster);
  await truster.page.reload();
  await connected(truster, trusted);
  await expect(trustSwitch(truster, trusted)).not.toBeChecked();
  await sendsWhenAccepted(trusted, truster);
});

test("another device with the same name is not trusted", async ({ open }) => {
  const truster = await open("chromium", unique("Truster"));
  const name = unique("Twin");
  const first = await open("chromium", name);
  const second = await open("chromium", name);
  await pair(truster, first);
  await trust(truster, first);
  await button(truster.page, "Add device").click();
  await join(second, (await truster.page.getByTestId("code").textContent())!);

  const rows = truster.page.getByTestId("device");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText(/Connected/);
  await expect(rows.nth(0).getByRole("switch")).toBeChecked();
  await expect(rows.nth(1).getByRole("switch")).not.toBeChecked();
  // The other twin connected to `first` last, so it is selected there until chosen otherwise.
  await sendTo(first, truster);
  await sendsUnasked(first, truster);
  await expect(second.page.getByTestId("device").filter({ hasText: truster.name })).toContainText(
    /Connected/,
  );
  await sendTo(second, truster);
  await sendsWhenAccepted(second, truster);
});

test("a new identity behind a known member or name is asked again", async ({ open }) => {
  const truster = await open("chromium", unique("Truster"));
  const other = await open("chromium", unique("Trusted"));
  await pair(truster, other);
  await trust(truster, other);
  await sendsUnasked(other, truster);

  const forgetIdentity = () =>
    other.page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const request = indexedDB.deleteDatabase("bridge-identity");
          request.onsuccess = () => resolve();
          request.onerror = request.onblocked = () => reject(request.error);
        }),
    );

  // Same session, same member, same name, a different certificate.
  await forgetIdentity();
  await other.page.reload();
  await connected(truster, other);
  await expect(trustSwitch(truster, other)).not.toBeChecked();
  await sendsWhenAccepted(other, truster);
  await trust(truster, other);
  await sendsUnasked(other, truster);

  // A session the server does not know (as after it forgot this device), then a new pairing.
  await forgetIdentity();
  await other.page.evaluate(() => {
    for (const key of Object.keys(sessionStorage))
      sessionStorage.setItem(key, "A".repeat(sessionStorage.getItem(key)!.length));
  });
  await other.page.reload();
  await expect(button(other.page, "Create a code")).toBeVisible();
  await leave(truster);
  await pair(truster, other);
  await expect(trustSwitch(truster, other)).not.toBeChecked();
  await sendsWhenAccepted(other, truster);
});

test("clearing stored data removes trust and makes a new identity", async ({ open }) => {
  const a = await open("chromium", unique("Clearer"));
  const b = await open("chromium", unique("Other"));
  await pair(a, b);
  await trust(a, b);
  await trust(b, a);
  await sendsUnasked(b, a);
  await sendsUnasked(a, b);

  const settings = await openSettings(a);
  a.page.once("dialog", (dialog) => void dialog.accept());
  await button(settings, "Clear stored data").click();
  await expect(settings.getByText("Stored data cleared.")).toBeVisible();
  await expect(trustedList(settings)).toHaveCount(0);
  await button(settings, "Close").click();
  await expect(trustSwitch(a, b)).not.toBeChecked();
  await sendsWhenAccepted(b, a);

  await leave(a, b);
  await pair(a, b);
  await expect(trustSwitch(b, a)).not.toBeChecked();
  await sendsWhenAccepted(a, b);
});

for (const revoke of [false, true])
  test(`a half-received trusted file after a reload ${revoke ? "asks once trust is revoked" : "carries on unasked"}`, async ({
    open,
  }) => {
    const truster = await open("chromium", unique("Truster"));
    const sender = await open("chromium", unique("Sender"));
    await pair(truster, sender);
    await trust(truster, sender);

    // Larger than what may be unacknowledged, so the end is never sent.
    const buffer = noise(20 * 1024 * 1024);
    await sender.page.evaluate("window.holdFrom = 5_500_000");
    await choose(sender, "big.bin", buffer);
    await expect.poll(() => truster.page.evaluate("window.blocks")).toBe(5);
    await sender.page.evaluate("window.holdFrom = undefined");
    if (revoke) await trustSwitch(truster, sender).click();
    truster.page.on("dialog", (dialog) => void dialog.accept());
    await truster.page.reload();
    await connected(truster, sender);

    if (revoke) {
      const accept = button(truster.page, "Accept big.bin");
      await expect(accept).toBeVisible();
      await truster.page.waitForTimeout(1000);
      expect(truster.downloads).toHaveLength(0);
      await accept.click();
    }
    await arrived(truster, "big.bin", buffer);
  });

// Radar

const radarSwitch = (d: Device) => d.page.getByRole("switch", { name: "Visible on radar" });
const marker = (d: Device, other: Device) =>
  d.page.getByRole("button", { name: new RegExp(`^${other.name}, `) });
const status = (d: Device) => d.page.getByTestId("invitation-status");
const invitation = (d: Device) => d.page.getByRole("region", { name: "Invitation" });
const rings = (d: Device) => d.sent.filter((m) => m.type === "ring");
const ringings = (d: Device) => d.received.filter((m) => m.type === "ringing");

async function appear(...devices: Device[]) {
  for (const d of devices) {
    await radarSwitch(d).click();
    await expect(d.page.getByTestId("radar")).toBeVisible();
  }
}

async function invite(from: Device, to: Device) {
  await marker(from, to).click();
  await button(from.page, `Invite ${to.name}`).click();
}

test("only devices that chose to be visible are listed, and leave when they go", async ({
  open,
}) => {
  const viewer = await open("chromium", unique("Viewer"));
  const hidden = await open("chromium", unique("Hidden"));
  const shown = await open("firefox", unique("Shown"));
  await expect(radarSwitch(hidden)).not.toBeChecked();
  await appear(viewer, shown);

  await expect(marker(viewer, shown)).toHaveAccessibleName(`${shown.name}, computer, available`);
  await expect(marker(shown, viewer)).toBeVisible();
  await expect(marker(viewer, hidden)).toHaveCount(0);
  // What reached the browser, not only what it drew.
  expect(JSON.stringify(viewer.received)).not.toContain(hidden.name);
  expect(hidden.sent).toEqual([]);

  await radarSwitch(shown).click();
  await expect(marker(viewer, shown)).toHaveCount(0);
  await radarSwitch(shown).click();
  await expect(marker(viewer, shown)).toBeVisible();
  await shown.page.close();
  await expect(marker(viewer, shown)).toHaveCount(0);
});

test("an invitation from the radar is sent once, accepted, and connects", async ({ open }) => {
  const from = await open("chromium", unique("Inviter"));
  const to = await open("firefox", unique("Invited"));
  const third = await open("chromium", unique("Third"));
  await appear(from, to, third);
  await invite(from, to);

  await expect(status(from)).toHaveAttribute("data-state", "pending");
  await expect(invitation(to)).toContainText(`${from.name} (computer) wants to connect.`);
  await expect(marker(from, to)).toHaveAttribute("data-state", "pending");
  // Neither the same device nor another can be invited meanwhile.
  await marker(from, to).click();
  await expect(button(from.page, `Invite ${to.name}`)).toBeDisabled();
  await marker(from, third).click();
  await expect(button(from.page, `Invite ${third.name}`)).toBeDisabled();
  await button(from.page, `Invite ${third.name}`).click({ force: true });
  expect(rings(from)).toHaveLength(1);
  expect(ringings(to)).toHaveLength(1);
  const ringing = ringings(to)[0] as { code: string; from: { name: string } };
  expect(ringing.from.name).toBe(from.name);
  expect(ringing.code).toBe(rings(from)[0].code);
  expect(ringings(third)).toHaveLength(0);
  // Being invited connects nothing.
  await expect(to.page.getByTestId("device")).toHaveCount(0);

  await button(to.page, `Accept invitation from ${from.name}`).click();
  await connected(from, to);
  await expect(status(from)).toHaveAttribute("data-state", "accepted");
  await expect(marker(from, to)).toHaveCount(0); // In the session now: see the device list.
  await expect(marker(third, from)).toHaveCount(0);
  await expect(marker(third, to)).toHaveCount(0);
  await sendsWhenAccepted(to, from);
});

test("a busy device fails the invitation, and a declined one says so", async ({ open }) => {
  const from = await open("chromium", unique("Inviter"));
  const to = await open("chromium", unique("Invited"));
  const late = await open("chromium", unique("Late"));
  await appear(from, to, late);
  await invite(from, to);
  await expect(invitation(to)).toBeVisible();

  await invite(late, to);
  await expect(status(late)).toHaveAttribute("data-state", "failed");
  await expect(status(late)).toContainText("answering another invitation");

  await button(to.page, `Decline invitation from ${from.name}`).click();
  await expect(status(from)).toHaveAttribute("data-state", "declined");
  await expect(status(from)).toContainText(`${to.name} declined the invitation.`);
  await expect(invitation(to)).toHaveCount(0);
  // The code the other device saw is replaced.
  const seen = (ringings(to)[0] as { code: string }).code;
  await expect
    .poll(async () => (await from.page.getByTestId("code").textContent())!.replace("-", ""))
    .not.toBe(seen);
  await button(from.page, "Dismiss invitation status").click();
  await expect(status(from)).toHaveCount(0);
});

test("an unanswered invitation expires on both sides", async ({ open }) => {
  const from = await open("chromium", unique("Inviter"), { clock: true });
  const to = await open("chromium", unique("Invited"), { clock: true });
  await appear(from, to);
  await invite(from, to);
  await expect(status(from)).toHaveAttribute("data-state", "pending");
  await expect(invitation(to)).toBeVisible();
  await from.page.clock.fastForward(61_000);
  await to.page.clock.fastForward(61_000);
  await expect(status(from)).toHaveAttribute("data-state", "expired");
  await expect(invitation(to)).toHaveCount(0);
});

test("the invited device leaving fails the invitation", async ({ open }) => {
  const from = await open("chromium", unique("Inviter"));
  const to = await open("chromium", unique("Invited"));
  await appear(from, to);
  await invite(from, to);
  await expect(invitation(to)).toBeVisible();
  await to.page.close();
  await expect(status(from)).toHaveAttribute("data-state", "failed");
  await expect(status(from)).toContainText("no longer on the radar");
});

// Layout and motion. These two checks are copies of the ones in compat.spec.ts.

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

async function fits({ page }: Device, state: string) {
  expect.soft(await overflowing(page), `${state}: overflow`).toEqual([]);
  expect.soft(await smallTargets(page), `${state}: small targets`).toEqual([]);
}

// 37 characters without a space is within the 40 a name may have.
for (const engine of ["chromium", "webkit"] as Engine[])
  for (const [length, size] of [
    [8, "short"],
    [30, "long"],
  ] as const)
    test(`${engine}: radar, invitation and trust controls fit 320 px, ${size} names`, async ({
      open,
    }) => {
      test.setTimeout(60_000);
      const narrow = { viewport: { width: 320, height: 640 }, hasTouch: true };
      const phone = await open(engine, unique("W".repeat(length)), narrow);
      const other = await open("chromium", unique("M".repeat(length)), narrow);
      await fits(phone, "radar off");
      await appear(phone, other);
      await expect(marker(phone, other)).toBeVisible();
      await fits(phone, "a device listed");
      await marker(phone, other).click();
      await fits(phone, "a device chosen");
      await button(phone.page, `Invite ${other.name}`).click();
      await expect(invitation(other)).toBeVisible();
      await expect(status(phone)).toHaveAttribute("data-state", "pending");
      await fits(phone, "invitation pending");
      await fits(other, "invitation card");
      await button(other.page, `Accept invitation from ${phone.name}`).click();
      await connected(phone, other);
      await fits(phone, "connected, with a trust switch");
      await trustSwitch(phone, other).click();
      await expect(phone.page.getByRole("alertdialog")).toBeVisible();
      await fits(phone, "trust dialog");
      await button(phone.page.getByRole("alertdialog"), "Always accept").click();
      await button(phone.page, "Add device").click();
      await expect(phone.page.getByTestId("radar")).toBeVisible();
      await fits(phone, "radar inside a session");
      const settings = await openSettings(phone);
      await expect(trustedList(settings)).toHaveCount(1);
      await fits(phone, "trusted list in Settings");
    });

test("reduced motion stops the sweep and the arrivals", async ({ open }) => {
  const still = await open("chromium", unique("Still"), { reducedMotion: "reduce" });
  const moving = await open("chromium", unique("Moving"), { reducedMotion: "no-preference" });
  await appear(still, moving);
  await expect(marker(still, moving)).toBeVisible();
  await expect(marker(moving, still)).toBeVisible();
  const running = (d: Device) =>
    d.page
      .getByTestId("radar")
      .evaluate(
        (radar) =>
          radar.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length,
      );
  // The check must be able to fail.
  await expect(moving.page.locator(".radar-sweep")).toBeVisible();
  expect(await running(moving)).toBeGreaterThan(0);
  await expect(still.page.locator(".radar-sweep")).toBeHidden();
  expect(await running(still)).toBe(0);
});
