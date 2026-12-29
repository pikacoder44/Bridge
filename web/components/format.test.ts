import { expect, test } from "vitest";
import { formatBytes, formatDuration, label, numberDevices, rateOf } from "./format";

test("speed is shown only once measured", () => {
  expect(rateOf([])).toBeUndefined();
  expect(
    rateOf([
      [0, 0],
      [500, 10],
    ]),
  ).toBeUndefined();
  expect(
    rateOf([
      [0, 5],
      [2000, 5],
    ]),
  ).toBeUndefined();
  expect(
    rateOf([
      [0, 0],
      [2000, 4000],
    ]),
  ).toBe(2000);
  expect(formatBytes(1_500_000)).toBe("1.5 MB");
  expect(formatDuration(90)).toBe("2 min");
});

test("devices with one name keep distinct numbers", () => {
  const a = { id: "a", name: "Chrome" };
  const b = { id: "b", name: "Chrome" };
  const seen = numberDevices({}, [a, b]);
  expect([label(seen.a), label(seen.b)]).toEqual(["Chrome", "Chrome (2)"]);
  expect(numberDevices(seen, [b])).toBe(seen);
});
