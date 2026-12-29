import { describe, expect, it } from "vitest";
import { placeMarkers, SLOTS, slotPosition } from "./radar-layout";

const ids = Array.from({ length: SLOTS }, (_, i) => `device-${i}`);

describe("radar markers", () => {
  it("never moves a device while others come and go", () => {
    const first = placeMarkers({}, ids.slice(0, 3));
    const more = placeMarkers(first, ids.slice(0, 5));
    const fewer = placeMarkers(more, ids.slice(1, 5));
    for (const id of ids.slice(1, 3)) expect(fewer[id]).toBe(first[id]);
    expect(placeMarkers(fewer, ids.slice(1, 5))).toBe(fewer);
  });

  it("gives eight devices separate places and no place to a ninth", () => {
    const placed = placeMarkers({}, [...ids, "ninth"]);
    expect(new Set(Object.values(placed)).size).toBe(SLOTS);
    expect(placed.ninth).toBeUndefined();
  });

  it("keeps markers clear of each other and inside the smallest radar that shows them", () => {
    // 384px wide (the container breakpoint), markers 88 by 74.
    const at = ids.map((_, i) => slotPosition(i)).map(({ x, y }) => [x * 3.84, y * 3.84]);
    for (const [i, [x, y]] of at.entries()) {
      expect(Math.min(x - 44, 384 - x - 44, y - 37, 384 - y - 37)).toBeGreaterThanOrEqual(0);
      for (const [otherX, otherY] of at.slice(i + 1))
        expect(Math.abs(x - otherX) >= 88 || Math.abs(y - otherY) >= 74).toBe(true);
    }
  });
});
