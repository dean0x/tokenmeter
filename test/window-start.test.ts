import "./isolate.ts";

// Tests for the search of the last reset inside a limit window (src/window-start.ts).
// All readings are made up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { FIVE_HOUR_MS, HOUR_MS, WEEK_MS } from "../src/periods.ts";
import { type LimitReading, startAfterReset } from "../src/window-start.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();

const START = Date.parse("2026-11-02T00:00:00Z");
const MINUTE_MS = 60_000;

// One reading for each [time, percent] pair. The time counts in `unitMs` from the window start.
function readings(pairs: readonly (readonly [number, number])[], unitMs: number): LimitReading[] {
  return pairs.map(([time, usedPercent]) => ({ at: START + time * unitMs, usedPercent }));
}

function week(pairs: readonly (readonly [number, number])[]): LimitReading | null {
  return startAfterReset(readings(pairs, HOUR_MS), WEEK_MS);
}

function weekPoint(hours: number, usedPercent: number): LimitReading {
  return { at: START + hours * HOUR_MS, usedPercent };
}

test("a window with no drop counts from its start", () => {
  assert.equal(week([]), null);
  assert.equal(week([[10, 5]]), null);
  assert.equal(week([[10, 5], [40, 30], [90, 61]]), null);
});

test("a drop in the middle of the window is the new start", () => {
  assert.deepEqual(week([[10, 20], [70, 96], [76, 0], [90, 12], [120, 40]]), weekPoint(76, 0));
  assert.deepEqual(week([[10, 20], [70, 96], [76, 4], [90, 12]]), weekPoint(76, 4), "the first lower reading is not 0");
});

test("the start stays when the use climbs past the old level", () => {
  assert.deepEqual(week([[10, 20], [40, 60], [48, 0], [72, 20], [96, 40], [120, 60], [140, 75]]), weekPoint(48, 0));
});

test("a drop of one or two points is no reset", () => {
  assert.equal(week([[10, 20], [40, 60], [50, 59], [60, 58], [70, 60], [80, 59]]), null);
  assert.equal(week([[10, 20], [40, 60], [50, 58]]), null);
  assert.deepEqual(week([[10, 20], [40, 60], [50, 57]]), weekPoint(50, 57));
});

test("a gap in the readings gives the first reading after it", () => {
  assert.deepEqual(week([[10, 20], [40, 60], [100, 8], [130, 20]]), weekPoint(100, 8));
  assert.equal(week([[10, 20], [100, 60], [140, 80]]), null, "a gap with no drop");
});

test("the last of two drops is the start", () => {
  assert.deepEqual(week([[20, 50], [30, 2], [60, 35], [80, 1], [100, 15], [120, 30]]), weekPoint(80, 1));
  assert.deepEqual(week([[20, 50], [30, 2], [60, 35], [80, 1]]), weekPoint(80, 1));
});

test("the newest reading is the start when it is the first one after the drop", () => {
  assert.deepEqual(week([[10, 20], [70, 96], [76, 1]]), weekPoint(76, 1));
});

test("an old, lower reading that goes away is no reset", () => {
  // An idle session repeats 37 for a few minutes, or for one night.
  assert.equal(week([[10, 20], [60, 60], [62, 37], [62.1, 38], [62.2, 60], [64, 62]]), null);
  assert.equal(week([[10, 20], [60, 60], [62, 37], [72, 61], [80, 66]]), null);
  // It also comes back many times.
  const often = Array.from({ length: 20 }, (_, i): [number, number][] => [[60 + i * 3, 60 + i], [62 + i * 3, 37], [62.2 + i * 3, 60 + i]]).flat();
  assert.equal(week(often), null);
});

test("old, lower readings before a quiet night are no reset", () => {
  assert.equal(week([[10, 20], [60, 60], [62, 37], [62.3, 38], [72, 61], [80, 66]]), null);
});

test("a reset at a low percent is found when the use soon passes the old level", () => {
  assert.deepEqual(week([[70, 10], [71, 0], [72, 3], [73, 6], [74, 9], [75, 12], [90, 40], [100, 60]]), weekPoint(71, 0));
});

test("an old, lower reading before the reset is not the start", () => {
  for (const level of [60, 100]) {
    assert.deepEqual(week([[60, level], [62, 0], [62.2, level], [90, 0], [120, 30]]), weekPoint(90, 0), `level ${level}`);
  }
  assert.deepEqual(week([[60, 60], [62, 5], [62.2, 60], [100, 8], [130, 20]]), weekPoint(100, 8));
});

test("one lower reading before a gap is no proof, so the count stays at the window start", () => {
  assert.equal(week([[20, 10], [70, 30], [71, 0], [95, 35], [120, 60]]), null);
});

test("an old, higher reading after the reset does not move the start", () => {
  assert.deepEqual(week([
    [70, 98], [71, 0], [71.1, 97], [71.4, 1], [71.5, 96], [72, 3], [72.1, 97], [72.4, 5], [78, 12], [84, 20], [90, 30],
  ]), weekPoint(71, 0));
  assert.deepEqual(week([[70, 100], [80, 0], [90, 20], [100, 35], [100.1, 99], [100.4, 36], [110, 50]]), weekPoint(80, 0));
});

test("the five-hour window uses the same rules in its own time", () => {
  const fiveHours = (pairs: readonly (readonly [number, number])[]) => startAfterReset(readings(pairs, MINUTE_MS), FIVE_HOUR_MS);
  assert.deepEqual(fiveHours([[20, 30], [100, 80], [110, 0], [140, 20], [180, 40]]), { at: START + 110 * MINUTE_MS, usedPercent: 0 });
  assert.deepEqual(fiveHours([[20, 60], [40, 5], [70, 45], [90, 1], [120, 25]]), { at: START + 90 * MINUTE_MS, usedPercent: 1 });
  assert.equal(fiveHours([[20, 30], [100, 80], [110, 78], [140, 81]]), null);
  assert.equal(fiveHours([[20, 30], [100, 80], [102, 40], [103, 80], [140, 85]]), null);
});

test("the search does not depend on whole percents and does not change its input", () => {
  const input = Object.freeze(readings([[10, 20.5], [70, 96.25], [76, 0.5], [120, 40.75]], HOUR_MS).map((r) => Object.freeze(r)));
  assert.deepEqual(startAfterReset(input, WEEK_MS), weekPoint(76, 0.5));
});
