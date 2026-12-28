import "./isolate.ts";

// Tests for the last reset inside a limit window (src/window-start.ts).
// All readings are made up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { HOUR_MS } from "../src/periods.ts";
import { type LimitReading, type SavedReading, splitAtResets, startAfterReset } from "../src/window-start.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();

const START = Date.parse("2026-11-02T00:00:00Z");

// One reading for each [hours, percent]. A third value "old" marks one that is not fresh.
type Pair = readonly [hours: number, percent: number, old?: "old"];

function readings(pairs: readonly Pair[]): SavedReading[] {
  return pairs.map(([hours, usedPercent, old]) => ({ at: START + hours * HOUR_MS, usedPercent, ...(old === undefined ? { fresh: true } : {}) }));
}

function startOf(pairs: readonly Pair[]): LimitReading | null {
  return startAfterReset(readings(pairs));
}

function pointAt(hours: number, usedPercent: number): LimitReading {
  return { at: START + hours * HOUR_MS, usedPercent };
}

test("a window with no drop counts from its start", () => {
  assert.equal(startOf([]), null);
  assert.equal(startOf([[10, 5]]), null);
  assert.equal(startOf([[10, 5], [40, 30], [90, 61]]), null);
});

test("a drop in the middle of the window is the new start", () => {
  assert.deepEqual(startOf([[10, 20], [70, 96], [76, 0], [90, 12], [120, 40]]), pointAt(76, 0));
  assert.deepEqual(startOf([[10, 20], [70, 96], [76, 4]]), pointAt(76, 4), "the first lower reading is not 0");
  assert.deepEqual(startOf([[40, 60], [48, 0], [72, 20], [120, 60], [140, 75]]), pointAt(48, 0), "the use passes the old percent");
  assert.deepEqual(startOf([[70, 30], [71, 0], [71.5, 35]]), pointAt(71, 0), "one reading before the use passes the old percent");
});

test("a drop of one or two points is no reset", () => {
  assert.equal(startOf([[10, 20], [40, 60], [50, 59], [60, 58], [70, 60], [80, 59]]), null);
  assert.deepEqual(startOf([[10, 20], [40, 60], [50, 57]]), pointAt(50, 57));
});

test("the last of two drops is the start", () => {
  assert.deepEqual(startOf([[20, 50], [30, 2], [60, 35], [80, 1], [100, 15], [120, 30]]), pointAt(80, 1));
});

test("a reading that is not fresh is no reset and is not left out before one", () => {
  assert.equal(startOf([[10, 20], [60, 60], [61, 30, "old"], [62, 31, "old"], [63, 32, "old"], [65, 60]]), null);
  assert.equal(startOf([[10, 80, "old"], [60, 5]]), null, "the first fresh reading has nothing to compare with");
  assert.deepEqual(startOf([[60, 98], [61, 0], [62, 98, "old"], [63, 1]]), pointAt(61, 0));
});

test("the readings of a window split at each reset, without the old ones after it", () => {
  const parts = splitAtResets(readings([
    [10, 20, "old"], [40, 60], [40.2, 20, "old"], [48, 0], [48.1, 60, "old"], [52, 8], [60, 20], [80, 3], [90, 15],
  ]));
  assert.deepEqual(parts.map((part) => part.map((r) => [(r.at - START) / HOUR_MS, r.usedPercent])), [
    [[10, 20], [40, 60], [40.2, 20]], [[48, 0], [52, 8], [60, 20]], [[80, 3], [90, 15]],
  ]);
});
