import "./isolate.ts";

// Tests for the search of the last reset inside a limit window (src/window-start.ts).
// All readings are made up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { FIVE_HOUR_MS, HOUR_MS, WEEK_MS } from "../src/periods.ts";
import { type LimitReading, isOldReading, splitAtResets, startAfterReset } from "../src/window-start.ts";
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

test("the readings of a window split at each reset, without the old ones", () => {
  const parts = (pairs: readonly (readonly [number, number])[]) =>
    splitAtResets(readings(pairs, HOUR_MS), WEEK_MS).map((part) => part.map((r) => [(r.at - START) / HOUR_MS, r.usedPercent]));
  assert.deepEqual(parts([]), []);
  assert.deepEqual(parts([[10, 20], [40, 60], [40.2, 20], [41, 61]]), [[[10, 20], [40, 60], [41, 61]]]);
  assert.deepEqual(
    parts([[10, 20], [40, 60], [48, 0], [48.1, 60], [48.15, 1], [52, 8], [60, 20], [80, 3], [90, 15]]),
    [[[10, 20], [40, 60]], [[48, 0], [48.15, 1], [52, 8], [60, 20]], [[80, 3], [90, 15]]],
  );
});

// The readings of a real reset at hour 71, with the first rise after it.
const RESET_WEEK = [[40, 50], [70, 98], [71, 0], [71.1, 1]] as const;

function isOld(pairs: readonly (readonly [number, number])[], next: readonly [number, number]): boolean {
  return isOldReading(readings(pairs, HOUR_MS), weekPoint(...next), WEEK_MS);
}

test("a percent from before the reset is old, a small rise and a new highest percent are not", () => {
  for (const percent of [98, 97, 92, 50, 20]) assert.equal(isOld(RESET_WEEK, [71.2, percent]), true, `${percent}`);
  for (const percent of [1, 2, 3, 99]) assert.equal(isOld(RESET_WEEK, [71.2, percent]), false, `${percent}`);
  assert.equal(isOld([[40, 50]], [40.1, 90]), false, "no reset");
  assert.equal(isOld([], [41, 90]), false, "no reading");
});

test("a higher percent is real use as far as the time since the last change allows", () => {
  // 100 points need 3 percent of the window: 5.04 hours of a week.
  const later = [...RESET_WEEK, [80, 2]] as const;
  assert.equal(isOld(later, [81, 23]), true);
  assert.equal(isOld(later, [81, 21]), false);
  assert.equal(isOld(later, [84, 97]), true);
  assert.equal(isOld(later, [85, 97]), false);
  assert.equal(isOld([...later, [83, 2], [84.9, 2]], [85, 97]), false, "repeats of the last percent do not matter");
});

test("without a small rise after the drop, the percent before it is not old", () => {
  const lower = [[40, 50], [70, 60], [71, 5]] as const;
  assert.equal(isOld(lower, [71.1, 60]), false);
  assert.equal(isOld(lower, [71.1, 58]), false);
  assert.equal(isOld(lower, [71.1, 40]), true, "a percent below the last one is old in each case");
  assert.equal(isOld([...lower, [71.3, 5]], [71.4, 60]), false, "an idle session can repeat its percent");
  assert.equal(isOld([...lower, [71.001, 6]], [71.4, 60]), false, "two idle sessions that wake up together");
  assert.equal(isOld([...lower, [71.1, 6]], [71.4, 60]), true, "a real rise");
  const second = [...RESET_WEEK, [76, 10], [82, 20], [90, 30], [91, 2]] as const;
  assert.equal(isOld(second, [91.1, 60]), true, "higher than the last one");
  assert.equal(isOld(second, [91.1, 31]), false);
});

test("a lower percent that is too high for the time since the peak is no reset", () => {
  assert.equal(isOld([[40, 40], [70, 60], [70.2, 40], [70.3, 41]], [70.4, 60]), false);
});
