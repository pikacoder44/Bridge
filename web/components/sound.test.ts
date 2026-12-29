import { afterEach, describe, expect, it, vi } from "vitest";
import { announce } from "./sound";

afterEach(() => vi.unstubAllGlobals());

/** A page of its own: the module keeps the choice between calls. */
async function page(storage: Partial<Storage>) {
  vi.resetModules();
  vi.stubGlobal("localStorage", storage);
  return import("./sound");
}

function memory(): Partial<Storage> {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  };
}

describe("sound preference", () => {
  it("is on in a fresh browser, and a choice survives a reload", async () => {
    const storage = memory();
    const first = await page(storage);
    expect(first.soundEnabled()).toBe(true);
    first.setSound(false);
    const second = await page(storage);
    expect(second.soundEnabled()).toBe(false);
    second.setSound(true);
    expect((await page(storage)).soundEnabled()).toBe(true);
  });

  it("can still be changed for this page when storage is blocked", async () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    const sound = await page({ getItem: blocked, setItem: blocked });
    expect(sound.soundEnabled()).toBe(true);
    sound.setSound(false);
    expect(sound.soundEnabled()).toBe(false);
  });

  it("listens for the first user action once, however many parts show it", async () => {
    const add = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal("window", { addEventListener: add, removeEventListener: remove });
    const sound = await page(memory());
    const stops = [sound.subscribeSound(() => {}), sound.subscribeSound(() => {})];
    expect(add).toHaveBeenCalledTimes(2); // pointerup and keydown
    stops[0]();
    expect(remove).not.toHaveBeenCalled();
    stops[1]();
    expect(remove).toHaveBeenCalledTimes(2);
  });
});

describe("announce", () => {
  it("is true once per request, however often the list is seen again", () => {
    const seen = new Set<string>();
    expect(announce(seen, [])).toBe(false);
    expect(announce(seen, ["a"])).toBe(true);
    expect(announce(seen, ["a"])).toBe(false);
    expect(announce(seen, ["a", "b"])).toBe(true);
    // One gone and nothing new.
    expect(announce(seen, ["b"])).toBe(false);
  });
});
