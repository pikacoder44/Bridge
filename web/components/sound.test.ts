import { describe, expect, it } from "vitest";
import { announce } from "./sound";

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
