import { expect, it } from "vitest";
import { formatUsual, isUnusual, usualRange } from "@/lib/usual-range";

it("uses nearest ranks among finite samples without sorting the input", () => {
  const days = Array.from({ length: 20 }, (_, i) => 20 - i);
  expect(usualRange(days)).toEqual({ low: 3, high: 17 });
  expect(days[0]).toBe(20);
  expect(usualRange([...days.slice(7), NaN, Infinity, -Infinity])).toBeUndefined();
  expect(usualRange([...days.slice(6), NaN, Infinity])).toEqual({ low: 3, high: 12 });
  expect(usualRange([8, 0, 7], { low: 0, high: 1, minSamples: 3 })).toEqual({ low: 0, high: 8 });
});

it("flags only finite observations outside the band and formats both endpoints", () => {
  const range = { low: 6, high: 14 };
  expect([5, 6, 14, 15, NaN, Infinity].map(n => isUnusual(n, range))).toEqual([true, false, false, true, false, false]);
  expect(isUnusual(20, undefined)).toBe(false);
  expect(formatUsual(range, String)).toBe("usually 6–14");
  expect(formatUsual(range, n => "$" + n)).toBe("usually $6–$14");
});
