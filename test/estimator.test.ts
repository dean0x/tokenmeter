import "./isolate.ts";

// Tests for the pure estimator: one-signal and two-signal fits, the candidate
// selector, the ranges from signed walk errors, the lines of the estimate
// log and the self-check, and the queue sum. TP-8 to TP-16, TP-19, TP-23, TP-27,
// TP-28, TP-32 to TP-40, TP-43, TP-47, TP-50 to TP-52, TP-63 to TP-66 and TP-68.
//
// The 30-task fixture is a copy of a study data set. The test never reads the
// study folder. Tasks are labelled T01 to T30 in file order.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CALIBRATION_LABEL, type Calibration, NOT_READY_LABEL } from "../src/analysis.ts";
import {
  BASIS_ALL,
  BASIS_NONE,
  BASIS_SPENT,
  BASIS_TYPE,
  MODEL_BASIS_NAMES,
  SYNC_MAX_OPEN_ITEMS,
  TASK_FREEZE_DELAY_MS,
  isFeatureName,
  percentile,
  utcMonthOf,
} from "../src/core.ts";
import {
  type Candidate,
  type EstimateItem,
  type EstimateLogLine,
  type EstimateTask,
  type FinishedTask,
  type NoBasisLogLine,
  type QueueSum,
  type RangedLogLine,
  type ScoredPair,
  type SelfCheck,
  type SignalEstimate,
  type StageCheck,
  type WindowSpan,
  ESTIMATOR_VERSION,
  MAX_PROJECTS,
  MIN_ERRORS,
  MIN_FEATURE_ERRORS,
  QUEUE_DRAWS,
  QUEUE_SEED,
  REPO_OFFSET_LIMIT,
  SELF_CHECK_TASKS,
  WALK_TARGETS,
  checkOf,
  estimateFromSignals,
  fitAll,
  fitLine,
  fitPlane,
  hitRateBand,
  keepTime,
  medianOf,
  newLogLines,
  nextQueueState,
  pctOfWeek,
  projectCounts,
  projectFits,
  projectFitsOf,
  projectOf,
  queueCosts,
  queueSum,
  rangeShifts,
  repoOffsets,
  scoreCandidates,
  scoreRatio,
  selfCheck,
  settledLines,
  similarCosts,
  walkForward,
  weightedPoint,
} from "../src/estimator.ts";
import { costOf, flatTotals } from "../src/prices.ts";

test("TP-101: the own project tag takes precedence over the own repo tag", () => {
  assert.equal(projectOf({ project: "alpha" }), "alpha");
  assert.equal(projectOf({ repo: "beta" }), "beta");
  assert.equal(projectOf({ project: "alpha", repo: "beta" }), "alpha");
  assert.equal(projectOf({}), null);
});

test("TP-102: project tags use own entries and keep member names as values", () => {
  const inherited: Record<string, string> = {};
  Object.setPrototypeOf(inherited, { project: "alpha", repo: "beta" });
  assert.equal(projectOf({ project: "__proto__" }), "__proto__");
  assert.equal(projectOf({ project: "constructor" }), "constructor");
  assert.equal(projectOf({ repo: "toString" }), "toString");
  assert.equal(projectOf(inherited), null);
  const ownRepo = Object.setPrototypeOf({ repo: "gamma" }, { project: "alpha" });
  assert.equal(projectOf(ownRepo), "gamma");
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Weighted tokens for 1 percent of the week. It is small, so the floor of the
// fits (0.1 percent of the week, 1 token here) sits under every cost of the tests
// that are not about the floor.
const PER_PCT = 10;

// The week of the tests that are about the floor: 1 percent is 1,000,000 weighted
// tokens, so the floor is 100,000.
const WEEK_PER_PCT = 1_000_000;
const FLOOR = WEEK_PER_PCT * 0.1;

function ready(perPctWeighted: number): Calibration {
  return { ready: true, perPctWeighted, confidence: "medium", intervals: 3, label: CALIBRATION_LABEL };
}

const CAL = { claude: ready(PER_PCT), codex: ready(PER_PCT) };
const WEEK_CAL = { claude: ready(WEEK_PER_PCT), codex: ready(WEEK_PER_PCT) };

// A deterministic source of numbers from 0 up to 1.
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  assert.ok(value !== undefined, `no element at ${index}`);
  return value;
}

// A finished task on claude, from its five token columns.
function taskFrom(columns: readonly number[], type: string | null, features: Record<string, number> = {}): EstimateTask {
  return {
    tags: type === null ? {} : { type },
    features,
    totals: { claude: flatTotals(columns), codex: flatTotals([0, 0, 0, 0, 0]) },
  };
}

// A finished task whose weighted tokens are `weighted` and whose raw tokens are the same.
function task(weighted: number, type: string | null, features: Record<string, number> = {}): EstimateTask {
  return taskFrom([weighted, 0, 0, 0, 0], type, features);
}

function timed(entry: EstimateTask, startMs: number, endMs: number): EstimateTask & { start: number; end: number } {
  return { ...entry, start: startMs, end: endMs };
}

const WALK_START = Date.UTC(2026, 0, 1);
const HOUR = TASK_FREEZE_DELAY_MS;

function byTime(entry: EstimateTask, index: number) {
  const start = WALK_START + index * 2 * HOUR;
  return timed(entry, start, start + HOUR / 2);
}

function errorsFor(history: readonly EstimateTask[], model: Candidate["model"] = { kind: "all" }, floor = 0) {
  const { fitted } = fitAll(history, "claude", floor);
  const candidate = candidateOf(fitted.map((fit) => fit.candidate), model);
  assert.ok(candidate, `no candidate for ${JSON.stringify(model)}`);
  return walkForward(history, "claude", floor, fitted).pools.get(candidate) ?? [];
}

function item(key: string, type: string | null, features: Record<string, number> = {}, spent?: number): EstimateItem {
  return { key, tags: type === null ? {} : { type }, features, ...(spent === undefined ? {} : { spent }) };
}

function only(estimates: readonly SignalEstimate[]): SignalEstimate {
  assert.equal(estimates.length, 1);
  return at(estimates, 0);
}

function ranged(estimate: SignalEstimate): Extract<SignalEstimate, { basis: "similar" | "wide" }> {
  assert.ok(estimate.basis !== "none", "a basis was expected");
  return estimate;
}

function withoutGuide(estimate: SignalEstimate): SignalEstimate {
  if (estimate.basis === "none") return estimate;
  const { guidePct: _guidePct, ...range } = estimate;
  return range;
}

function close(actual: number, expected: number, tolerance = 1e-9): void {
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(Math.abs(actual - expected) <= tolerance * scale, `${actual} is not close to ${expected}`);
}

function candidateOf(candidates: readonly Candidate[], model: Candidate["model"]): Candidate | undefined {
  return candidates.find((c) => JSON.stringify(c.model) === JSON.stringify(model));
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length % 2 === 1 ? at(sorted, (sorted.length - 1) / 2) : (at(sorted, middle - 1) + at(sorted, middle)) / 2;
}

test("the selection median matches the sorted median and leaves its input unchanged", () => {
  const random = lcg(48);
  const check = (values: readonly number[]) => {
    const before = [...values];
    const sorted = Array.from(Float64Array.from(values).sort());
    assert.equal(medianOf(values), percentile(sorted, 0.5), `length ${values.length}`);
    assert.deepEqual(values, before);
  };
  for (let size = 1; size <= 200; size += 1) {
    const values = Array.from({ length: size }, () => (random() - 0.6) * 1000);
    const ordered = [...values].sort((a, b) => a - b);
    check(values);
    check(ordered);
    check([...ordered].reverse());
    check(values.map((value) => Math.floor(value / 200)));
    check(values.map(() => 3));
  }
  check([]);
  check([...Array<number>(40).fill(-0), ...Array<number>(40).fill(0)]);
  check([...Array<number>(40).fill(1), ...Array<number>(40).fill(Number.POSITIVE_INFINITY)]);
  check([...Array<number>(39).fill(1), ...Array<number>(41).fill(Number.NaN)]);
});

// Tasks whose cost follows a feature: log(cost) = 3 + 0.9 log(1 + size) + noise.
function sizeTasks(count: number, seed: number, name = "size"): EstimateTask[] {
  const rand = lcg(seed);
  return Array.from({ length: count }, (_, i) => {
    const z = 2 + 7 * rand();
    return task(Math.exp(3 + 0.9 * z + 0.5 * (rand() - 0.5)), `t${i % 3}`, { [name]: Math.expm1(z) });
  });
}

// Tasks with no feature and a cost that has nothing to do with the type.
function plainTasks(count: number, seed: number): EstimateTask[] {
  const rand = lcg(seed);
  return Array.from({ length: count }, (_, i) => task(Math.exp(5 + 3 * rand()), `t${i % 3}`));
}

// Tasks with two features: log(cost) = 1 + w1 z1 + w2 z2 + noise.
function pairTasks(count: number, seed: number, w1: number, w2: number, noise: number): EstimateTask[] {
  const rand = lcg(seed);
  return Array.from({ length: count }, (_, i) => {
    const z1 = 3 + 6 * rand();
    const z2 = 3 + 6 * rand();
    const y = 1 + w1 * z1 + w2 * z2 + noise * (rand() - 0.5);
    return task(Math.exp(y), `t${i % 3}`, { f1: Math.expm1(z1), f2: Math.expm1(z2) });
  });
}

// ---------------------------------------------------------------------------
// Walk-forward error pools
// ---------------------------------------------------------------------------

test("TP-4: the prefix includes only tasks past the freeze delay", () => {
  const prefix = [10, 20, 40].map((cost) => timed(task(cost, null), WALK_START, WALK_START));
  const start = WALK_START + HOUR;
  const target = timed(task(80, null), start, start);
  const near = timed(task(900, null), WALK_START, WALK_START + 1);
  const future = timed(task(2000, null), start + 1, start + 1);
  const errors = errorsFor([future, ...prefix, near, target]);
  assert.equal(errors.length, 2);
  close(at(errors, 0), Math.log(80) - Math.log(20));
  close(at(errors, 1), Math.log(2000) - (Math.log(20) + Math.log(40)) / 2);
});

test("walk errors keep the project of each scored target in the same order", () => {
  const history = [10, 20, 40, 80, 0, 160, 320].map((cost, i) => byTime(task(cost, null), i));
  const tags = new Map([[3, { project: "alpha", repo: "beta" }], [5, { repo: "beta" }]]);
  const taggedHistory = history.map((entry, i) => ({ ...entry, tags: tags.get(i) ?? {} }));
  const { fitted } = fitAll(taggedHistory, "claude", 0);
  const { candidate } = at(fitted, 0);
  const walk = walkForward(taggedHistory, "claude", 0, fitted);
  const errors = walk.pools.get(candidate) ?? [];
  assert.equal(errors.length, 3);
  groupWalkErrors(history.filter((_, i) => i !== 4)).forEach((error, i) => close(at(errors, i), error));
  assert.deepEqual(walk.projects.get(candidate), ["alpha", "beta", null]);
});

test("TP-5: a cost below the fit floor is no target and no prefix member", () => {
  const history = [10, 20, 40, 2, 80].map((cost, i) => byTime(task(cost, null), i));
  const errors = errorsFor(history, { kind: "all" }, 10);
  assert.equal(errors.length, 1);
  close(at(errors, 0), Math.log(80) - Math.log(20));
  assert.equal(errorsFor(history).length, 2, "the control: with no floor the low cost is a target");
});

test("TP-6: walk errors keep the direction of the change in cost", () => {
  for (const direction of [1, -1]) {
    const history = Array.from({ length: 25 }, (_, i) => byTime(task(Math.exp(direction * i / 4), null), i));
    const errors = errorsFor(history);
    assert.equal(errors.length, 22);
    assert.ok(rangeShifts([...errors].sort((a, b) => a - b)).low * direction > 0);
  }
});

test("TP-7: only the newest 100 targets by start, end, and input order give errors", () => {
  const prefix = [10, 20, 40].map((cost, i) => byTime(task(cost, null), i));
  const start = WALK_START + 8 * HOUR;
  const targets = Array.from({ length: 4997 }, (_, i) => timed(task(100 + i, null), start, start + i % 2));
  const errors = errorsFor([at(targets, 0), ...prefix, ...targets.slice(1)]);
  assert.equal(errors.length, 100);
  const expected = targets.filter((entry) => entry.end > start).slice(-100);
  expected.forEach((entry, i) => close(at(errors, i), Math.log(entry.totals.claude.weighted) - Math.log(20)));
});

test("the walk of a type equals the walk over a history that holds only that type", () => {
  const random = lcg(48);
  const history = Array.from({ length: 400 }, (_, i) =>
    tagged(byTime(task(1 + Math.floor(50 * random()), `t${Math.floor(4 * random())}`), Math.floor(i / 2)), `alpha-${i % 3}`));
  const { fitted } = fitAll(history, "claude", 0);
  for (const type of ["t0", "t1", "t2", "t3"]) {
    const fit = fitted.find(({ candidate: { model } }) => model.kind === "type" && model.type === type);
    assert.ok(fit);
    const walk = walkForward(history, "claude", 0, [fit]);
    assert.ok((walk.pools.get(fit.candidate)?.length ?? 0) > MIN_ERRORS);
    assert.deepEqual(walk, walkForward(history.filter(({ tags }) => tags["type"] === type), "claude", 0, [fit]));
  }
});

test("TP-10: incomplete, reversed, and non-finite times do not join the walk", () => {
  const bare = task(1000, null);
  const history = [10, 20, 40].map((cost, i) => byTime(task(cost, null), i));
  const mixed = [
    ...history, byTime(task(80, null), 5), { ...bare, start: WALK_START }, { ...bare, end: WALK_START },
    timed(bare, WALK_START + 1, WALK_START), timed(bare, -Infinity, WALK_START), timed(bare, WALK_START, NaN),
  ];
  const errors = errorsFor(mixed);
  assert.equal(errors.length, 1);
  close(at(errors, 0), Math.log(80) - Math.log(20));
});

test("TP-12: zero and non-finite costs give no error or non-finite range", () => {
  const history = [10, 0, 20, Infinity, NaN, 40, 80].map((cost, i) => byTime(task(cost, null), i));
  const errors = errorsFor(history);
  assert.equal(errors.length, 1);
  close(at(errors, 0), Math.log(80) - Math.log(20));
  assert.ok(ladderOf(ranged(only(estimateFromSignals([item("next", null)], history, CAL)))).every(Number.isFinite));
});

test("TP-14: a type named __proto__ has its own pool, even in project constructor", () => {
  const history = [10, 20, 40, 80, 500, 1000, 2000, 4000].map((cost, i) => {
    const entry = byTime(tagged(task(cost, i < 4 ? "__proto__" : "other"), "constructor"), i);
    if (i !== 7) return entry;
    const tags: Record<string, string> = { project: "constructor" };
    Object.setPrototypeOf(tags, { type: "__proto__" });
    return { ...entry, tags };
  });
  const { projectGroups } = fitAll(history, "claude", 0);
  assert.equal(projectGroups.fit.get("constructor")?.length, history.length);
  const errors = errorsFor(history, { kind: "type", type: "__proto__" });
  assert.equal(errors.length, 1);
  close(at(errors, 0), Math.log(80) - Math.log(20));
  assert.equal(errorsFor(history).length, 5);
});

test("TP-64: a line needs unequal feature values in its prefix", () => {
  const prefix = Array.from({ length: 8 }, (_, i) => byTime(task(20 + i, null, { size: 17 }), i));
  const history = [...prefix, byTime(task(80, null, { size: 40 }), 8), byTime(task(160, null, { size: 80 }), 9), ...sizeTasks(25, 11)];
  const errors = errorsFor(history, { kind: "single", feature: "size" });
  assert.equal(errors.length, 1);
  close(at(errors, 0), Math.log(2));
});

for (const [name, values, count] of [
  ["TP-65: a pair cannot predict from a collinear prefix", (i: number) => [i / 10, i / 5] as const, 2],
  ["TP-12: a pair cannot give a non-finite error from a tiny determinant", (i: number) => [i * 1e-90, (i % 5) * 1e-90] as const, 1],
] as const) {
  test(name, () => {
    const prefix = Array.from({ length: 40 }, (_, i) => {
      const [z1, z2] = values(i);
      return timed(task(Math.exp(2 + z1 + z2), null, { f1: Math.expm1(z1), f2: Math.expm1(z2) }), WALK_START, WALK_START);
    });
    const anchors = pairTasks(60, 5, 1, 1, 0);
    const history = [...prefix, ...anchors.slice(0, 3).map((entry, i) => byTime(entry, i + 1)), ...anchors.slice(3)];
    const errors = errorsFor(history, { kind: "pair", features: ["f1", "f2"] });
    assert.equal(errors.length, count);
    assert.ok(errors.every(Number.isFinite));
  });
}

// ---------------------------------------------------------------------------
// Estimates from walk-forward errors
// ---------------------------------------------------------------------------

function assertWalkRange(row: Ranged, prediction: number, errors: readonly number[]): void {
  assert.ok(errors.length >= MIN_ERRORS);
  const sorted = [...errors].sort((a, b) => a - b);
  const { low, high } = rangeShifts(sorted);
  const shifts = [low, percentile(sorted, 0.5), percentile(sorted, 0.8), high];
  ladderOf(row).forEach((value, i) => close(value, Math.exp(prediction + at(shifts, i)) / PER_PCT));
}

function groupWalkErrors(history: readonly EstimateTask[]): number[] {
  const ys = history.map(logCost);
  return ys.slice(3).map((y, i) => y - median(ys.slice(0, i + 3)));
}

function featureColumn(history: readonly EstimateTask[], name: string): number[] {
  return history.map((entry) => Math.log1p(entry.features[name] ?? NaN));
}

function clampedZ(z: number, column: readonly number[]): number {
  return Math.min(Math.max(z, Math.min(...column)), Math.max(...column));
}

function linePoint(history: readonly EstimateTask[], z: number): number {
  const column = featureColumn(history, "size");
  return lineOf(column, history.map(logCost))(clampedZ(z, column));
}

test("TP-1: a feature range adds its own signed walk errors to its fit prediction", () => {
  const history = sizeTasks(60, 17).map(byTime);
  const errors = history.slice(8).map((entry, i) => {
    const z = Math.log1p(entry.features.size ?? NaN);
    return logCost(entry) - linePoint(history.slice(0, i + 8), z);
  });
  const row = sizeEstimate(history, Math.expm1(5));
  assert.ok(errors.length >= MIN_FEATURE_ERRORS);
  assert.equal(row.basisName, "size");
  assertWalkRange(row, linePoint(history, 5), errors);
});

test("TP-1: a pair uses its own walk errors at the clamped fit prediction", () => {
  const history = pairTasks(95, 9, 0.8, 1.1, 0.35).map(byTime);
  const point = (prefix: readonly EstimateTask[], entry: Pick<EstimateTask, "features">): number => {
    const f1 = featureColumn(prefix, "f1");
    const f2 = featureColumn(prefix, "f2");
    const fit = fitPlane(f1, f2, prefix.map(logCost));
    assert.ok(fit);
    return fit.intercept + fit.slopes[0] * clampedZ(Math.log1p(entry.features.f1 ?? NaN), f1)
      + fit.slopes[1] * clampedZ(Math.log1p(entry.features.f2 ?? NaN), f2);
  };
  const entries = [item("next", null, { f1: 0, f2: Math.expm1(10) })];
  const row = ranged(only(estimateFromSignals(entries, history, CAL)));
  const errors = history.slice(40).map((entry, i) => logCost(entry) - point(history.slice(0, i + 40), entry));
  assert.ok(errors.length >= MIN_FEATURE_ERRORS);
  assert.equal(row.basisName, "f1+f2");
  assert.equal(row.rough, true);
  assertWalkRange(row, point(history, at(entries, 0)), errors);

  // The same pair on fewer tasks has a score but under 50 errors, so it gives no range.
  const model = { kind: "pair", features: ["f1", "f2"] } as const;
  const sparse = history.slice(0, 75);
  const count = errorsFor(sparse, model).length;
  assert.ok(count >= MIN_ERRORS && count < MIN_FEATURE_ERRORS, `${count} errors`);
  assert.ok(candidateOf(scoreCandidates(sparse, "claude"), model), "the pair is a candidate");
  assert.notEqual(ranged(only(estimateFromSignals(entries, sparse, CAL))).basisName, "f1+f2");
});

test("TP-2: all and type shift the median log cost by their own walk errors", () => {
  const own = Array.from({ length: 25 }, (_, i) => byTime(task(Math.exp(3 + i * 0.03), "own"), i * 2));
  const other = Array.from({ length: 25 }, (_, i) => byTime(task(Math.exp(9 + i * 0.05), "other"), i * 2 + 1));
  const history = own.flatMap((entry, i) => [entry, at(other, i)]);
  const rows = estimateFromSignals([item("all", null), item("own", "own")], history, CAL);
  const all = ranged(at(rows, 0));
  const type = ranged(at(rows, 1));
  assert.equal(all.basisName, BASIS_ALL);
  assert.equal(type.basisName, BASIS_TYPE);
  assertWalkRange(all, median(history.map(logCost)), groupWalkErrors(history));
  assertWalkRange(type, median(own.map(logCost)), groupWalkErrors(own));
});

test("TP-3: earlier log ranges do not change the range from the same history", () => {
  const history = costSeries(25, 10).map(byTime);
  const entries = [item("next", null)];
  const prior = logged("next", 1, [1, 1e9], { basisName: "size" });
  const rows = estimateFromSignals(entries, history, CAL);
  assertWalkRange(ranged(only(rows)), median(history.map(logCost)), groupWalkErrors(history));
  assert.deepEqual(newLogLines(entries, rows, [prior], 2), newLogLines(entries, rows, [], 2));
});

// Tasks of the type "plan" whose cost follows the feature closely, between tasks of
// another type that cost much more and carry no feature.
function planHistory(planTasks: number): EstimateTask[] {
  const plan = sizeTasks(planTasks, 17).map((entry) => ({ ...entry, tags: { type: "plan" } }));
  const other = Array.from({ length: planTasks }, (_, i) => task(Math.exp(14 + i * 0.01), "other"));
  return [...plan, ...other].map(byTime);
}

const SIZE_MODEL = { kind: "single", feature: "size" } as const;
const PLAN_ITEM = item("A", "plan", { size: Math.expm1(5) });

test("TP-8: 49 feature errors give the type range, but 50 give the range of the feature", () => {
  const sparse = planHistory(MIN_FEATURE_ERRORS + 7);
  const full = planHistory(MIN_FEATURE_ERRORS + 8);
  assert.equal(errorsFor(sparse, SIZE_MODEL).length, MIN_FEATURE_ERRORS - 1);
  assert.equal(errorsFor(full, SIZE_MODEL).length, MIN_FEATURE_ERRORS);
  const entries = [PLAN_ITEM, item("B", "plan")];
  const [weak, weakType] = estimateFromSignals(entries, sparse, CAL).map(ranged);
  const [strong, strongType] = estimateFromSignals(entries, full, CAL).map(ranged);
  assert.ok(weak && weakType && strong && strongType);
  assert.deepEqual([weak.basisName, weak.label], [BASIS_TYPE, "wide, low confidence"]);
  assert.deepEqual(ladderOf(weak), ladderOf(weakType), "the weak feature changes no end of the type range");
  assert.deepEqual([strong.basisName, strong.rough, strong.label], ["size", false, "similar"]);
  assert.ok(strong.highPct / strong.lowPct < strongType.highPct / strongType.lowPct);
  assertWalkRange(strong, linePoint(full.slice(0, MIN_FEATURE_ERRORS + 8), 5), errorsFor(full, SIZE_MODEL));
  assert.equal(strong.count, MIN_FEATURE_ERRORS + 8, "the range counts feature fit tasks, not errors");
  assert.equal(newLogLines([PLAN_ITEM], [weak], newLogLines([PLAN_ITEM], [strong], [], 1), 2).length, 1);
});

test("TP-8: a feature on 33 tasks with a better score than the type still gives the type range", () => {
  const history = planHistory(33);
  const candidates = scoreCandidates(history, "claude");
  const size = candidateOf(candidates, SIZE_MODEL);
  const type = candidateOf(candidates, { kind: "type", type: "plan" });
  assert.ok(size && type && size.score < type.score, "the feature has the better score");
  assert.ok(errorsFor(history, SIZE_MODEL).length >= MIN_ERRORS);
  const [row, typeRow] = estimateFromSignals([PLAN_ITEM, item("B", "plan")], history, CAL).map(ranged);
  assert.ok(row && typeRow);
  assert.equal(row.basisName, BASIS_TYPE);
  assert.equal(row.highPct, typeRow.highPct);
  assert.deepEqual(ladderOf(row), ladderOf(typeRow));
});

test("TP-8: an item with no type or all range keeps the cold range of a feature with few errors", () => {
  // More than half of the tasks cost the same, so all and the type "same" have no score and are no candidates.
  const same = Array.from({ length: 40 }, () => task(100, "same"));
  const varied = sizeTasks(25, 17).map((entry, i) => ({ ...entry, tags: { type: "varied" }, features: i < 10 ? entry.features : {} }));
  const history = [...same, ...varied].map(byTime);
  const models = scoreCandidates(history, "claude").map((candidate) => candidate.model);
  assert.deepEqual(models, [{ kind: "type", type: "varied" }, SIZE_MODEL]);
  assert.ok(errorsFor(history, { kind: "type", type: "varied" }).length >= MIN_ERRORS, "the walk-forward ranges are on");
  assert.ok(errorsFor(history, SIZE_MODEL).length < MIN_FEATURE_ERRORS);
  const entries = [item("A", null, { size: Math.expm1(5) })];
  const row = ranged(only(estimateFromSignals(entries, history, CAL)));
  assert.equal(row.basisName, "size");
  assert.deepEqual(row, only(estimateFromSignals(entries, history.map(({ start: _start, end: _end, ...entry }) => entry), CAL)));
});

// Tasks of the type "loose" follow the feature, but 1 in 4 is far from the line.
// Tasks of the type "tight" carry no feature and cost about the same each.
function tailHistory(): EstimateTask[] {
  const rand = lcg(23);
  const loose = Array.from({ length: 80 }, (_, i) => {
    const z = 2 + 7 * rand();
    const far = i % 4 === 0 ? (i % 8 === 0 ? 1.5 : -1.5) : 0;
    return task(Math.exp(3 + 0.9 * z + far + 0.02 * (rand() - 0.5)), "loose", { size: Math.expm1(z) });
  });
  const tight = Array.from({ length: 30 }, () => task(Math.exp(10 + rand() - 0.5), "tight"));
  return loose.flatMap((entry, i) => (i % 8 === 0 && i / 8 < 30 ? [entry, ...tight.slice((i / 8) * 3, (i / 8) * 3 + 3)] : [entry])).map(byTime);
}

test("TP-8: a feature range wider than the type range of the item gives the type range", () => {
  const history = tailHistory();
  const candidates = scoreCandidates(history, "claude");
  const size = candidateOf(candidates, SIZE_MODEL);
  const tight = candidateOf(candidates, { kind: "type", type: "tight" });
  assert.ok(size && tight && size.score < tight.score, "the feature has the better score");
  assert.ok(errorsFor(history, SIZE_MODEL).length >= MIN_FEATURE_ERRORS);
  const value = Math.expm1(5);
  const entries = [item("A", "tight", { size: value }), item("B", "tight"), item("C", "loose", { size: value }), item("D", "loose")];
  const [row, typeRow, narrow, looseType] = estimateFromSignals(entries, history, CAL).map(ranged);
  assert.ok(row && typeRow && narrow && looseType);
  assert.deepEqual([row.basisName, row.label], [BASIS_TYPE, "wide, low confidence"]);
  assert.deepEqual(ladderOf(row), ladderOf(typeRow));
  const featureFactor = narrow.highPct / narrow.lowPct;
  assert.ok(featureFactor > typeRow.highPct / typeRow.lowPct, "the feature range is wider than the tight type range");
  assert.deepEqual([narrow.basisName, narrow.label], ["size", "similar"], "the same fit is narrower than the loose type range");
  assert.ok(featureFactor < looseType.highPct / looseType.lowPct);
});

test("TP-9: under 20 all errors, the cold range and rough flag are unchanged", () => {
  const history = costSeries(23, 10);
  const entries = [item("next", null)];
  const cold = estimateFromSignals(entries, history, CAL);
  const sparse = [...history.slice(0, 22).map(byTime), at(history, 22)];
  assert.deepEqual(estimateFromSignals(entries, sparse, CAL), cold);
  assert.notDeepEqual(estimateFromSignals(entries, history.map(byTime), CAL), cold);
});

test("TP-13: an overflowing own range uses all shifts, or the cold range if both overflow", () => {
  const prefix = [10, 20, 40].map((cost) => timed(task(cost, "large"), WALK_START, WALK_START));
  const start = WALK_START + HOUR;
  const targets = Array.from({ length: 20 }, (_, i) => timed(task(1e300 * (1 + i / 20), "large"), start, start));
  const other = costSeries(110, 12);
  const own = [...prefix, ...targets];
  const entries = [item("next", "large")];
  const cold = estimateFromSignals(entries, own.map(({ start: _start, end: _end, ...entry }) => entry).concat(other), CAL);
  const history = [...own, ...other.map((entry, i) => byTime(entry, i + 2))];
  const pooled = ranged(only(estimateFromSignals(entries, history, CAL)));
  const prediction = median(own.map(logCost));
  assert.deepEqual([pooled.basisName, pooled.rough], [BASIS_TYPE, true]);
  assertWalkRange(pooled, prediction, errorsFor(history));
  const sparse = [...own, ...other];
  assert.equal(errorsFor(sparse, { kind: "type", type: "large" }).length, 20);
  assert.equal(errorsFor(sparse).length, 20);
  assert.deepEqual(estimateFromSignals(entries, sparse, CAL), cold);
});

test("TP-25: the project, spent, and open fixtures stay the same with timed tasks", () => {
  const history = projectFixture();
  const entries = [ALPHA, item("spent", null, {}, 15), item("open", null, {}, 1000), item("shared", null)];
  const cold = estimateFromSignals(entries, history, CAL);
  const walk = estimateFromSignals(entries, history.map(byTime), CAL);
  assert.equal(ownScope(at(walk, 0)), "alpha");
  assert.equal(ranged(at(walk, 1)).basisName, BASIS_SPENT);
  assert.equal(ranged(at(walk, 2)).open, true);
  assert.deepEqual(walk.slice(0, 3).map(withoutGuide), cold.slice(0, 3).map(withoutGuide));
  assert.notDeepEqual(at(walk, 3), at(cold, 3));

  const smaller = costSeries(25, 120);
  const opened = item("open-shared", null, {}, 200);
  const open = scoped(opened, smaller.map(byTime), 1000);
  assert.deepEqual([open.basisName, open.open, open.rough], [BASIS_ALL, true, true]);
  assert.deepEqual(open, scoped(opened, smaller, 1000));
});

// ---------------------------------------------------------------------------
// The 30-task fixture (cost in millions of weighted tokens, type, six features)
// ---------------------------------------------------------------------------

const FIXTURE_FEATURES = ["issue_bytes", "plan_bytes", "brief_bytes", "churn", "files", "commits"] as const;

type FixtureRow = readonly [label: string, cost: number, type: string, values: readonly (number | null)[]];

// Values follow FIXTURE_FEATURES. null means the feature is absent.
const FIXTURE: readonly FixtureRow[] = [
  ["T01", 43.2, "bug", [1181, 8039, 1705, 1363, 19, 11]],
  ["T02", 5.7, "bug", [727, null, null, 2781, 16, 28]],
  ["T03", 82.4, "bug", [1979, null, null, 13244, 86, 29]],
  ["T04", 1.3, "tech-debt", [692, null, 2497, 35, 8, 3]],
  ["T05", 2.3, "bug", [502, null, 1238, 46, 5, 1]],
  ["T06", 1.7, "bug", [459, null, null, 99, 5, 2]],
  ["T07", 3.1, "testing", [598, null, null, 261, 4, 2]],
  ["T08", 11.8, "testing", [977, null, null, 138, 6, 8]],
  ["T09", 21.4, "feature", [1178, null, null, 1104, 21, 8]],
  ["T10", 3.0, "bug", [724, null, null, 21, 4, 3]],
  ["T11", 15.0, "documentation", [1522, null, null, 501, 8, 5]],
  ["T12", 0.6, "tech-debt", [1349, null, null, 443, 16, 3]],
  ["T13", 2.4, "tech-debt", [642, null, null, 117, 8, 3]],
  ["T14", 3.1, "tech-debt", [616, null, null, 416, 7, 2]],
  ["T15", 2.9, "tech-debt", [683, null, null, 147, 7, 3]],
  ["T16", 6.1, "tech-debt", [682, null, null, 1475, 21, 3]],
  ["T17", 28.9, "bug", [1754, 32969, 2406, 1097, 33, 15]],
  ["T18", 57.1, "feature", [3993, null, 10968, 4902, 80, 17]],
  ["T19", 8.4, "feature", [1839, null, 3002, 359, 13, 4]],
  ["T20", 20.0, "feature", [1839, 16930, 7539, 1117, 30, 9]],
  ["T21", 20.0, "feature", [1839, 16930, 7539, 1117, 30, 9]],
  ["T22", 79.6, "tech-debt", [1839, 41226, 8291, 17233, 209, 36]],
  ["T23", 13.5, "feature", [664, 2860, null, 171, 6, 6]],
  ["T24", 8.7, "documentation", [1585, null, 2358, 142, 8, 3]],
  ["T25", 340.0, "feature", [null, 18638, 28660, 41000, 147, 48]],
  ["T26", 72.1, "feature", [null, 39012, null, null, null, null]],
  ["T27", 41.9, "feature", [null, null, 11661, 1699, 17, 13]],
  ["T28", 15.5, "bug", [null, null, null, null, null, null]],
  ["T29", 7.1, "documentation", [null, null, null, null, null, null]],
  ["T30", 1.7, "feature", [null, null, null, null, null, null]],
];

function fixtureTask(row: FixtureRow): EstimateTask {
  const features: Record<string, number> = {};
  FIXTURE_FEATURES.forEach((name, index) => {
    const value = row[3][index];
    if (value !== null && value !== undefined) features[name] = value;
  });
  return task(Math.round(row[1] * 1e6), row[2], features);
}

const FIXTURE_TASKS: readonly EstimateTask[] = FIXTURE.map(fixtureTask);

// ---------------------------------------------------------------------------
// Brute-force references for the leave-one-out scores
// ---------------------------------------------------------------------------

// A plain least-squares line, refitted without the left-out task.
function lineOf(zs: readonly number[], ys: readonly number[]): (z: number) => number {
  const meanZ = zs.reduce((a, b) => a + b, 0) / zs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  let szz = 0;
  let szy = 0;
  zs.forEach((z, i) => {
    szz += (z - meanZ) ** 2;
    szy += (z - meanZ) * (at(ys, i) - meanY);
  });
  const slope = szy / szz;
  return (z) => meanY + slope * (z - meanZ);
}

function logCost(t: EstimateTask): number {
  return Math.log(t.totals.claude.weighted);
}

// The error of the "all" prediction of each task: its log cost minus the median of the others.
function allErrors(tasks: readonly EstimateTask[]): number[] {
  const ys = tasks.map(logCost);
  return ys.map((y, i) => y - median(ys.filter((_, j) => j !== i)));
}

function bruteScore(tasks: readonly EstimateTask[], indices: readonly number[], predictFor: (rest: readonly number[], i: number) => number): number {
  const ys = tasks.map(logCost);
  const own = indices.map((i) => Math.abs(at(ys, i) - predictFor(indices.filter((j) => j !== i), i)));
  const baseline = allErrors(tasks);
  return median(own) / median(indices.map((i) => Math.abs(at(baseline, i))));
}

// ---------------------------------------------------------------------------
// TP-8: minimum tasks
// ---------------------------------------------------------------------------

test("TP-8: a feature fit needs eight finished tasks with that feature", () => {
  const without = plainTasks(10, 1);
  const seven = [...sizeTasks(7, 2), ...without];
  const eight = [...sizeTasks(8, 2), ...without];
  assert.equal(candidateOf(scoreCandidates(seven, "claude"), { kind: "single", feature: "size" }), undefined);
  const found = candidateOf(scoreCandidates(eight, "claude"), { kind: "single", feature: "size" });
  assert.ok(found !== undefined);
  assert.equal(found.count, 8);
});

test("TP-8: a type needs three finished tasks", () => {
  const two = [...Array.from({ length: 2 }, (_, i) => task(100 + 50 * i, "x")), ...Array.from({ length: 5 }, (_, i) => task(1000 + 700 * i, "y"))];
  const three = [...Array.from({ length: 3 }, (_, i) => task(100 + 50 * i, "x")), ...Array.from({ length: 5 }, (_, i) => task(1000 + 700 * i, "y"))];
  assert.equal(candidateOf(scoreCandidates(two, "claude"), { kind: "type", type: "x" }), undefined);
  assert.equal(candidateOf(scoreCandidates(three, "claude"), { kind: "type", type: "x" })?.count, 3);
});

test("TP-8: the all candidate needs three finished tasks, and an item without a candidate has no basis", () => {
  assert.equal(candidateOf(scoreCandidates([task(100, "x"), task(200, "x")], "claude"), { kind: "all" }), undefined);
  const result = only(estimateFromSignals([item("A", "x")], [task(100, "x"), task(200, "x")], CAL));
  assert.deepEqual(result, { key: "A", subscription: "claude", basis: "none", basisName: "none", label: "no basis yet" });
});

// `count` feature names f00, f01, and so on, which sort in that order.
function nameList(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `f${String(i).padStart(2, "0")}`);
}

// Twelve tasks. The first `carrying` of them carry every name, with random values.
function namedHistory(names: readonly string[], carrying: number, seed: number): EstimateTask[] {
  const rand = lcg(seed);
  return Array.from({ length: 12 }, (_, i) => {
    const features = i < carrying ? Object.fromEntries(names.map((name) => [name, Math.expm1(2 + 6 * rand())])) : {};
    return task(Math.exp(4 + 2 * rand()), `t${i % 3}`, features);
  });
}

function singleNames(candidates: readonly Candidate[]): string[] {
  return candidates.flatMap((c) => (c.model.kind === "single" ? [c.model.feature] : [])).sort();
}

test("TP-8: at most sixteen feature names are scored: the most finished tasks first, ties by name", () => {
  const names = nameList(18);
  // Every name appears on the same 8 tasks, so the order falls back to the name.
  const singles = singleNames(scoreCandidates(namedHistory(names, 8, 3), "claude"));
  assert.deepEqual(singles, names.slice(0, 16));
});

test("a name that more tasks carry is scored before a name that sorts first", () => {
  const names = nameList(17);
  // f16 sorts last, but 10 tasks carry it and only 8 carry each other name.
  const rand = lcg(4);
  const history = Array.from({ length: 12 }, (_, i) => {
    const carried = i < 8 ? names : i < 10 ? ["f16"] : [];
    return task(Math.exp(4 + 2 * rand()), `t${i % 3}`, Object.fromEntries(carried.map((name) => [name, Math.expm1(2 + 6 * rand())])));
  });
  const singles = singleNames(scoreCandidates(history, "claude"));
  assert.equal(singles.length, 16);
  assert.ok(singles.includes("f16"));
  assert.ok(!singles.includes("f15"), "the name that sorts last of the others is the one that drops");
});

test("eleven names with enough tasks each get one single candidate, and the candidates stay within the bound", () => {
  const names = nameList(11);
  const candidates = scoreCandidates(namedHistory(names, 10, 5), "claude");
  assert.deepEqual(singleNames(candidates), names);
  const types = 3;
  // The all candidate, the types, at most 16 singles and at most 3 pairs.
  assert.ok(candidates.length <= 1 + types + 16 + 3, `${candidates.length} candidates`);
});

test("the estimate uses the feature only when the item carries it", () => {
  const history = [...sizeTasks(20, 5), ...plainTasks(6, 6)];
  const withFeature = only(estimateFromSignals([item("A", "t0", { size: 500 })], history, CAL));
  const withoutFeature = only(estimateFromSignals([item("B", "t0")], history, CAL));
  assert.equal(withFeature.basisName, "size");
  assert.notEqual(withoutFeature.basisName, "size");
});

test("with no ready calibration on the subscription every item has no basis", () => {
  const history = sizeTasks(12, 7);
  const result = only(estimateFromSignals([item("A", "t0", { size: 500 })], history, { claude: { ready: false, label: NOT_READY_LABEL }, codex: ready(1) }));
  assert.equal(result.basis, "none");
});

test("a week size that is not a finite number above 0 gives no basis to every item and no percent of the week", () => {
  const history = [task(100, "x"), task(200, "x"), task(300, "x")];
  const items = [item("A", "x"), item("B", null)];
  assert.deepEqual(estimateFromSignals(items, history, CAL).map((e) => e.basis), ["wide", "wide"], "a finite week gives a basis");
  assert.equal(pctOfWeek(ready(10), 100), 10);
  for (const week of [Number.POSITIVE_INFINITY, Number.NaN, 0, -1]) {
    const calibration = ready(week);
    assert.deepEqual(estimateFromSignals(items, history, { claude: calibration, codex: calibration }).map((e) => e.basis), ["none", "none"], `week ${week}`);
    assert.equal(pctOfWeek(calibration, 100), null, `week ${week}`);
  }
});

// ---------------------------------------------------------------------------
// The floor: a task under 0.1 percent of the week is out of the fits
// ---------------------------------------------------------------------------

test("the floor leaves out a task under 0.1 percent of the week and keeps one exactly at it, and the history does not change", () => {
  const history = [task(FLOOR - 1, null), task(FLOOR, null), task(2 * FLOOR, null), task(3 * FLOOR, null)];
  const before = structuredClone(history);
  const result = ranged(only(estimateFromSignals([item("A", null)], Object.freeze(history), WEEK_CAL)));
  assert.equal(result.basisName, "all");
  assert.equal(result.count, 3);
  close(result.weightedLow, 1.2 * FLOOR);
  close(result.weightedHigh, 2.8 * FLOOR);
  assert.deepEqual(history, before);
});

test("a type of three tasks with one under the floor is no candidate, and a feature on eight tasks with one under the floor gives no fit", () => {
  const rest = Array.from({ length: 5 }, (_, i) => task(10 * FLOOR + 7 * FLOOR * i, "y"));
  const typed = [task(FLOOR / 2, "x"), task(2 * FLOOR, "x"), task(3 * FLOOR, "x"), ...rest];
  assert.equal(candidateOf(scoreCandidates(typed, "claude"), { kind: "type", type: "x" })?.count, 3, "no floor: the type counts");
  assert.equal(candidateOf(scoreCandidates(typed, "claude", FLOOR), { kind: "type", type: "x" }), undefined);

  const sized = Array.from({ length: 8 }, (_, i) => task((i === 0 ? 0.5 : 2 + i) * FLOOR, null, { size: 10 * (i + 1) }));
  assert.equal(candidateOf(scoreCandidates(sized, "claude"), { kind: "single", feature: "size" })?.count, 8, "no floor: the feature has a fit");
  assert.equal(candidateOf(scoreCandidates(sized, "claude", FLOOR), { kind: "single", feature: "size" }), undefined);
});

test("three history tasks with two under the floor give no basis to every item that has no cost so far", () => {
  const under = [task(FLOOR / 2, "x"), task(FLOOR / 3, "x"), task(5 * FLOOR, "x")];
  const items = [item("A", "x"), item("B", null), item("C", "z", { size: 5 })];
  assert.deepEqual(estimateFromSignals(items, under, WEEK_CAL).map((e) => e.basis), ["none", "none", "none"]);
  const over = [task(4 * FLOOR, "x"), task(3 * FLOOR, "x"), task(5 * FLOOR, "x")];
  assert.deepEqual(estimateFromSignals(items, over, WEEK_CAL).map((e) => e.basis), ["wide", "wide", "wide"], "the control: all three over the floor");
});

test("scoreCandidates with no floor argument keeps a task under the floor, and a NaN floor leaves every task out", () => {
  const history = [task(FLOOR / 2, null), task(2 * FLOOR, null), task(3 * FLOOR, null)];
  assert.equal(candidateOf(scoreCandidates(history, "claude"), { kind: "all" })?.count, 3);
  assert.equal(candidateOf(scoreCandidates(history, "claude", 0), { kind: "all" })?.count, 3);
  assert.equal(candidateOf(scoreCandidates(history, "claude", FLOOR), { kind: "all" }), undefined);
  assert.deepEqual(scoreCandidates(history, "claude", Number.NaN), []);
});

// ---------------------------------------------------------------------------
// TP-9: pairs
// ---------------------------------------------------------------------------

test("TP-9: a pair needs forty tasks with both features and a clear gain over the better single fit", () => {
  const forty = pairTasks(40, 11, 0.6, 0.6, 0.1);
  const candidates = scoreCandidates(forty, "claude");
  const pair = candidateOf(candidates, { kind: "pair", features: ["f1", "f2"] });
  assert.ok(pair !== undefined);
  assert.equal(pair.count, 40);
  const singles = candidates.filter((c) => c.model.kind === "single");
  assert.ok(singles.length === 2 && singles.every((c) => pair.score <= 0.95 * c.score));
  // A pair needs both features in the item. An item with one of them takes the single fit.
  assert.equal(only(estimateFromSignals([item("A", "t0", { f1: 300, f2: 300 })], forty, CAL)).basisName, "f1+f2");
  assert.equal(only(estimateFromSignals([item("B", "t0", { f1: 300 })], forty, CAL)).basisName, "f1");
});

test("TP-9: thirty-nine tasks with both features give no pair", () => {
  const history = [...pairTasks(39, 11, 0.6, 0.6, 0.1), ...sizeTasks(11, 12, "f1")];
  const models = scoreCandidates(history, "claude").map((c) => c.model.kind);
  assert.ok(!models.includes("pair"));
});

test("TP-9: a second feature with no information gives no pair", () => {
  const rand = lcg(21);
  const history = Array.from({ length: 60 }, (_, i) => {
    const z1 = 3 + 6 * rand();
    const z2 = 3 + 6 * rand();
    return task(Math.exp(1 + 0.8 * z1 + 0.4 * (rand() - 0.5)), `t${i % 3}`, { f1: Math.expm1(z1), f2: Math.expm1(z2) });
  });
  assert.ok(!scoreCandidates(history, "claude").some((c) => c.model.kind === "pair"));
});

test("TP-9: pairs are made only from the three names with the best single scores", () => {
  // All four features move the cost, f3 the least. So the gain rule would not remove a
  // pair with f3: only the cap on names keeps f3 out of every pair.
  const weights = [0.5, 0.5, 0.45, 0.4];
  const rand = lcg(19);
  const history = Array.from({ length: 50 }, (_, i) => {
    const z = weights.map(() => 3 + 6 * rand());
    const y = 1 + weights.reduce((sum, weight, k) => sum + weight * at(z, k), 0) + 0.1 * (rand() - 0.5);
    return task(Math.exp(y), `t${i % 3}`, Object.fromEntries(z.map((value, k) => [`f${k}`, Math.expm1(value)])));
  });
  const pairs = scoreCandidates(history, "claude").flatMap((c) => (c.model.kind === "pair" ? [c.model.features.join("+")] : []));
  assert.deepEqual(pairs.sort(), ["f0+f1", "f0+f2", "f1+f2"]);
});

// ---------------------------------------------------------------------------
// TP-10: the selector
// ---------------------------------------------------------------------------

test("TP-10: equal scores between two features go to the name that sorts first", () => {
  // Both features carry the same values on every task, so the two fits score the same.
  const rand = lcg(61);
  const history = Array.from({ length: 20 }, (_, i) => {
    const size = Math.expm1(2 + 7 * rand());
    return task(Math.exp(3 + 0.9 * Math.log1p(size) + 0.5 * (rand() - 0.5)), `t${i % 3}`, { files: size, churn: size });
  });
  const candidates = scoreCandidates(history, "claude");
  const churn = candidateOf(candidates, { kind: "single", feature: "churn" });
  const files = candidateOf(candidates, { kind: "single", feature: "files" });
  assert.ok(churn !== undefined && files !== undefined);
  assert.equal(churn.score, files.score);
  assert.ok(churn.score < 1);
  assert.equal(only(estimateFromSignals([item("A", "t0", { files: 400, churn: 400 })], history, CAL)).basisName, "churn");
});

test("TP-10: a type with the same score as all gives way to all, so all is the basis", () => {
  // Every task has the same type, so the type group is the whole history.
  const history = Array.from({ length: 6 }, (_, i) => task(100 * (i + 1) ** 2, "same"));
  const candidates = scoreCandidates(history, "claude");
  assert.equal(candidateOf(candidates, { kind: "type", type: "same" })?.score, 1);
  assert.equal(only(estimateFromSignals([item("A", "same")], history, CAL)).basisName, "all");
});

test("TP-10: a feature with a score under 1 beats all", () => {
  const history = sizeTasks(20, 41);
  const result = ranged(only(estimateFromSignals([item("A", "t1", { size: 400 })], history, CAL)));
  assert.equal(result.basisName, "size");
  assert.equal(result.basis, "similar");
  assert.equal(result.label, "similar");
  assert.equal(result.count, 20);
});

// ---------------------------------------------------------------------------
// TP-11, TP-50, TP-68: fits
// ---------------------------------------------------------------------------

test("TP-11: a fit with all-equal x values gives null", () => {
  assert.equal(fitLine([2, 2, 2, 2], [1, 2, 3, 4]), null);
  // The mean of equal numbers can differ from the number by rounding. It is still all-equal.
  assert.equal(fitLine(Array.from({ length: 7 }, () => 0.1), [1, 2, 3, 4, 5, 6, 7]), null);
  assert.equal(fitPlane([2, 2, 2, 2, 2], [1, 2, 3, 4, 5], [1, 3, 2, 5, 4]), null);
  assert.equal(fitPlane([1, 2, 3, 4, 5], [7, 7, 7, 7, 7], [1, 3, 2, 5, 4]), null);
});

test("TP-11: a non-finite input or result gives null and a fit never throws", () => {
  assert.equal(fitLine([1, 2, 3, Number.NaN], [1, 2, 3, 4]), null);
  assert.equal(fitLine([1, 2, 3, 4], [1, 2, Number.POSITIVE_INFINITY, 4]), null);
  assert.equal(fitLine([1, 2, 3, 4], [1e308, -1e308, 1e308, -1e308]), null);
  assert.equal(fitLine([1, 2, 3, 4], [1, 2, 3]), null);
  assert.equal(fitLine([], []), null);
  assert.equal(fitLine([1, 2], [1, 2]), null);
  assert.equal(fitPlane([1, 2, 3, 4, 5], [5, 3, 4, 1, 2], [1, 2, 3, Number.NaN, 5]), null);
  assert.doesNotThrow(() => fitLine([Number.NaN], [Number.NaN]));
  assert.doesNotThrow(() => fitPlane([], [], []));
});

test("TP-11: a line fit gives the slope, the intercept and the leave-one-out errors", () => {
  const zs = [1, 2, 3, 4, 5, 6, 7, 8];
  const ys = [1, 2, 3, 4, 5, 6, 7, 8].map((z, i) => 2 + 3 * z + (i % 2 === 0 ? 0.1 : -0.1));
  const fit = fitLine(zs, ys);
  assert.ok(fit !== null);
  close(fit.slope, 3, 0.05);
  // The closed form equals a refit without each task.
  zs.forEach((z, i) => {
    const rest = zs.map((_, j) => j).filter((j) => j !== i);
    const predict = lineOf(rest.map((j) => at(zs, j)), rest.map((j) => at(ys, j)));
    close(at(fit.errors, i), at(ys, i) - predict(z), 1e-9);
  });
});

test("TP-11: an item with all-equal values in every task gets no feature fit and falls back to the type or all", () => {
  const history = Array.from({ length: 12 }, (_, i) => task(Math.exp(5 + (i % 5) * 0.6), `t${i % 3}`, { files: 5 }));
  const result = only(estimateFromSignals([item("A", "t0", { files: 5 })], history, CAL));
  assert.ok(result.basisName === "type" || result.basisName === "all");
});

// Two columns that are almost one line. Their relative gap sets the determinant.
function nearLine(count: number, gap: number): { z1: number[]; z2: number[]; y: number[] } {
  const rand = lcg(51);
  const z1 = Array.from({ length: count }, (_, i) => i);
  const z2 = z1.map((z) => z + gap * (2 * rand() - 1));
  const y = z1.map((z, i) => 1 + 0.5 * z + 0.3 * at(z2, i) + 0.5 * (rand() - 0.5));
  return { z1, z2, y };
}

test("TP-50: a pair with near-collinear values gives null through the relative determinant floor", () => {
  const collinear = nearLine(40, 2e-5);
  assert.equal(fitPlane(collinear.z1, collinear.z2, collinear.y), null);
  // The same values with a clear gap fit.
  const apart = nearLine(40, 5);
  assert.ok(fitPlane(apart.z1, apart.z2, apart.y) !== null);
});

test("TP-50: near-collinear features give no pair candidate", () => {
  const rand = lcg(52);
  const history = Array.from({ length: 50 }, (_, i) => {
    const z = 3 + 6 * rand();
    return task(Math.exp(1 + 0.8 * z + 0.3 * (rand() - 0.5)), `t${i % 3}`, { f1: Math.expm1(z), f2: Math.expm1(z + 1e-7 * rand()) });
  });
  assert.ok(!scoreCandidates(history, "claude").some((c) => c.model.kind === "pair"));
});

test("TP-68: scaling both columns of a pair by one factor leaves the decision unchanged", () => {
  const scaled = (z: readonly number[], factor: number): number[] => z.map((v) => v * factor);
  for (const [gap, expectFit] of [
    [2e-5, false],
    [0.02, true],
  ] as const) {
    const { z1, z2, y } = nearLine(40, gap);
    for (const factor of [1e-6, 1e-3, 1, 1e3, 1e6]) {
      const fit = fitPlane(scaled(z1, factor), scaled(z2, factor), y);
      assert.equal(fit !== null, expectFit, `gap ${gap}, factor ${factor}`);
    }
  }
});

test("TP-68: scaling the features of a pair leaves the winner of the estimate unchanged", () => {
  const scaledHistory = (factor: number): EstimateTask[] =>
    pairTasks(40, 11, 0.6, 0.6, 0.1).map((t) => ({ ...t, features: Object.fromEntries(Object.entries(t.features).map(([k, v]) => [k, v * factor])) }));
  const names = [1, 1e6].map((factor) => only(estimateFromSignals([item("A", "t0", { f1: 300 * factor, f2: 300 * factor })], scaledHistory(factor), CAL)).basisName);
  assert.deepEqual(names, ["f1+f2", "f1+f2"]);
});

// ---------------------------------------------------------------------------
// TP-13, TP-14, TP-52: the range
// ---------------------------------------------------------------------------

test("TP-13: three tasks widen both ends outward by half the extreme error", () => {
  const shifts = rangeShifts([-1, 0.2, 0.6]);
  close(shifts.low, -1.5);
  close(shifts.high, 0.9);
});

test("TP-13: eight tasks widen both ends, because the 1-based indexes are 0 and 9", () => {
  const shifts = rangeShifts([-0.8, -0.4, -0.2, 0, 0.1, 0.3, 0.5, 0.6]);
  close(shifts.low, -1.2);
  close(shifts.high, 0.9);
});

test("TP-13: nine tasks use the first and the last error, and thirty tasks use the third and the 28th", () => {
  const nine = rangeShifts([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual([nine.low, nine.high], [1, 9]);
  const thirty = rangeShifts(Array.from({ length: 30 }, (_, i) => i + 1));
  assert.deepEqual([thirty.low, thirty.high], [3, 28]);
});

test("TP-13: the range of a feature fit is the prediction plus the shifts of its leave-one-out errors", () => {
  const history = sizeTasks(8, 61);
  const fit = fitLine(history.map((t) => Math.log1p(at(Object.values(t.features), 0))), history.map(logCost));
  assert.ok(fit !== null);
  const shifts = rangeShifts([...fit.errors].sort((a, b) => a - b));
  const z = Math.log1p(900);
  const predicted = fit.intercept + fit.slope * z;
  const result = ranged(only(estimateFromSignals([item("A", "t0", { size: 900 })], history, CAL)));
  assert.equal(result.basisName, "size");
  close(result.rawLow, Math.exp(predicted + shifts.low), 1e-9);
  close(result.rawHigh, Math.exp(predicted + shifts.high), 1e-9);
  close(result.lowPct, result.rawLow / PER_PCT);
});

test("TP-14: a type or all basis reads rough: basis wide and the low confidence label", () => {
  const history = [...Array.from({ length: 6 }, (_, i) => task(100 * (i + 1), "a")), ...Array.from({ length: 6 }, (_, i) => task(10_000 * (i + 1), "b"))];
  const byType = ranged(only(estimateFromSignals([item("A", "a")], history, CAL)));
  assert.equal(byType.basisName, "type");
  assert.equal(byType.basis, "wide");
  assert.equal(byType.label, "wide, low confidence");
  const byAll = ranged(only(estimateFromSignals([item("B", "unknown")], history, CAL)));
  assert.equal(byAll.basisName, "all");
  assert.equal(byAll.basis, "wide");
  assert.equal(byAll.count, 12);
});

test("the basis name of each model that is not a feature fit is a reserved name of core", () => {
  const history = [...Array.from({ length: 6 }, (_, i) => task(100 * (i + 1), "a")), ...Array.from({ length: 6 }, (_, i) => task(10_000 * (i + 1), "b"))];
  const names = [
    only(estimateFromSignals([item("A", "a")], history, CAL)).basisName,
    only(estimateFromSignals([item("B", "unknown")], history, CAL)).basisName,
    only(estimateFromSignals([item("C", "a")], [], CAL)).basisName,
  ];
  assert.deepEqual(names, [BASIS_TYPE, BASIS_ALL, BASIS_NONE]);
  // The fourth name is the basis of an item in progress; the three above come from the history.
  const modelNames = [...names, BASIS_SPENT];
  for (const name of modelNames) assert.ok(MODEL_BASIS_NAMES.has(name), name);
  assert.equal(MODEL_BASIS_NAMES.size, modelNames.length);
  assert.equal(MODEL_BASIS_NAMES.size, 4);
  assert.equal(isFeatureName(BASIS_SPENT), false);
});

// ---- A running item under the start of the spent rule (TP-14, TP-48) ----

// The cost so far from which the spent rule takes an item: half a percent of the
// week of WEEK_CAL.
const SPENT_START = WEEK_PER_PCT * 0.5;

// The size of the items of the tests that use bandTasks, inside its sizes.
const BAND_SIZE = Math.expm1(6.5);

// Twenty finished tasks whose cost sits in a narrow band, 150,000 to 250,000
// weighted tokens, and follows the size (z from 6 to 7). With the week WEEK_CAL
// the band is over the floor of the fits, and a running item that has used up to
// 1.2 times the high end of its range is still under the start of the spent rule.
function bandTasks(): EstimateTask[] {
  const rand = lcg(71);
  return Array.from({ length: 20 }, (_, i) => {
    const z = 6 + i / 19;
    return task(150_000 * Math.exp(0.5 * (z - 6) + 0.04 * (rand() - 0.5)), `t${i % 3}`, { size: Math.expm1(z) });
  });
}

function bandEstimate(history: readonly EstimateTask[], spent?: number): Ranged {
  if (spent !== undefined) {
    assert.ok(spent < SPENT_START, `the cost so far ${spent} is not under the start ${SPENT_START}`);
    assert.ok(Math.min(...history.map((entry) => entry.totals.claude.weighted)) >= FLOOR, "the history is not over the floor");
  }
  return ranged(only(estimateFromSignals([item("A", "t0", { size: BAND_SIZE }, spent)], history, WEEK_CAL)));
}

test("TP-14: a running item never has its low end below its cost so far", () => {
  const history = bandTasks();
  const base = bandEstimate(history);
  const lowW = base.lowPct * WEEK_PER_PCT;
  const highW = base.highPct * WEEK_PER_PCT;
  assert.ok(lowW < highW);

  // Below the low end: nothing changes.
  assert.deepEqual(bandEstimate(history, lowW / 2), base);
  // Inside the range: the low end moves up to the cost so far.
  const inside = bandEstimate(history, (lowW + highW) / 2);
  close(inside.lowPct * WEEK_PER_PCT, (lowW + highW) / 2);
  assert.equal(inside.highPct, base.highPct);
  assert.equal(inside.open, false);
  // Above the high end: the range is open from the cost so far. Its high fields
  // hold the low end, the value of the estimate log: never a reversed range.
  const above = bandEstimate(history, highW * 1.2);
  close(above.lowPct * WEEK_PER_PCT, highW * 1.2);
  assert.equal(above.open, true);
  assert.equal(above.highPct, above.lowPct);
  assert.equal(above.weightedHigh, above.weightedLow);
  close(above.rawHigh, above.rawLow);
  assert.equal(above.basisName, "size", "under the start value the item keeps its own basis");
});

test("TP-14: an open range on a similar basis reads rough and keeps its basis for the log", () => {
  const history = bandTasks();
  const base = bandEstimate(history);
  assert.deepEqual([base.basis, base.label], ["similar", "similar"]);
  const above = bandEstimate(history, base.highPct * WEEK_PER_PCT * 1.2);
  assert.equal(above.open, true);
  assert.equal(above.label, "wide, low confidence");
  // The basis and its name stay, so the log writes no new line when the item runs past its range.
  assert.deepEqual([above.basis, above.basisName], [base.basis, base.basisName]);
  const items = [item("A", "t0", { size: BAND_SIZE })];
  const first = newLogLines(items, [base], [], 1_000);
  assert.deepEqual(newLogLines(items, [above], first, 2_000), []);
  // A first line from an open range logs its low end as its high end.
  const lines = newLogLines(items, [above], [], 1_000);
  assert.deepEqual(lines.map((line) => [line.basis, line.low, line.high]), [["similar", above.weightedLow, above.weightedLow]]);
});

test("TP-14: a running item on a group basis keeps its low end at its cost so far", () => {
  // A week of 9,500 tokens for 1 percent: the floor is 950, under the smallest cost,
  // and the start of the spent rule is 4,750, over the middle of the range.
  const group = { claude: ready(9_500), codex: ready(9_500) };
  const history = Array.from({ length: 8 }, (_, i) => task(1000 * (i + 1), "a"));
  const base = ranged(only(estimateFromSignals([item("A", "a")], history, group)));
  const spent = (base.lowPct * 9_500 + base.highPct * 9_500) / 2;
  assert.ok(spent < 0.5 * 9_500, "the cost so far is under the start of the spent rule");
  const running = ranged(only(estimateFromSignals([item("A", "a", {}, spent)], history, group)));
  assert.equal(running.basisName, "all");
  close(running.rawLow, spent);
});

test("TP-52: the percent range and the raw range of a weighted token fit come from the same factor range", () => {
  // Weighted tokens W with a raw to weighted ratio that differs from task to task.
  const rand = lcg(81);
  const ratios: number[] = [];
  const history = Array.from({ length: 14 }, (_, i) => {
    const z = 2 + 7 * rand();
    const weighted = Math.exp(3 + 0.9 * z + 0.4 * (rand() - 0.5));
    const share = rand();
    // input counts 1 and cache read counts 0.1 per token.
    const input = weighted * share;
    const cacheRead = (weighted * (1 - share)) / 0.1;
    const t = taskFrom([input, 0, 0, cacheRead, 0], `t${i % 3}`, { size: Math.expm1(z) });
    ratios.push((input + cacheRead) / t.totals.claude.weighted);
    return t;
  });
  const result = ranged(only(estimateFromSignals([item("A", "t0", { size: 700 })], history, CAL)));
  assert.equal(result.basisName, "size");
  close(result.rawHigh / result.rawLow, result.highPct / result.lowPct);
  const ratio = median(ratios);
  close(result.rawLow, result.lowPct * PER_PCT * ratio, 1e-9);
  close(result.rawHigh, result.highPct * PER_PCT * ratio, 1e-9);
});

test("TP-52: a type range gives the same factor in percent and raw tokens", () => {
  // Cache reads count 0.1 per token, so a task with w weighted tokens has 10 w raw tokens.
  const history = [
    ...[10, 20, 40, 80, 160, 320].map((w) => taskFrom([0, 0, 0, w * 10, 0], "a")),
    ...[1e5, 2e5, 4e5, 8e5, 16e5, 32e5].map((w) => taskFrom([0, 0, 0, w * 10, 0], "b")),
  ];
  const result = ranged(only(estimateFromSignals([item("A", "a")], history, CAL)));
  assert.equal(result.basisName, "type");
  close(result.rawHigh / result.rawLow, result.highPct / result.lowPct);
  close(result.rawLow, result.lowPct * PER_PCT * 10);
});

// ---------------------------------------------------------------------------
// The clamp, the rough flag, and the typical and budget costs
// ---------------------------------------------------------------------------

// Ten tasks whose size runs from 10 to 100 in steps of 10. The cost follows the
// size with a small noise that goes up and down, so the size fit beats all.
function sizeRunTasks(): EstimateTask[] {
  return Array.from({ length: 10 }, (_, i) => {
    const size = 10 * (i + 1);
    return task(Math.exp(3 + 0.9 * Math.log1p(size) + (i % 2 === 0 ? 0.15 : -0.15) + 0.01 * i), null, { size });
  });
}

type Ranged = Extract<SignalEstimate, { basis: "similar" | "wide" }>;

function sizeEstimate(history: readonly EstimateTask[], size: number): Ranged {
  return ranged(only(estimateFromSignals([item("A", null, { size })], history, CAL)));
}

// The ends and the two costs of a range that is not open, in percent of the week.
function ladderOf(estimate: Ranged): number[] {
  assert.ok(estimate.typicalPct !== null && estimate.budgetPct !== null, `${estimate.key} has no typical or budget`);
  return [estimate.lowPct, estimate.typicalPct, estimate.budgetPct, estimate.highPct];
}

function assertLadder(estimate: Ranged): void {
  const [low, typical, budget, high] = ladderOf(estimate);
  assert.ok(low !== undefined && typical !== undefined && budget !== undefined && high !== undefined);
  assert.ok(low <= typical && typical <= budget && budget <= high, `${low} ${typical} ${budget} ${high}`);
}

test("an item past the largest or under the smallest value of a feature fit gets the range of that value and reads rough, with its basis and name kept", () => {
  const history = sizeRunTasks();
  const top = sizeEstimate(history, 100);
  const above = sizeEstimate(history, 1000);
  assert.deepEqual([top.basis, top.basisName, top.rough, top.label], ["similar", "size", false, "similar"]);
  assert.deepEqual([above.basis, above.basisName, above.rough, above.label, above.open], ["similar", "size", true, "wide, low confidence", false]);
  assert.deepEqual({ ...above, rough: false, label: "similar" }, top, "the range, the costs and the count are those of the value 100");

  const bottom = sizeEstimate(history, 10);
  const below = sizeEstimate(history, 1);
  assert.equal(bottom.rough, false, "a value equal to the smallest value is not clamped");
  assert.equal(below.rough, true);
  assert.deepEqual({ ...below, rough: false, label: "similar" }, bottom);
  assert.equal(sizeEstimate(history, 55).rough, false, "a value inside the range is not clamped");
});

test("a clamped estimate writes no new log line after an unclamped line of the same fit, and its own line says similar", () => {
  const history = sizeRunTasks();
  const inside = [item("A", null, { size: 100 })];
  const past = [item("A", null, { size: 1000 })];
  const first = newLogLines(inside, [sizeEstimate(history, 100)], [], 1_000);
  const clamped = sizeEstimate(history, 1000);
  assert.deepEqual(newLogLines(past, [clamped], first, 2_000), []);
  assert.deepEqual(newLogLines(past, [clamped], [], 1_000).map((line) => [line.basis, line.basisName]), [["similar", "size"]]);
});

test("a pair item past the largest value of one feature gets the range at that largest value, reads rough and keeps the pair name", () => {
  const history = pairTasks(40, 11, 0.6, 0.6, 0.1);
  const largest = history.reduce((most, entry) => Math.max(most, entry.features["f1"] ?? 0), 0);
  const estimateAt = (f1: number): Ranged => ranged(only(estimateFromSignals([item("A", "t0", { f1, f2: 300 })], history, CAL)));
  const edge = estimateAt(largest);
  const far = estimateAt(1e12);
  assert.deepEqual([edge.basisName, edge.basis, edge.rough], ["f1+f2", "similar", false]);
  assert.deepEqual([far.basisName, far.basis, far.rough, far.label], ["f1+f2", "similar", true, "wide, low confidence"]);
  assert.deepEqual({ ...far, rough: false, label: "similar" }, edge);
});

test("a pair item past the largest value of its second feature, or under the smallest value of its first, gets the range at that value and reads rough", () => {
  const history = pairTasks(40, 11, 0.6, 0.6, 0.1);
  const valuesOf = (name: string): number[] => history.map((entry) => entry.features[name] ?? Number.NaN);
  const estimateAt = (f1: number, f2: number): Ranged => ranged(only(estimateFromSignals([item("A", "t0", { f1, f2 })], history, CAL)));

  const edge2 = estimateAt(300, Math.max(...valuesOf("f2")));
  const far2 = estimateAt(300, 1e12);
  assert.deepEqual([edge2.rough, far2.rough, far2.basisName], [false, true, "f1+f2"]);
  assert.deepEqual({ ...far2, rough: false, label: "similar" }, edge2);

  const edge1 = estimateAt(Math.min(...valuesOf("f1")), 300);
  const under1 = estimateAt(0, 300);
  assert.deepEqual([edge1.rough, under1.rough], [false, true]);
  assert.deepEqual({ ...under1, rough: false, label: "similar" }, edge1);
});

test("the all basis on costs of 1 to 10 percent gives low 1.9, typical 5.5, budget 8.2 and high 9.1", () => {
  const history = Array.from({ length: 10 }, (_, i) => task(PER_PCT * (i + 1), null));
  const result = ranged(only(estimateFromSignals([item("A", null)], history, CAL)));
  assert.equal(result.basisName, "all");
  ladderOf(result).forEach((value, index) => close(value, [1.9, 5.5, 8.2, 9.1][index] ?? Number.NaN));
});

test("a winning type group of four costs gives the typical and budget costs at the 50th and 80th percentile", () => {
  const history = [...[100_000, 110_000, 120_000, 130_000].map((w) => task(w, "a")), ...[1e7, 1.1e7, 1.2e7, 1.3e7].map((w) => task(w, "b"))];
  const result = ranged(only(estimateFromSignals([item("A", "a")], history, CAL)));
  assert.equal(result.basisName, "type");
  const [, typical, budget] = ladderOf(result);
  close((typical ?? Number.NaN) * PER_PCT, 115_000);
  close((budget ?? Number.NaN) * PER_PCT, 124_000);
});

test("the typical and budget costs of a fit are the prediction plus the 50th and 80th percentile of the sorted leave-one-out errors", () => {
  const history = sizeRunTasks();
  // The expected values come from the test line fit, not from the production helpers.
  const zs = history.map((entry) => Math.log1p(entry.features["size"] ?? Number.NaN));
  const ys = history.map(logCost);
  const errors = zs
    .map((z, i) => {
      const rest = zs.map((_, j) => j).filter((j) => j !== i);
      return at(ys, i) - lineOf(rest.map((j) => at(zs, j)), rest.map((j) => at(ys, j)))(z);
    })
    .sort((a, b) => a - b);
  assert.equal(errors.length, 10);
  const predicted = lineOf(zs, ys)(Math.log1p(55));
  // With 10 errors the low end is the smallest error: floor(0.1 * 11) = 1. The
  // percentile is linear at the place p * 9: P50 is at 4.5 and P80 is at 7.2.
  const low = Math.exp(predicted + at(errors, 0));
  const typical = Math.max(Math.exp(predicted + (at(errors, 4) + at(errors, 5)) / 2), low);
  const budget = Math.max(Math.exp(predicted + at(errors, 7) + 0.2 * (at(errors, 8) - at(errors, 7))), typical);
  const [, typicalPct, budgetPct] = ladderOf(sizeEstimate(history, 55));
  close((typicalPct ?? Number.NaN) * PER_PCT, typical);
  close((budgetPct ?? Number.NaN) * PER_PCT, budget);
});

test("every ranged estimate that is not open has its low end, typical cost, budget and high end in order, over fits, pairs and groups", () => {
  let checked = 0;
  const check = (estimate: SignalEstimate): void => {
    const result = ranged(estimate);
    if (result.open) return;
    assertLadder(result);
    checked += 1;
  };
  const sized = sizeRunTasks();
  for (const size of [0, 1, 10, 33, 55, 100, 5000, 1e12]) check(only(estimateFromSignals([item("S", null, { size })], sized, CAL)));
  const paired = pairTasks(40, 11, 0.6, 0.6, 0.1);
  for (const f1 of [1, 40, 300, 1e12]) {
    for (const f2 of [1, 300, 1e12]) check(only(estimateFromSignals([item("P", "t0", { f1, f2 })], paired, CAL)));
  }
  const grouped = [...[100, 110, 120, 130].map((w) => task(w, "a")), ...[1e4, 1.1e4, 1.2e4, 1.3e4].map((w) => task(w, "b"))];
  for (const type of ["a", "b", "z"]) check(only(estimateFromSignals([item("G", type)], grouped, CAL)));
  FIXTURE.forEach((row, index) => {
    const others = FIXTURE_TASKS.filter((_, i) => i !== index);
    const estimate = only(estimateFromSignals([{ key: row[0], tags: { type: row[2] }, features: at(FIXTURE_TASKS, index).features }], others, CAL));
    if (estimate.basis !== "none") check(estimate);
  });
  assert.ok(checked >= 40, `${checked} ranges were checked`);
});

test("an open estimate has no typical and no budget, and a running item inside its range has a typical cost of at least its cost so far", () => {
  const history = bandTasks();
  const base = bandEstimate(history);
  const [low, , , high] = ladderOf(base);
  const open = bandEstimate(history, (high ?? Number.NaN) * WEEK_PER_PCT * 1.2);
  assert.equal(open.open, true);
  assert.deepEqual([open.typicalPct, open.budgetPct], [null, null]);

  const spentAt = (low ?? Number.NaN) * WEEK_PER_PCT * 0.5 + (high ?? Number.NaN) * WEEK_PER_PCT * 0.5;
  const running = bandEstimate(history, spentAt);
  assert.equal(running.open, false);
  const [, typical, budget] = ladderOf(running);
  assert.ok((typical ?? 0) * WEEK_PER_PCT >= spentAt - 1e-9, `${typical} ${spentAt}`);
  assertLadder(running);
  assert.ok((budget ?? 0) >= (typical ?? Number.POSITIVE_INFINITY));
  // Inside the range and under the typical cost, the typical cost does not move.
  const [, baseTypical] = ladderOf(base);
  const early = bandEstimate(history, (low ?? Number.NaN) * WEEK_PER_PCT * 1.0001);
  assert.equal(ladderOf(early)[1], baseTypical);
});

test("when one of the typical and budget costs is not a finite number of percent, both are null", () => {
  // A week of 1e-300 tokens for 1 percent: a cost of 1 is 1e300 percent, and a cost of 1e9 overflows.
  const tiny = { claude: ready(1e-300), codex: ready(1e-300) };
  const history = [1, 1, 1, 1e9, 1e9].map((w) => task(w, null));
  const result = ranged(only(estimateFromSignals([item("A", null)], history, tiny)));
  assert.equal(result.basisName, "all");
  assert.ok(Number.isFinite(result.lowPct) && result.lowPct > 0);
  assert.deepEqual([result.typicalPct, result.budgetPct], [null, null]);
});

// ---------------------------------------------------------------------------
// The spent rule: an item that has used half a percent of the week or more
// (TP-44 to TP-47, TP-50, TP-51, TP-71)
// ---------------------------------------------------------------------------

// Ten finished tasks that cost 1 to 10 percent of the week of WEEK_CAL.
function percentTasks(): EstimateTask[] {
  return Array.from({ length: 10 }, (_, i) => task(WEEK_PER_PCT * (i + 1), null));
}

// The estimate of an item that has used `pct` percent of the week, or none.
function usedEstimate(history: readonly EstimateTask[], pct: number | undefined): SignalEstimate {
  return only(estimateFromSignals([item("A", null, {}, pct === undefined ? undefined : pct * WEEK_PER_PCT)], history, WEEK_CAL));
}

test("TP-44: an item that has used 6 percent is on the spent basis, with the costs of the tasks from 6 percent up", () => {
  const result = ranged(usedEstimate(percentTasks(), 6));
  assert.deepEqual(
    [result.basis, result.basisName, result.count, result.open, result.rough, result.label],
    ["wide", BASIS_SPENT, 5, false, true, "wide, low confidence"],
  );
  // The 10th, 50th, 80th and 90th percentile of 6, 7, 8, 9 and 10.
  ladderOf(result).forEach((value, index) => close(value, [6.4, 8, 9.2, 9.6][index] ?? Number.NaN));
  assert.ok(result.rawLow > 0);
});

test("TP-71: a spent row has a raw low end above 0, and the factor between its raw ends is the factor between its weighted ends", () => {
  const result = ranged(usedEstimate(percentTasks(), 6));
  assert.ok(result.rawLow > 0 && result.rawHigh > result.rawLow);
  close(result.rawHigh / result.rawLow, result.weightedHigh / result.weightedLow);
});

test("TP-71: the raw ratio of a spent row is the middle ratio of all finished tasks, not of the tasks over the cost so far", () => {
  // The five tasks under 6 percent have 1 raw token for each weighted token, the five over it have 10
  // (cache reads count 0.1 per token).
  const history = Array.from({ length: 10 }, (_, i) => {
    const weighted = WEEK_PER_PCT * (i + 1);
    return i < 5 ? taskFrom([weighted, 0, 0, 0, 0], null) : taskFrom([0, 0, 0, weighted * 10, 0], null);
  });
  const result = ranged(usedEstimate(history, 6));
  assert.equal(result.basisName, BASIS_SPENT);
  close(result.rawLow, result.weightedLow * 5.5);
  close(result.rawHigh, result.weightedHigh * 5.5);
});

test("the spent rule uses no floor: a history with every task under the floor still gives the spent basis", () => {
  const history = [task(FLOOR / 2, null), task(FLOOR / 3, null), task(FLOOR / 4, null)];
  assert.equal(usedEstimate(history, undefined).basis, "none", "the control: the fits leave out every task");
  const result = ranged(usedEstimate(history, 1));
  assert.deepEqual([result.basisName, result.count, result.open], [BASIS_SPENT, 0, true]);
});

test("the raw ratio of a spent row is the middle ratio of all finished tasks, also those under the floor", () => {
  // Six tasks under the floor have 10 raw tokens for each weighted token (cache reads count 0.1 per
  // token). Five tasks of 2 to 6 percent have 1. With a floor the middle ratio would be 1, and without
  // one it is 10.
  const small = [2, 3, 4, 5, 6, 7].map((divisor) => taskFrom([0, 0, 0, (FLOOR / divisor) * 10, 0], null));
  const large = [2, 3, 4, 5, 6].map((pct) => task(WEEK_PER_PCT * pct, null));
  const result = ranged(usedEstimate([...small, ...large], 1));
  assert.deepEqual([result.basisName, result.count, result.open], [BASIS_SPENT, 5, false]);
  close(result.rawLow, result.weightedLow * 10);
  close(result.rawHigh, result.weightedHigh * 10);
});

test("TP-45: with fewer than 5 tasks at or over the cost so far the range is open from the cost so far, with no typical and no budget", () => {
  const history = percentTasks();
  const nine = ranged(usedEstimate(history, 9.5));
  assert.deepEqual([nine.basis, nine.basisName, nine.count, nine.open], ["wide", BASIS_SPENT, 1, true]);
  close(nine.lowPct, 9.5);
  assert.deepEqual([nine.highPct, nine.weightedHigh, nine.rawHigh], [nine.lowPct, nine.weightedLow, nine.rawLow]);
  assert.deepEqual([nine.typicalPct, nine.budgetPct], [null, null]);
  // Four tasks are at or over 6.5 percent: still open. Five are at or over 6 percent: closed.
  assert.deepEqual([ranged(usedEstimate(history, 6.5)).open, ranged(usedEstimate(history, 6.5)).count], [true, 4]);
  assert.deepEqual([ranged(usedEstimate(history, 6)).open, ranged(usedEstimate(history, 6)).count], [false, 5]);
  // No task is at or over 11 percent: open, with a count of 0.
  const none = ranged(usedEstimate(history, 11));
  assert.deepEqual([none.basisName, none.count, none.open], [BASIS_SPENT, 0, true]);
});

test("TP-46: a cost so far of 0.4 percent changes nothing, and exactly 0.5 percent starts the rule over all ten tasks", () => {
  const history = percentTasks();
  assert.deepEqual(usedEstimate(history, 0.4), usedEstimate(history, undefined));
  const start = ranged(usedEstimate(history, 0.5));
  assert.deepEqual([start.basisName, start.count, start.open], [BASIS_SPENT, 10, false]);
  ladderOf(start).forEach((value, index) => close(value, [1.9, 5.5, 8.2, 9.1][index] ?? Number.NaN));
});

test("TP-46: a cost so far that is not a finite number changes nothing", () => {
  const history = percentTasks();
  const base = usedEstimate(history, undefined);
  for (const spent of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.deepEqual(only(estimateFromSignals([item("A", null, {}, spent)], history, WEEK_CAL)), base, String(spent));
  }
});

test("TP-47: a cost so far of 1 percent with no finished task keeps no basis, also with a ready week", () => {
  assert.equal(usedEstimate([], 1).basis, "none");
  // A task with no cost is not a checked task.
  assert.equal(usedEstimate([task(0, null), task(0, null), task(0, null)], 1).basis, "none");
});

test("TP-47: with two finished tasks and no fit, an item over the start value still gets the spent basis, open", () => {
  const result = ranged(usedEstimate([task(WEEK_PER_PCT, null), task(3 * WEEK_PER_PCT, null)], 2));
  assert.deepEqual([result.basisName, result.count, result.open], [BASIS_SPENT, 1, true]);
});

test("TP-50: the first spent pass writes one line with wide, spent and the stage run, and a larger cost so far writes none", () => {
  const history = percentTasks();
  const itemsAt = (pct: number): EstimateItem[] => [item("A", null, {}, pct * WEEK_PER_PCT)];
  const linesAt = (pct: number, written: readonly EstimateLogLine[], atMs: number): readonly EstimateLogLine[] =>
    newLogLines(itemsAt(pct), estimateFromSignals(itemsAt(pct), history, WEEK_CAL), written, atMs);
  const first = linesAt(0.4, [], 1_000);
  assert.deepEqual(first.map((line) => [line.basis, line.basisName, line.stage]), [["wide", BASIS_ALL, null]]);

  const started = linesAt(6, first, 2_000);
  assert.deepEqual(started.map((line) => [line.basis, line.basisName, line.stage]), [["wide", BASIS_SPENT, "run"]]);
  const [line] = started;
  assert.ok(line !== undefined && line.basis !== "none");
  close(line.low, 6.4 * WEEK_PER_PCT);
  close(line.high, 9.6 * WEEK_PER_PCT);

  const written = [...first, ...started];
  assert.deepEqual(linesAt(6.2, written, 3_000), [], "a larger cost so far");
  assert.deepEqual(linesAt(9.5, written, 4_000), [], "a larger cost so far, now an open range");
});

test("TP-51: an item with the stage tag plan, or with no stage tag, gets the stage run on its spent line", () => {
  const history = percentTasks();
  const stageOfLine = (candidate: EstimateItem): readonly (string | null)[] =>
    newLogLines([candidate], estimateFromSignals([candidate], history, WEEK_CAL), [], 1_000).map((line) => line.stage);
  assert.deepEqual(stageOfLine({ ...staged("A", "plan"), spent: 6 * WEEK_PER_PCT }), ["run"]);
  assert.deepEqual(stageOfLine({ ...item("A", null), spent: 6 * WEEK_PER_PCT }), ["run"]);
  // Under the start value the line keeps the stage tag of the item.
  assert.deepEqual(stageOfLine({ ...staged("A", "plan"), spent: 0.4 * WEEK_PER_PCT }), ["plan"]);
});

// ---------------------------------------------------------------------------
// TP-43, TP-65, TP-66: scores
// ---------------------------------------------------------------------------

test("TP-43: the all candidate scores exactly one", () => {
  const all = candidateOf(scoreCandidates(FIXTURE_TASKS, "claude"), { kind: "all" });
  assert.ok(all !== undefined);
  assert.equal(all.score, 1);
  assert.equal(all.count, 30);
});

test("TP-43: each candidate score is its leave-one-out error over the all error on its own tasks", () => {
  const candidates = scoreCandidates(FIXTURE_TASKS, "claude");
  const types = ["bug", "tech-debt", "feature", "documentation"];
  for (const type of types) {
    const indices = FIXTURE_TASKS.flatMap((t, i) => (t.tags["type"] === type ? [i] : []));
    const expected = bruteScore(FIXTURE_TASKS, indices, (rest) => median(rest.map((j) => logCost(at(FIXTURE_TASKS, j)))));
    const found = candidateOf(candidates, { kind: "type", type });
    assert.ok(found !== undefined, type);
    close(found.score, expected, 1e-9);
    assert.equal(found.count, indices.length);
  }
  assert.equal(candidateOf(candidates, { kind: "type", type: "testing" }), undefined);

  for (const feature of FIXTURE_FEATURES) {
    const indices = FIXTURE_TASKS.flatMap((t, i) => (Object.hasOwn(t.features, feature) ? [i] : []));
    const zOf = (i: number): number => Math.log1p(at(FIXTURE_TASKS, i).features[feature] ?? Number.NaN);
    const expected = bruteScore(FIXTURE_TASKS, indices, (rest, i) =>
      lineOf(rest.map(zOf), rest.map((j) => logCost(at(FIXTURE_TASKS, j))))(zOf(i)),
    );
    const found = candidateOf(candidates, { kind: "single", feature });
    assert.ok(found !== undefined, feature);
    close(found.score, expected, 1e-9);
    assert.equal(found.count, indices.length);
  }
  assert.ok(candidates.every((c) => Number.isFinite(c.score) && c.score >= 0));
});

test("TP-65: a type candidate is scored against the all prediction on its own tasks and wins when its group is tighter", () => {
  // Two types with costs far apart and tight inside each type.
  const history = [
    ...[100, 103, 98, 101, 99, 102].map((w) => task(w, "small")),
    ...[10_000, 10_300, 9_800, 10_100, 9_900, 10_200].map((w) => task(w, "large")),
  ];
  const candidates = scoreCandidates(history, "claude");
  const small = candidateOf(candidates, { kind: "type", type: "small" });
  assert.ok(small !== undefined);
  assert.ok(small.score < 0.1, `score ${small.score}`);
  const result = ranged(only(estimateFromSignals([item("A", "small")], history, CAL)));
  assert.equal(result.basisName, "type");
  assert.equal(result.count, 6);
  // The range is the 10th to 90th percentile of the group cost.
  assert.ok(result.rawLow >= 98 && result.rawHigh <= 103);
  // A type nobody has done falls back to all.
  assert.equal(only(estimateFromSignals([item("B", "other")], history, CAL)).basisName, "all");
});

test("TP-66: a candidate whose divisor is zero is dropped, and no score is NaN", () => {
  // Seven tasks cost the same, so the all error on them is zero. Three others differ.
  const history = [...Array.from({ length: 7 }, () => task(500, "flat")), task(50, "wild"), task(5_000, "wild"), task(90_000, "wild")];
  const candidates = scoreCandidates(history, "claude");
  assert.equal(candidateOf(candidates, { kind: "type", type: "flat" }), undefined);
  assert.ok(candidateOf(candidates, { kind: "type", type: "wild" }) !== undefined);
  assert.ok(candidates.every((c) => Number.isFinite(c.score)));
});

test("TP-66: when every task costs the same no candidate qualifies, and the item has no basis", () => {
  const history = Array.from({ length: 12 }, (_, i) => task(700, `t${i % 3}`, { size: 10 + i }));
  assert.deepEqual(scoreCandidates(history, "claude"), []);
  assert.equal(only(estimateFromSignals([item("A", "t0", { size: 50 })], history, CAL)).basis, "none");
});

test("TP-66: the all candidate needs a leave-one-out error above zero, so an item that no other candidate fits has no basis", () => {
  // Seven of ten tasks cost the same, so the middle all error is zero and the all score has no divisor.
  const history = [...Array.from({ length: 7 }, () => task(500, "flat")), task(50, "wild"), task(5_000, "wild"), task(90_000, "wild")];
  assert.equal(candidateOf(scoreCandidates(history, "claude"), { kind: "all" }), undefined);
  assert.equal(only(estimateFromSignals([item("A", "other")], history, CAL)).basis, "none");
});

test("TP-66: a score is null when its divisor is zero or not finite", () => {
  assert.equal(scoreRatio(1, 0), null);
  assert.equal(scoreRatio(0, 0), null);
  assert.equal(scoreRatio(1, Number.NaN), null);
  assert.equal(scoreRatio(1, Number.POSITIVE_INFINITY), null);
  assert.equal(scoreRatio(Number.NaN, 2), null);
  assert.equal(scoreRatio(1, 2), 0.5);
  assert.equal(scoreRatio(0, 2), 0);
});

// ---------------------------------------------------------------------------
// TP-51: no state between calls
// ---------------------------------------------------------------------------

test("TP-51: two estimate calls on the same input give the same result, whatever ran between them", () => {
  const history = [...sizeTasks(20, 91), ...plainTasks(5, 92)];
  const items = [item("A", "t0", { size: 300 }), item("B", "t1"), item("C", "t2", { size: 12_000 })];
  const before = JSON.stringify([items, history]);
  const first = estimateFromSignals(items, history, CAL);
  estimateFromSignals([item("Z", "t0", { f1: 5 })], pairTasks(45, 93, 0.6, 0.6, 0.1), CAL);
  const second = estimateFromSignals(items, history, CAL);
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify([items, history]), before);
  assert.deepEqual(first.map((e) => e.key), ["A", "B", "C"]);
});

// ---------------------------------------------------------------------------
// The estimate log lines and the self-check: TP-23, TP-27, TP-28, TP-47, TP-63, TP-64
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const SEPTEMBER_1 = Date.UTC(2026, 8, 1);
const LOG_NOW = SEPTEMBER_1 + 70 * DAY_MS;

// The time `n` days after 1 September 2026, UTC.
function day(n: number): number {
  return SEPTEMBER_1 + n * DAY_MS;
}

// A log line with a wide range.
function logged(key: string, atMs: number, range: readonly [number, number] = [100, 400], over: Partial<RangedLogLine> = {}): RangedLogLine {
  return { at: atMs, key, basis: "wide", basisName: "all", features: [], stage: null,
    low: range[0], high: range[1], estimator: ESTIMATOR_VERSION, typical: null, ...over };
}

// A log line with no basis.
function loggedNone(key: string, atMs: number, stage: string | null = null): NoBasisLogLine {
  return { at: atMs, key, basis: "none", basisName: "none", features: [], stage,
    low: null, high: null, estimator: ESTIMATOR_VERSION, typical: null };
}

// An open item that carries a stage tag.
function staged(key: string, stage: string, features: Record<string, number> = {}): EstimateItem {
  return { key, tags: { stage }, features };
}

function finishedTask(label: string, start: number, end: number, weighted: number): FinishedTask {
  return { label, start, end, totals: { claude: flatTotals([weighted, 0, 0, 0, 0]), codex: flatTotals([0, 0, 0, 0, 0]) } };
}

// The estimate that the log line of a key would come from.
function estimateOf(key: string, basisName: string, low = 100, high = 400): SignalEstimate {
  if (basisName === "none") return { key, subscription: "claude", basis: "none", basisName: "none", label: "no basis yet" };
  const wide = basisName === "all" || basisName === "type";
  return {
    key,
    subscription: "claude",
    basis: wide ? "wide" : "similar",
    basisName,
    label: wide ? "wide, low confidence" : "similar",
    lowPct: low / PER_PCT,
    highPct: high / PER_PCT,
    rawLow: low,
    rawHigh: high,
    weightedLow: low,
    weightedHigh: high,
    count: 9,
    open: false,
    rough: false,
    typicalPct: low / PER_PCT,
    budgetPct: high / PER_PCT,
  };
}

test("TP-18: absent, null and explicit version 1 count as one basis until the version changes", () => {
  const legacy: RangedLogLine = {
    at: day(1), key: "A", basis: "wide", basisName: "all", features: [], stage: null, low: 100, high: 400,
  };
  const old = [legacy, { ...legacy, at: day(2), estimator: null }, { ...legacy, at: day(3), estimator: 1 }];
  const fresh = newLogLines([item("A", null), item("A", null)], [estimateOf("A", "all"), estimateOf("A", "all")], old, LOG_NOW);
  assert.deepEqual(fresh, [{ ...legacy, at: LOG_NOW, basisProject: null, estimator: ESTIMATOR_VERSION, typical: null }]);
  assert.deepEqual(settledLines([...old, ...fresh]), [legacy, ...fresh]);
});

test("version five replaces a version four basis once and ignores later numeric changes", () => {
  const entries = [item("A", null)];
  const old = [{ ...logged("A", day(1)), estimator: 4, basisProject: null }];
  const estimates = [estimateOf("A", "all")];
  const first = newLogLines(entries, estimates, old, LOG_NOW);
  assert.deepEqual(first.map((line) => line.estimator), [5]);
  for (let pass = 1; pass <= 10; pass++) {
    const factor = 1 + pass / 10;
    const moved = [estimateOf("A", "all", 100 * factor, 400 * factor)];
    assert.deepEqual(newLogLines(entries, moved, [...old, ...first], LOG_NOW + pass * DAY_MS), []);
  }
});

test("TP-19: a second pass at the same estimator version and basis adds no line", () => {
  const items = [item("A", null)];
  const estimates = [estimateOf("A", "all")];
  const first = newLogLines(items, estimates, [], LOG_NOW);
  assert.deepEqual(first, [{ ...logged("A", LOG_NOW), basisProject: null, estimator: ESTIMATOR_VERSION, typical: null }]);
  assert.deepEqual(newLogLines(items, estimates, first, LOG_NOW + DAY_MS), []);
});

test("TP-21: the log uses the weighted typical cost raised to the low end", () => {
  const history = bandTasks();
  const base = bandEstimate(history);
  assert.ok(base.typicalPct !== null);
  const spent = base.typicalPct * WEEK_PER_PCT + 1;
  assert.ok(spent < base.weightedHigh);
  const running = item("A", "t0", { size: BAND_SIZE }, spent);
  const [line] = newLogLines([running], [bandEstimate(history, spent)], [], LOG_NOW);
  assert.deepEqual(line, {
    ...logged("A", LOG_NOW, [spent, base.weightedHigh]),
    basis: "similar", basisName: "size", features: ["size"], basisProject: null, estimator: ESTIMATOR_VERSION, typical: spent,
  });
});

test("TP-21: a change to the typical cost alone adds no line", () => {
  const items = [item("A", null)];
  const estimate = ranged(estimateOf("A", "all"));
  const first = { ...estimate, weightedTypical: 200 };
  const moved = { ...estimate, weightedTypical: 300 };
  const initial = newLogLines(items, [first], [], LOG_NOW);
  assert.deepEqual(initial, [{ ...logged("A", LOG_NOW), basisProject: null, estimator: ESTIMATOR_VERSION, typical: 200 }]);
  assert.deepEqual(newLogLines(items, [moved], initial, LOG_NOW + DAY_MS), []);
});

test("TP-23: open estimates and estimates with no basis log a null typical cost", () => {
  const open = { ...ranged(estimateOf("A", "all", 400, 400)), open: true, weightedTypical: 400 };
  const none = estimateOf("B", "none");
  assert.deepEqual(newLogLines([item("A", null), item("B", null)], [open, none], [], LOG_NOW), [
    { ...logged("A", LOG_NOW, [400, 400]), basisProject: null, estimator: ESTIMATOR_VERSION, typical: null },
    { ...loggedNone("B", LOG_NOW), basisProject: null, estimator: ESTIMATOR_VERSION, typical: null },
  ]);
});

test("TP-66: an invalid typical cost is null on a new basis line", () => {
  const items = [item("A", null)];
  const estimate = ranged(estimateOf("A", "all"));
  const old = [logged("A", day(1), [100, 400], { basisName: "type" })];
  for (const weightedTypical of [99, 401, Infinity, NaN]) {
    const invalid = { ...estimate, weightedTypical };
    const lines = newLogLines(items, [invalid], old, LOG_NOW);
    assert.deepEqual(lines, [{ ...logged("A", LOG_NOW), basisProject: null, estimator: ESTIMATOR_VERSION, typical: null }]);
  }
});

test("TP-23: a line is written only when the key, the basis or the feature names change", () => {
  const items = [item("A", null, { size: 5 }), item("B", null)];
  const first = newLogLines(items, [estimateOf("A", "size", 100, 400), estimateOf("B", "all", 10, 20)], [], LOG_NOW);
  assert.deepEqual(first, [
    { ...logged("A", LOG_NOW), basis: "similar", basisName: "size", features: ["size"], basisProject: null },
    { ...logged("B", LOG_NOW, [10, 20]), basisProject: null },
  ]);

  const same = [estimateOf("A", "size", 50, 900), estimateOf("B", "all", 10, 20)];
  assert.deepEqual(newLogLines(items, same, first, LOG_NOW + DAY_MS), [], "a moved range and moved values are no change");
  assert.deepEqual(newLogLines([item("A", null, { size: 9000 }), item("B", null)], same, first, LOG_NOW + DAY_MS), []);

  const renamed = newLogLines(items, [estimateOf("A", "type"), estimateOf("B", "all")], first, LOG_NOW + DAY_MS);
  assert.deepEqual(renamed.map((l) => [l.key, l.basis, l.basisName]), [["A", "wide", "type"]]);
  const lost = newLogLines(items, [estimateOf("A", "none"), estimateOf("B", "all")], first, LOG_NOW + DAY_MS);
  assert.deepEqual(lost, [{ ...loggedNone("A", LOG_NOW + DAY_MS), features: ["size"], basisProject: null }]);
  const moreNames = newLogLines([item("A", null, { size: 5, churn: 3 }), item("B", null)], same, first, LOG_NOW + DAY_MS);
  assert.deepEqual(moreNames.map((l) => [l.key, l.features]), [["A", ["churn", "size"]]]);
  const newKey = newLogLines([...items, item("C", null)], [...same, estimateOf("C", "all")], first, LOG_NOW + DAY_MS);
  assert.deepEqual(newKey.map((l) => l.key), ["C"]);
});

test("TP-23: a change of the basis name only, inside one basis word, writes one new line, and a repeat writes none", () => {
  const items = [item("A", null, { size: 5 })];
  const first = newLogLines(items, [estimateOf("A", "size")], [], LOG_NOW);
  assert.deepEqual(first.map((l) => [l.basis, l.basisName]), [["similar", "size"]]);

  const renamed = newLogLines(items, [estimateOf("A", "churn")], first, LOG_NOW + DAY_MS);
  assert.deepEqual(renamed.map((l) => [l.key, l.basis, l.basisName, l.features]), [["A", "similar", "churn", ["size"]]]);

  const repeat = newLogLines(items, [estimateOf("A", "churn")], [...first, ...renamed], LOG_NOW + 2 * DAY_MS);
  assert.deepEqual(repeat, []);
});

test("TP-23: a line is compared with the last line of its key in the log, and one key gets one line in a call", () => {
  const history = [logged("A", day(1), [1, 2], { basisName: "size", basis: "similar" }), logged("A", day(2), [1, 2])];
  const items = [item("A", null)];
  assert.deepEqual(newLogLines(items, [estimateOf("A", "all")], history, LOG_NOW), [], "the last line says all");
  assert.equal(newLogLines(items, [estimateOf("A", "size")], history, LOG_NOW).length, 1, "the first line is not the one to compare with");
  const twice = newLogLines([item("D", null), item("D", null)], [estimateOf("D", "all"), estimateOf("D", "all")], [], LOG_NOW);
  assert.equal(twice.length, 1);
});

test("a line stores the stage tag of its item on a ranged line and on a line with no basis, and stage null without a tag", () => {
  const items = [staged("A", "issue", { size: 5 }), staged("B", "plan"), item("C", null)];
  const estimates = [estimateOf("A", "size"), estimateOf("B", "none"), estimateOf("C", "all")];
  const lines = newLogLines(items, estimates, [], LOG_NOW);
  assert.deepEqual(lines.map((l) => [l.key, l.basis, l.stage]), [
    ["A", "similar", "issue"],
    ["B", "none", "plan"],
    ["C", "wide", null],
  ]);
});

test("a stage change with the same basis writes one new line, and a repeat in the same stage writes none", () => {
  const estimates = [estimateOf("A", "size")];
  const first = newLogLines([staged("A", "issue", { size: 5 })], estimates, [], LOG_NOW);
  assert.equal(first.length, 1);
  const moved = newLogLines([staged("A", "plan", { size: 5 })], estimates, first, LOG_NOW + DAY_MS);
  assert.deepEqual(moved.map((l) => [l.key, l.basisName, l.stage]), [["A", "size", "plan"]]);
  const repeat = newLogLines([staged("A", "plan", { size: 5 })], estimates, [...first, ...moved], LOG_NOW + 2 * DAY_MS);
  assert.deepEqual(repeat, []);
  const dropped = newLogLines([{ key: "A", tags: {}, features: { size: 5 } }], estimates, [...first, ...moved], LOG_NOW + 2 * DAY_MS);
  assert.deepEqual(dropped.map((l) => l.stage), [null], "an item that loses its tag is a stage change to null");
});

test("TP-121: each change between shared and project scope writes one line, but a repeat writes none", () => {
  const items = [{ ...item("A", null), tags: { project: "alpha" } }];
  const shared = logged("A", LOG_NOW);
  const estimate = estimateOf("A", "all");
  const projectEstimate = { ...estimate, basisProject: "alpha" };
  const moved = newLogLines(items, [projectEstimate], [shared], LOG_NOW + DAY_MS);
  assert.deepEqual(moved, [{ ...shared, at: LOG_NOW + DAY_MS, basisProject: "alpha" }]);

  const history = [shared, ...moved];
  assert.deepEqual(newLogLines(items, [projectEstimate], history, LOG_NOW + 2 * DAY_MS), []);
  const back = newLogLines(items, [estimate], history, LOG_NOW + 3 * DAY_MS);
  assert.deepEqual(back, [{ ...shared, at: LOG_NOW + 3 * DAY_MS, basisProject: null }]);
  assert.deepEqual(newLogLines(items, [estimate], [shared], LOG_NOW + 3 * DAY_MS), []);
});

test("an item with no stage tag keeps its line when the log holds a line with stage null", () => {
  const first = newLogLines([item("A", null, { size: 5 })], [estimateOf("A", "size")], [], LOG_NOW);
  assert.deepEqual(newLogLines([item("A", null, { size: 5 })], [estimateOf("A", "size")], first, LOG_NOW + DAY_MS), []);
});

test("a stage that the tag object only inherits reads as stage null", () => {
  const tags: Record<string, string> = Object.create({ stage: "plan" }) as Record<string, string>;
  const [line] = newLogLines([{ key: "A", tags, features: {} }], [estimateOf("A", "all")], [], LOG_NOW);
  assert.equal(line?.stage, null);
});

test("the stage labels __proto__, constructor and toString are stored as the stage of the line and change no prototype", () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort();
  for (const label of ["__proto__", "constructor", "toString"]) {
    const [line] = newLogLines([staged("A", label)], [estimateOf("A", "all")], [], LOG_NOW);
    assert.equal(line?.stage, label);
    assert.ok(line !== undefined && Object.hasOwn(line, "stage"));
  }
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
});

// Labels K0.. each with one window of the given cost and one line before it ends.
function checkedTasks(costs: readonly number[], range: readonly [number, number] = [100, 400]): { lines: RangedLogLine[]; tasks: FinishedTask[] } {
  const lines = costs.map((_, i) => logged(`K${i}`, day(1 + i), range));
  const tasks = costs.map((cost, i) => finishedTask(`K${i}`, day(2 + i), day(3 + i), cost));
  return { lines, tasks };
}

test("the Claude check excludes old units at the top level, by stage and by project", () => {
  const { lines, tasks } = checkedTasks([200, 200, 200, 200, 200]);
  const old = lines.flatMap((line) => [
    { ...line, estimator: 4, stage: "plan" },
    { ...line, estimator: null, stage: "issue" },
  ]);
  const check = selfCheck(old, tasks.map((task) => ({ ...task, tags: { project: "alpha" } })));
  assert.deepEqual([check.scored, check.stages.size, check.projects.size], [0, 0, 0]);
});

test("a price correction can move finished costs out of their first ranges", () => {
  const { lines, tasks } = checkedTasks([200, 200, 200, 200, 200]);
  const input = [200, 0, 0, 0, 0];
  const weighted = costOf("claude", input, new Map([["claude-haiku-5-5", input]]));
  const corrected = tasks.map((task) => ({ ...task, totals: { ...task.totals, claude: { ...task.totals.claude, weighted } } }));
  const first = lines.map((line) => ({ ...line, estimator: 5 }));
  assert.equal(selfCheck(first, tasks).hitRate, 1);
  assert.equal(selfCheck(first, corrected).hitRate, 0);
});

test("TP-28: four scored tasks give nulls and five scored tasks give the hit rate and the error factor", () => {
  // Range 100 to 400 has the middle 200. The factors are 1, 4, 4, 2 and 2, so the median is 2.
  const { lines, tasks } = checkedTasks([200, 800, 50, 400, 100]);
  const five = selfCheck(lines, tasks);
  assert.equal(five.scored, 5);
  close(five.hitRate ?? Number.NaN, 3 / 5);
  close(five.errorFactor ?? Number.NaN, 2);

  const four = selfCheck(lines.slice(0, 4), tasks.slice(0, 4));
  assert.deepEqual([four.scored, four.hitRate, four.errorFactor], [4, null, null]);
  assert.deepEqual([selfCheck([], []).scored, selfCheck([], []).hitRate], [0, null]);
});

test("TP-28: the ends of the range are hits, and the error factor reads the same above and below the middle", () => {
  const { lines, tasks } = checkedTasks([100, 400, 100, 400, 100]);
  const result = selfCheck(lines, tasks);
  assert.equal(result.hitRate, 1);
  close(result.errorFactor ?? Number.NaN, 2);
  const out = checkedTasks([50, 50, 50, 800, 800]);
  const missed = selfCheck(out.lines, out.tasks);
  assert.equal(missed.hitRate, 0);
  close(missed.errorFactor ?? Number.NaN, 4);
});

test("TP-28: a line with no basis and a task with no cost are linked but not scored", () => {
  const { lines, tasks } = checkedTasks([200, 200, 200, 200, 200, 0, 200]);
  const withNone = lines.map((l, i) => (i === 6 ? loggedNone(l.key, l.at) : l));
  const result = selfCheck(withNone, tasks);
  assert.equal(result.scored, 5, "the zero cost and the line with no basis are left out");
  assert.equal(result.hitRate, 1);
});

test("TP-27: a line links to the first window with its label that ends after the log time, and each window counts once", () => {
  const lines: EstimateLogLine[] = [];
  const tasks: FinishedTask[] = [];
  for (let i = 0; i < 5; i += 1) {
    const key = `K${i}`;
    // Window one costs 200, window two costs 5000.
    tasks.push(finishedTask(key, day(2), day(3), 200), finishedTask(key, day(6), day(7), 5000));
    // Before window one ends: a wrong early line, then the right one. Between the windows: the same.
    lines.push(logged(key, day(0.5), [1, 2]), logged(key, day(1), [100, 400]));
    lines.push(logged(key, day(4), [1, 2]), logged(key, day(5), [4000, 6000]));
  }
  const result = selfCheck(lines, tasks);
  assert.equal(result.scored, 10, "twenty lines, ten windows");
  assert.equal(result.hitRate, 1, "the last line before a window ends is the one that counts");
});

test("TP-27: a line written after the last window of its label ended links to nothing", () => {
  const { tasks } = checkedTasks([200, 200, 200, 200, 200]);
  const late = tasks.map((task) => logged(task.label, task.end + 1));
  const result = selfCheck(late, tasks);
  assert.deepEqual([result.scored, result.hitRate], [0, null]);
});

test("TP-28: only the thirty most recent finished tasks are scored", () => {
  const { lines, tasks } = checkedTasks(Array.from({ length: 31 }, () => 200));
  const result = selfCheck(lines, tasks);
  assert.equal(result.scored, 30);
  const shuffled = selfCheck([...lines].reverse(), [...tasks].reverse());
  assert.deepEqual(shuffled, result, "the order of the input does not matter");
});

test("TP-124: project checks use the global thirty tasks and give null metrics under five scores", () => {
  const { lines, tasks } = checkedTasks(Array.from({ length: 32 }, (_, i) => i === 11 ? 0 : 200));
  const projects = [...Array<string>(7).fill("alpha"), ...Array<string>(4).fill("beta"), ...Array<string>(21).fill("gamma")];
  const tagged = tasks.map((task, i) => ({ ...task, tags: { project: at(projects, i) } }));
  const latestSpent = logged("K2", day(4), [1, 2], { basisName: BASIS_SPENT, stage: "run" });
  const check = selfCheck([...lines, latestSpent], tagged);
  const alpha = lines.slice(2, 7).map((line, i) => ({ line, task: at(tasks, i + 2) }));
  assert.equal(check.scored, 29);
  assert.deepEqual(check.projects.get("alpha"), checkOf(alpha, "claude"));
  assert.deepEqual(check.projects.get("beta"), { ...EMPTY_CHECK, scored: 4 });
  assert.equal(check.projects.get("gamma")?.scored, 20);
});

test("TP-125: project checks keep the eight most scored projects, with ties and output in text order", () => {
  const projects = ["gamma9", "gamma8", "gamma7", "gamma6", "gamma5", "gamma4", "gamma3", "gamma2", "gamma1", "gamma0", "gamma9", "gamma8", null];
  const { lines, tasks } = checkedTasks(projects.map(() => 200));
  const tagged = tasks.map((task, i) => {
    const project = at(projects, i);
    return project === null ? task : { ...task, tags: { project } };
  });
  const check = selfCheck(lines, tagged);
  assert.equal(check.scored, 13);
  assert.deepEqual([...check.projects.keys()], [
    "gamma0", "gamma1", "gamma2", "gamma3", "gamma4", "gamma5", "gamma8", "gamma9",
  ]);
});

test("TP-126: no scored project gives an empty map and does not change the keep time", () => {
  const { lines, tasks } = checkedTasks([0, ...Array.from({ length: 29 }, () => 200)]);
  const finished = tasks.map((task, i) => i === 0 ? { ...task, tags: { project: "alpha" } } : task);
  const scoped = lines.map((line, i) => i === 1 ? { ...line, basisProject: "beta" } : line);
  const input = { lines: scoped, finished, damaged: false, openKeys: [], windows: [] };
  assert.deepEqual(selfCheck(scoped, finished).projects, new Map());
  assert.equal(keepTime(input), day(1));
  assert.equal(keepTime({ ...input, damaged: true }), null);
});

test("TP-129: a reused label scores by each task's own tags, but mismatched scope scores only at the top level", () => {
  const tasks = [
    { ...finishedTask("K", day(2), day(3), 200), tags: { project: "alpha", repo: "beta" } },
    { ...finishedTask("K", day(6), day(7), 200), tags: { repo: "beta" } },
  ];
  const lines = [logged("K", day(1), [100, 400], { stage: "plan" }), logged("K", day(4), [100, 400], { basisProject: "beta", stage: "plan" })];
  const both = selfCheck(lines, tasks);
  assert.deepEqual([both.projects.get("alpha")?.scored, both.projects.get("beta")?.scored], [1, 1]);
  assert.equal(both.stages.get("plan")?.scored, 2);

  const mismatch = logged("K", day(5), [1, 2], { basisProject: "alpha", stage: "plan" });
  const check = selfCheck([...lines, mismatch], tasks);
  assert.equal(check.scored, 2);
  assert.deepEqual([...check.projects.entries()], [["alpha", { ...EMPTY_CHECK, scored: 1 }]]);
  assert.equal(check.stages.get("plan")?.scored, 1);
});

test("TP-134: a shuffle preserves the complete self-check with project keys", () => {
  const projects = ["__proto__", "constructor", "toString"];
  const { lines, tasks } = checkedTasks(Array.from({ length: 15 }, (_, i) => i % 2 === 0 ? 200 : 500));
  const tagged = tasks.map((task, i) => ({ ...task, tags: { project: at(projects, i % projects.length) } }));
  const check = selfCheck(lines, tagged);
  assert.deepEqual([...check.projects.keys()], projects);
  assert.deepEqual(selfCheck([...lines].reverse(), [...tagged].reverse()), check);
});

// The 2.5% and 97.5% quantiles of a Binomial(n, 4/5) count, from the probabilities as
// floating point numbers. It is an independent check of the exact integer rule.
function floatBand(n: number): { low: number; high: number } {
  let row = [1];
  for (let i = 0; i < n; i += 1) row = Array.from({ length: i + 2 }, (_, j) => (row[j - 1] ?? 0) + (row[j] ?? 0));
  let cumulative = 0;
  let low = -1;
  let high = -1;
  row.forEach((choose, k) => {
    cumulative += choose * 0.8 ** k * 0.2 ** (n - k);
    if (low < 0 && cumulative >= 0.025) low = k;
    if (high < 0 && cumulative >= 0.975) high = k;
  });
  return { low: low / n, high: high / n };
}

test("the band of the hit rate is the exact 2.5% and 97.5% quantile of a count with chance 4/5, divided by the tasks", () => {
  assert.deepEqual(hitRateBand(5), { low: 0.4, high: 1 });
  assert.deepEqual(hitRateBand(10), { low: 0.5, high: 1 });
  assert.deepEqual(hitRateBand(30), { low: 19 / 30, high: 28 / 30 });
});

test("the band of the hit rate agrees with a floating point count of the same chance for each size from 1 to 30", () => {
  for (let n = 1; n <= 30; n += 1) assert.deepEqual(hitRateBand(n), floatBand(n), `n ${n}`);
});

test("the band of the hit rate is null for a size that is not an integer from 1 to 30, and it never throws", () => {
  for (const n of [0, 31, 1.5, Number.NaN, -1, 2 ** 53, 2 ** 31, 1e9, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER]) {
    assert.equal(hitRateBand(n), null, String(n));
  }
});

// ---- bias, band and stages of the self-check ----

// A time `hours` before the task starts. Every such line is before the task ends.
function before(task: FinishedTask, hours: number): number {
  return task.start - hours * 3_600_000;
}

// Five tasks K0 to K4 that cost 200 each, with the lines that `make` gives for each of them.
function fiveWith(make: (task: FinishedTask) => EstimateLogLine[]): { lines: EstimateLogLine[]; tasks: FinishedTask[] } {
  const { tasks } = checkedTasks([200, 200, 200, 200, 200]);
  return { tasks, lines: tasks.flatMap(make) };
}

function stageCheck(result: SelfCheck, stage: string): StageCheck {
  const found = result.stages.get(stage);
  assert.ok(found !== undefined, `no stage ${stage}`);
  return found;
}

const EMPTY_CHECK: StageCheck = { scored: 0, hitRate: null, errorFactor: null, bias: null, bandLow: null, bandHigh: null, width: null, usefulRate: null };

test("the bias is exp of the median of log middle minus log cost: above 1 for a range above the cost, below 1 for one below", () => {
  const high = checkedTasks([100, 100, 100, 100, 100]);
  close(selfCheck(high.lines, high.tasks).bias ?? Number.NaN, 2);
  const low = checkedTasks([400, 400, 400, 400, 400]);
  close(selfCheck(low.lines, low.tasks).bias ?? Number.NaN, 0.5);
  // The middle of 100 to 400 is 200. The ratios are 4, 2, 2, 2 and 1/4, so the median log is log 2.
  const mixed = checkedTasks([50, 100, 100, 100, 800]);
  close(selfCheck(mixed.lines, mixed.tasks).bias ?? Number.NaN, 2);
  const exact = checkedTasks([200, 200, 200, 200, 200]);
  close(selfCheck(exact.lines, exact.tasks).bias ?? Number.NaN, 1);
});

test("the bias is null under five scored tasks", () => {
  const { lines, tasks } = checkedTasks([100, 100, 100, 100, 100]);
  const four = selfCheck(lines.slice(0, 4), tasks.slice(0, 4));
  assert.deepEqual([four.scored, four.bias], [4, null]);
});

test("a range so far above the cost that exp overflows, or so far below that exp underflows to zero, gives bias and error factor null, at the top level and for a stage", () => {
  const planned = (lines: readonly EstimateLogLine[]): EstimateLogLine[] => lines.map((line) => ({ ...line, stage: "plan" }));
  const over = checkedTasks(Array.from({ length: 5 }, () => 1e-300), [1e307, 1e308]);
  const above = selfCheck(planned(over.lines), over.tasks);
  assert.deepEqual([above.scored, above.bias, above.errorFactor], [5, null, null]);
  const abovePlan = stageCheck(above, "plan");
  assert.deepEqual([abovePlan.scored, abovePlan.bias, abovePlan.errorFactor], [5, null, null]);
  const under = checkedTasks(Array.from({ length: 5 }, () => 1e300), [1e-300, 1e-299]);
  const below = selfCheck(planned(under.lines), under.tasks);
  assert.deepEqual([below.scored, below.bias, below.errorFactor], [5, null, null]);
  const belowPlan = stageCheck(below, "plan");
  assert.deepEqual([belowPlan.scored, belowPlan.bias, belowPlan.errorFactor], [5, null, null]);
});

test("the band of the self-check is the helper band for the scored count, not for the hits, and null under five scored", () => {
  // Range 100 to 400 has the middle 200. The costs 400, 400, 400 and 200 are hits and 50 is a miss:
  // 4 hits of 5 scored. The offsets are -log 2 three times, 0 and log 4, so the bias is 1/2 and the error factor 2.
  const mixed = checkedTasks([400, 400, 400, 200, 50]);
  const result = selfCheck(mixed.lines, mixed.tasks);
  assert.equal(result.scored, 5);
  close(result.hitRate ?? Number.NaN, 0.8);
  close(result.errorFactor ?? Number.NaN, 2);
  close(result.bias ?? Number.NaN, 0.5);
  assert.notEqual(result.bias, result.errorFactor);
  const band = hitRateBand(5);
  assert.ok(band !== null);
  assert.notDeepEqual(hitRateBand(4), band, "the fixture must tell the scored count from the hit count");
  assert.deepEqual([result.bandLow, result.bandHigh], [band.low, band.high]);
  const four = selfCheck(mixed.lines.slice(0, 4), mixed.tasks.slice(0, 4));
  assert.deepEqual([four.bandLow, four.bandHigh], [null, null]);
});

test("a check over more scored tasks than the band covers gives no hit rate and no numbers, never a hit rate with no band", () => {
  const { tasks } = checkedTasks(Array.from({ length: SELF_CHECK_TASKS + 1 }, () => 200));
  const pairs = tasks.map((task) => ({ task, line: logged(task.label, task.start - 1) }));
  assert.equal(checkOf(pairs.slice(0, SELF_CHECK_TASKS), "claude").hitRate, 1);
  assert.deepEqual(checkOf(pairs, "claude"), {
    scored: SELF_CHECK_TASKS + 1,
    hitRate: null,
    errorFactor: null,
    bias: null,
    bandLow: null,
    bandHigh: null,
    width: null,
    usefulRate: null,
  });
});

// ---- width and useful rate of the self-check ----

// One scored pair for each (low, high, cost) row. Every task is its own label.
function pairsFrom(rows: ReadonlyArray<readonly [number, number, number]>): ScoredPair[] {
  return rows.map(([low, high, cost], i) => ({
    task: finishedTask(`W${i}`, day(2 + i), day(3 + i), cost),
    line: logged(`W${i}`, day(1 + i), [low, high]),
  }));
}

test("the width is the median of high over low and the useful rate counts the hits whose high end is at most four times the low end", () => {
  // Ratios 2, 4, 5, 3 and 1. The costs 150, 300 and 200 are hits, 400 and 300 are not.
  // The ratio 4 is useful at its bound (400 is 4 times 100); the ratio 5 is a hit that is too wide.
  const result = checkOf(
    pairsFrom([
      [100, 200, 150],
      [100, 400, 300],
      [100, 500, 200],
      [100, 300, 400],
      [200, 200, 300],
    ]),
    "claude",
  );
  assert.equal(result.scored, 5);
  assert.equal(result.width, 3);
  close(result.hitRate ?? Number.NaN, 0.6);
  close(result.usefulRate ?? Number.NaN, 0.4);
});

test("the width of six ranges with the ratios 1 to 6 is 3.5, and an open line with equal ends counts as ratio 1", () => {
  const rows = [1, 2, 3, 4, 5, 6].map((ratio): readonly [number, number, number] => [100, 100 * ratio, 100]);
  assert.deepEqual(rows[0], [100, 100, 100], "the ratio 1 line is an open line: its ends are equal");
  const result = checkOf(pairsFrom(rows), "claude");
  assert.equal(result.scored, 6);
  assert.equal(result.width, 3.5);
});

test("the width and the useful rate are null under five scored tasks, at the top level and in a stage", () => {
  const { lines, tasks } = checkedTasks([200, 200, 200, 200]);
  const planned = lines.map((line) => ({ ...line, stage: "plan" }));
  const four = selfCheck(planned, tasks);
  assert.deepEqual([four.scored, four.width, four.usefulRate], [4, null, null]);
  const plan = stageCheck(four, "plan");
  assert.deepEqual([plan.scored, plan.width, plan.usefulRate], [4, null, null]);
  assert.deepEqual(checkOf([], "claude"), EMPTY_CHECK);
});

test("a width that is not finite is null and the other numbers stay: a range from 1e-300 to 1e10 is a hit that is not useful", () => {
  const narrow: readonly [number, number, number] = [100, 200, 150];
  const huge: readonly [number, number, number] = [1e-300, 1e10, 150];
  const one = checkOf(pairsFrom([narrow, narrow, narrow, narrow, huge]), "claude");
  assert.equal(one.width, 2);
  assert.equal(one.hitRate, 1);
  close(one.usefulRate ?? Number.NaN, 0.8);
  // The median of 2, 2, infinity, infinity and infinity is infinity: no width, and the rest is kept.
  const three = checkOf(pairsFrom([narrow, narrow, huge, huge, huge]), "claude");
  assert.equal(three.width, null);
  assert.equal(three.hitRate, 1);
  close(three.usefulRate ?? Number.NaN, 0.4);
  assert.ok(three.errorFactor !== null && three.bias !== null && three.bandLow !== null && three.bandHigh !== null);
});

test("a task under the floor is in no number of the self-check, and the top level counts it apart", () => {
  // Five tasks at or over the floor: three inside the range. Three tasks under the floor: one inside it.
  const costs = [FLOOR, FLOOR * 2, FLOOR * 3, FLOOR * 9, FLOOR * 9, FLOOR / 2, FLOOR / 10, FLOOR / 10];
  const { lines, tasks } = checkedTasks(costs, [FLOOR / 4, FLOOR * 4]);
  const staged = lines.map((line) => ({ ...line, stage: "plan" }));
  const finished = tasks.map((entry) => ({ ...entry, tags: { project: "alpha" } }));
  const result = selfCheck(staged, finished, "claude", FLOOR);
  assert.deepEqual([result.scored, result.underFloor, result.hitRate, result.width], [5, 3, 3 / 5, 16]);
  for (const part of [result.stages.get("plan"), result.projects.get("alpha")]) {
    assert.deepEqual([part?.scored, part?.hitRate], [5, 3 / 5]);
  }
  const exact = selfCheck(staged.slice(0, 1), finished.slice(0, 1), "claude", FLOOR);
  assert.deepEqual([exact.scored, exact.underFloor], [1, 0], "a task exactly at the floor is scored");
  const noFloor = selfCheck(staged, finished);
  assert.deepEqual([noFloor.scored, noFloor.underFloor, noFloor.hitRate], [8, 0, 4 / 8], "with no floor every task counts");
});

test("a task with no cost or a line with no basis is not counted under the floor", () => {
  const { lines, tasks } = checkedTasks([0, FLOOR / 2, FLOOR / 2], [FLOOR / 4, FLOOR * 4]);
  const mixed = [at(lines, 0), at(lines, 1), loggedNone("K2", at(lines, 2).at)];
  const result = selfCheck(mixed, tasks, "claude", FLOOR);
  assert.deepEqual([result.scored, result.underFloor], [0, 1]);
});

test("selfCheck and keepTime change none of their inputs, and give the same answer twice", () => {
  const { lines, tasks } = checkedTasks(Array.from({ length: SELF_CHECK_TASKS }, () => 200));
  // Each task has a plan line and an older issue line. Every input is frozen, so a change throws.
  const frozenLines = Object.freeze(
    lines.flatMap((line) => [Object.freeze({ ...line, stage: "plan" }), Object.freeze({ ...line, at: line.at - 1, stage: "issue" })]),
  );
  const finished = Object.freeze(tasks.map((task) => Object.freeze({ ...task })));
  // A window of K0 that ended and is not among the finished tasks.
  const windows = Object.freeze([Object.freeze({ label: "K0", start: day(0), end: day(2) })]);
  const input = { lines: frozenLines, damaged: false, finished, openKeys: Object.freeze(["K1", "K2"]), windows };
  assert.deepEqual(selfCheck(frozenLines, finished), selfCheck(frozenLines, finished));
  assert.equal(keepTime(input), day(1) - 1);
  assert.equal(keepTime(input), keepTime(input));
});

test("each stage scores the latest line of that stage that links to the task, over the same thirty tasks, with the keys in text order", () => {
  // Plan comes first in the input. The issue line at 10 hours is the latest line, and it is a hit.
  const { lines, tasks } = fiveWith((task) => [
    logged(task.label, before(task, 15), [10, 20], { stage: "plan" }),
    logged(task.label, before(task, 20), [10, 20], { stage: "issue" }),
    logged(task.label, before(task, 10), [100, 400], { stage: "issue" }),
  ]);
  const result = selfCheck(lines, tasks);
  assert.deepEqual([...result.stages.keys()], ["issue", "plan"]);
  assert.deepEqual([stageCheck(result, "issue").scored, stageCheck(result, "issue").hitRate], [5, 1]);
  assert.deepEqual([stageCheck(result, "plan").scored, stageCheck(result, "plan").hitRate], [5, 0]);
  assert.equal(result.hitRate, 1, "the top level reads the latest line of any stage");

  // The 31st task is outside the thirty most recent, so its stage is not read.
  const many = checkedTasks(Array.from({ length: 31 }, () => 200));
  const oldest = many.lines.map((line) => (line.key === "K0" ? { ...line, stage: "ancient" } : line));
  const thirty = selfCheck(oldest, many.tasks);
  assert.equal(thirty.stages.size, 0);
  assert.equal(thirty.scored, 30);
});

test("a line with no stage counts at the top level only, and the top level still reads the latest line of any stage", () => {
  const { lines, tasks } = fiveWith((task) => [
    logged(task.label, before(task, 20), [10, 20], { stage: "issue" }),
    logged(task.label, before(task, 10), [100, 400]),
  ]);
  const result = selfCheck(lines, tasks);
  assert.deepEqual([...result.stages.keys()], ["issue"]);
  assert.equal(stageCheck(result, "issue").hitRate, 0);
  assert.equal(result.hitRate, 1, "the latest line has no stage");
  const plain = checkedTasks([200, 200, 200, 200, 200]);
  assert.equal(selfCheck(plain.lines, plain.tasks).stages.size, 0);
});

test("one task scores in both of its stages, so the stage counts can sum past the top level count", () => {
  const { lines, tasks } = fiveWith((task) => [
    logged(task.label, before(task, 20), [100, 400], { stage: "issue" }),
    logged(task.label, before(task, 10), [100, 400], { stage: "plan" }),
  ]);
  const result = selfCheck(lines, tasks);
  assert.equal(result.scored, 5);
  assert.deepEqual([stageCheck(result, "issue").scored, stageCheck(result, "plan").scored], [5, 5]);
});

test("a stage whose linked lines have no basis shows n 0 with null numbers, and a stage under five scored shows null numbers", () => {
  const { tasks } = checkedTasks([200, 200, 200, 200, 200]);
  const lines = [
    ...tasks.map((task) => loggedNone(task.label, before(task, 10), "blank")),
    ...tasks.slice(0, 4).map((task) => logged(task.label, before(task, 20), [100, 400], { stage: "few" })),
  ];
  const result = selfCheck(lines, tasks);
  assert.deepEqual(stageCheck(result, "blank"), EMPTY_CHECK);
  assert.deepEqual(stageCheck(result, "few"), { ...EMPTY_CHECK, scored: 4 });
});

test("of two lines of one stage with the same time, the later one in the input wins", () => {
  const { tasks } = checkedTasks([200, 200, 200, 200, 200]);
  const miss = tasks.map((task) => logged(task.label, before(task, 10), [10, 20], { stage: "plan" }));
  const hit = tasks.map((task) => logged(task.label, before(task, 10), [100, 400], { stage: "plan" }));
  const hitLast = selfCheck([...miss, ...hit], tasks);
  assert.deepEqual([stageCheck(hitLast, "plan").hitRate, hitLast.hitRate], [1, 1]);
  const missLast = selfCheck([...hit, ...miss], tasks);
  assert.deepEqual([stageCheck(missLast, "plan").hitRate, missLast.hitRate], [0, 0]);
});

test("a stage line written after its window ended links to the next window of the label, never back to the ended window", () => {
  const lines: EstimateLogLine[] = [];
  const tasks: FinishedTask[] = [];
  for (let i = 0; i < 5; i += 1) {
    const key = `K${i}`;
    // Window one costs 200 and window two costs 5000. The plan line falls between them.
    tasks.push(finishedTask(key, day(2), day(3), 200), finishedTask(key, day(6), day(7), 5000));
    lines.push(logged(key, day(1), [100, 400], { stage: "issue" }), logged(key, day(4), [4000, 6000], { stage: "plan" }));
  }
  const result = selfCheck(lines, tasks);
  assert.deepEqual([stageCheck(result, "issue").scored, stageCheck(result, "issue").hitRate], [5, 1]);
  assert.deepEqual([stageCheck(result, "plan").scored, stageCheck(result, "plan").hitRate], [5, 1]);
});

test("a stage line written after the last window of its label ended links to nothing, and its stage does not show", () => {
  const { lines, tasks } = fiveWith((task) => [logged(task.label, task.end + 1, [100, 400], { stage: "plan" })]);
  const result = selfCheck(lines, tasks);
  assert.deepEqual([result.scored, result.stages.size], [0, 0]);
});

test("a stage line written at exactly the end of a window does not link to it: it links to the next window of its label, or to nothing", () => {
  const last = fiveWith((task) => [logged(task.label, task.end, [100, 400], { stage: "plan" })]);
  const none = selfCheck(last.lines, last.tasks);
  assert.deepEqual([none.scored, none.stages.size], [0, 0]);

  const lines: EstimateLogLine[] = [];
  const tasks: FinishedTask[] = [];
  for (let i = 0; i < 5; i += 1) {
    const key = `K${i}`;
    // Window one costs 200 and window two costs 5000. The plan line is at the end of window one.
    tasks.push(finishedTask(key, day(2), day(3), 200), finishedTask(key, day(6), day(7), 5000));
    lines.push(logged(key, day(3), [4000, 6000], { stage: "plan" }));
  }
  const next = selfCheck(lines, tasks);
  assert.deepEqual([stageCheck(next, "plan").scored, stageCheck(next, "plan").hitRate], [5, 1]);
});

test("a task with an issue line before its end and a plan line after its end scores in issue only", () => {
  const { lines, tasks } = fiveWith((task) => [
    logged(task.label, before(task, 10), [100, 400], { stage: "issue" }),
    logged(task.label, task.end + 1, [10, 20], { stage: "plan" }),
  ]);
  const result = selfCheck(lines, tasks);
  assert.deepEqual([...result.stages.keys()], ["issue"]);
  assert.equal(stageCheck(result, "issue").scored, 5);
  assert.equal(result.hitRate, 1, "the line after the end is not the latest line that links");
});

test("fifty stages on thirty tasks keep eight in the snapshot: the most tasks first, ties by text, shown in text order", () => {
  const { lines: base, tasks } = checkedTasks(Array.from({ length: 30 }, () => 200));
  // Stage j is named s(49 - j), so the stages with the most tasks have the highest names.
  // The task count of stage j is 30 - ceil(j / 2): 30, 29, 29, 28, 28, and so on.
  const stageLines = Array.from({ length: 50 }, (_, j) => {
    const count = 30 - Math.ceil(j / 2);
    return tasks.slice(0, count).map((task, i) => logged(task.label, before(task, 100 - j) + i, [100, 400], { stage: `s${49 - j}` }));
  }).flat();
  const result = selfCheck([...base, ...stageLines], tasks);
  // s49 has 30 tasks. s48 and s47 have 29 and s46 and s45 have 28. s44 and s43 have 27.
  // s42 and s41 tie at 26, and one place is left: the lower name s41 takes it.
  assert.deepEqual([...result.stages.keys()], ["s41", "s43", "s44", "s45", "s46", "s47", "s48", "s49"]);
  assert.equal(stageCheck(result, "s49").scored, 30);
  assert.equal(stageCheck(result, "s41").scored, 26);
});

test("the stage labels __proto__, constructor and toString are own entries of the stage map and change no prototype", () => {
  const prototypeNames = Object.getOwnPropertyNames(Object.prototype).sort();
  const labels = ["toString", "constructor", "__proto__"];
  const { lines, tasks } = fiveWith((task) => labels.map((stage, i) => logged(task.label, before(task, i + 1), [100, 400], { stage })));
  const result = selfCheck(lines, tasks);
  assert.deepEqual([...result.stages.keys()], ["__proto__", "constructor", "toString"]);
  for (const label of labels) assert.equal(stageCheck(result, label).scored, 5, label);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), prototypeNames);
});

// A line of the spent rule: the basis name spent and the stage run.
function spentLine(key: string, atMs: number, range: readonly [number, number] = [100, 400]): RangedLogLine {
  return logged(key, atMs, range, { basisName: BASIS_SPENT, stage: "run" });
}

test("TP-10: the top level skips spent lines: a fit line that hits and a later spent line that misses give a top hit rate of 1 and a run hit rate of 0", () => {
  // Each task costs 200. The fit line 100 to 400 hits it. The later spent line 10 to 20 misses it.
  const { lines, tasks } = fiveWith((task) => [logged(task.label, before(task, 2)), spentLine(task.label, before(task, 1), [10, 20])]);
  const result = selfCheck(lines, tasks);
  assert.deepEqual([result.scored, result.hitRate], [5, 1]);
  const run = stageCheck(result, "run");
  assert.deepEqual([run.scored, run.hitRate], [5, 0]);
});

test("TP-10: a task whose lines are all spent lines is not scored at the top level, and is scored in the run stage", () => {
  const { lines, tasks } = fiveWith((task) => [spentLine(task.label, before(task, 1))]);
  const result = selfCheck(lines, tasks);
  assert.deepEqual([result.scored, result.hitRate], [0, null]);
  assert.deepEqual([stageCheck(result, "run").scored, stageCheck(result, "run").hitRate], [5, 1]);
});

test("TP-69: with no spent line in the log the top level is the check of the latest line of each task", () => {
  // The older line of each task misses and the latest hits. A line of a stage in between changes nothing.
  const { lines, tasks } = fiveWith((task) => [
    logged(task.label, before(task, 3), [10, 20]),
    logged(task.label, before(task, 2), [10, 20], { stage: "plan" }),
    logged(task.label, before(task, 1), [100, 400]),
  ]);
  const { stages, projects: _projects, underFloor, ...top } = selfCheck(lines, tasks);
  assert.equal(stages.size, 1);
  assert.equal(underFloor, 0);
  assert.deepEqual(top, checkOf(tasks.map((task) => ({ task, line: logged(task.label, before(task, 1), [100, 400]) })), "claude"));
  assert.equal(top.hitRate, 1);
});

test("TP-53: a user item with the stage run and a spent item count in the one run stage row", () => {
  // K0 to K2 are items that carry the stage tag run. K3 and K4 are on the spent rule.
  const { lines, tasks } = fiveWith((task) =>
    Number(task.label.slice(1)) < 3
      ? [logged(task.label, before(task, 1), [100, 400], { stage: "run" })]
      : [spentLine(task.label, before(task, 1))],
  );
  const result = selfCheck(lines, tasks);
  assert.deepEqual([...result.stages.keys()], ["run"]);
  assert.equal(stageCheck(result, "run").scored, 5);
  assert.equal(result.scored, 3, "the two spent tasks are not scored at the top level");
});

// Thirty finished tasks that ended in November 2026 and have a line in October.
function thirtyTasks(): { lines: EstimateLogLine[]; tasks: FinishedTask[] } {
  const november = Date.UTC(2026, 10, 1);
  const october = Date.UTC(2026, 9, 15);
  const tasks = Array.from({ length: 30 }, (_, i) => finishedTask(`K${i}`, november + i * DAY_MS, november + i * DAY_MS + 3_600_000, 200));
  return { tasks, lines: tasks.map((task) => logged(task.label, october)) };
}

// The keep time of a state of the log, in a log that was read in full unless `damaged`.
function keepOf(
  lines: readonly EstimateLogLine[],
  finished: readonly FinishedTask[],
  openKeys: readonly string[] = [],
  damaged = false,
): number | null {
  return keepTime({ lines, damaged, finished, openKeys, windows: [] });
}

// The UTC month of the keep time: the oldest month file that the log must keep.
function keepMonthOf(
  lines: readonly EstimateLogLine[],
  finished: readonly FinishedTask[],
  openKeys: readonly string[] = [],
  damaged = false,
): string | null {
  const time = keepOf(lines, finished, openKeys, damaged);
  return time === null ? null : utcMonthOf(time);
}

test("TP-64: the keep time is the time of the oldest line linked to the thirty most recent finished tasks", () => {
  const { lines, tasks } = thirtyTasks();
  assert.equal(keepOf(lines, tasks), Date.UTC(2026, 9, 15));
  const olderAt = Date.UTC(2026, 8, 3, 7, 30);
  const older = lines.map((l) => (l.key === "K7" ? { ...l, at: olderAt } : l));
  assert.equal(keepOf(older, tasks), olderAt, "the time of the line, not the start of its month");
  assert.equal(keepMonthOf(older, tasks), "2026-09");
  // A line of a key with no finished window and no open item does not count.
  const stray = [...lines, logged("GONE", Date.UTC(2026, 0, 5))];
  assert.equal(keepMonthOf(stray, tasks), "2026-10");
  // Nor does a line that a later line of the same window replaced.
  const replaced = [...lines, logged("K3", Date.UTC(2026, 6, 5)), logged("K3", Date.UTC(2026, 9, 20))];
  assert.equal(keepMonthOf(replaced, tasks), "2026-10");
});

test("the keep rule uses only lines in the new unit for open items and windows that are not frozen", () => {
  const { lines, tasks } = thirtyTasks();
  const july = Date.UTC(2026, 6, 15);
  const august = Date.UTC(2026, 7, 15);
  const september = Date.UTC(2026, 8, 15);
  const mixed = [
    ...lines, logged("OPEN", july, [100, 400], { estimator: 5 }), logged("OPEN", september, [100, 400], { estimator: 4 }),
    logged("ENDED", august, [100, 400], { estimator: 5 }), logged("ENDED", september, [100, 400], { estimator: 4 }),
  ];
  const windows = [{ label: "ENDED", start: september, end: september + DAY_MS }];
  assert.equal(keepTime({ lines: mixed, damaged: false, finished: tasks, openKeys: ["OPEN"], windows }), july);
  assert.equal(keepTime({ lines: mixed, damaged: false, finished: tasks, openKeys: [], windows }), august);
});

test("TP-64: a finished task outside the thirty most recent keeps no month", () => {
  const { lines, tasks } = thirtyTasks();
  const oldest = finishedTask("OLD", Date.UTC(2026, 9, 1), Date.UTC(2026, 9, 2), 200);
  const withOld = keepMonthOf([...lines, logged("OLD", Date.UTC(2026, 5, 5))], [oldest, ...tasks]);
  assert.equal(withOld, "2026-10", "the 31st task is not among the thirty most recent");
});

test("TP-64: the last line of each open item keeps its month", () => {
  const { lines, tasks } = thirtyTasks();
  const open = [logged("OPEN", Date.UTC(2026, 6, 20)), logged("OPEN", Date.UTC(2026, 7, 2)), logged("OTHER", Date.UTC(2026, 8, 9))];
  assert.equal(keepMonthOf([...lines, ...open], tasks, ["OPEN"]), "2026-08", "July holds an older line of the open item, not its last");
  assert.equal(keepMonthOf([...lines, ...open], tasks, ["OPEN", "OTHER"]), "2026-08");
  assert.equal(keepMonthOf([...lines, ...open], tasks, ["OTHER"]), "2026-09");
  assert.equal(keepMonthOf([...lines, ...open], tasks, []), "2026-10", "an item that is not open and has no window needs no line");
});

test("TP-63: an item logged two months before its window starts keeps that month while the window is among the thirty most recent", () => {
  const { lines, tasks } = thirtyTasks();
  const early = Date.UTC(2026, 6, 20);
  const long = tasks.map((task, i) => (i === 12 ? finishedTask(task.label, Date.UTC(2026, 8, 20), task.end, 200) : task));
  const withEarly = lines.map((l) => (l.key === "K12" ? { ...l, at: early } : l));
  assert.equal(keepMonthOf(withEarly, long), "2026-07");
  // The same task pushed out of the thirty most recent by newer ones.
  const newer = Array.from({ length: 30 }, (_, i) => finishedTask(`N${i}`, Date.UTC(2026, 11, 1 + i), Date.UTC(2026, 11, 1 + i, 1), 200));
  const pushed = keepMonthOf([...withEarly, ...newer.map((task) => logged(task.label, Date.UTC(2026, 10, 20)))], [...long, ...newer]);
  assert.equal(pushed, "2026-11");
});

test("TP-47: with fewer than thirty finished tasks there is no keep time", () => {
  const { lines, tasks } = thirtyTasks();
  assert.equal(keepOf(lines.slice(1), tasks.slice(1)), null);
  assert.equal(keepOf([], [], ["OPEN"]), null);
  assert.equal(keepMonthOf(lines, tasks), "2026-10");
});

test("TP-47: thirty finished tasks and no line to keep give no keep time", () => {
  const { tasks } = thirtyTasks();
  assert.equal(keepOf([], tasks), null);
});

test("TP-47: a log that was not read in full gives no keep time, whatever lines it showed", () => {
  const { lines, tasks } = thirtyTasks();
  assert.equal(keepMonthOf(lines, tasks), "2026-10", "the same state gives a keep time when the log is whole");
  assert.equal(keepOf(lines, tasks, [], true), null);
  assert.equal(keepOf(lines, tasks, ["K1"], true), null);
});

// The keep time of the windows of the last sync, with no open item and a log that was read in full.
function keepWithWindows(lines: readonly EstimateLogLine[], finished: readonly FinishedTask[], windows: readonly WindowSpan[]): number | null {
  return keepTime({ lines, damaged: false, finished, openKeys: [], windows });
}

// The lines of the thirty tasks of thirtyTasks, all in November: each at the start of its task.
function novemberLines(tasks: readonly FinishedTask[]): EstimateLogLine[] {
  return tasks.map((task) => logged(task.label, task.start));
}

test("TP-64: the latest line before the end of a window that ended and is not in the history keeps its time", () => {
  const { tasks } = thirtyTasks();
  const lines = [
    ...novemberLines(tasks),
    logged("LATE", Date.UTC(2026, 9, 5)),
    logged("LATE", Date.UTC(2026, 9, 15)),
    logged("LATE", Date.UTC(2026, 10, 3)),
  ];
  const late: WindowSpan = { label: "LATE", start: Date.UTC(2026, 9, 20), end: Date.UTC(2026, 10, 2) };
  assert.equal(keepOf(lines, tasks), Date.UTC(2026, 10, 1), "without the window every needed line is in November");
  assert.equal(
    keepWithWindows(lines, tasks, [late]),
    Date.UTC(2026, 9, 15),
    "the latest line before the end: not the older line, and not the line after the end",
  );
});

test("TP-64: a window that is open, or has no line before its end, keeps no month", () => {
  const { tasks } = thirtyTasks();
  const lines = [...novemberLines(tasks), logged("LATE", Date.UTC(2026, 9, 15))];
  const open: WindowSpan = { label: "LATE", start: Date.UTC(2026, 9, 20), end: null };
  assert.equal(keepWithWindows(lines, tasks, [open]), Date.UTC(2026, 10, 1));
  const early: WindowSpan = { label: "LATE", start: Date.UTC(2026, 8, 1), end: Date.UTC(2026, 9, 10) };
  assert.equal(keepWithWindows(lines, tasks, [early]), Date.UTC(2026, 10, 1), "the only line is after the end");
});

test("TP-64: a window is in the history when its label and start match, and a reused label with a new start is a new window", () => {
  const { tasks } = thirtyTasks();
  const first = at(tasks, 0);
  // K0 has an October line, and a November line after the earlier end of the stored window.
  const lines = [...novemberLines(tasks).map((l) => (l.key === "K0" ? { ...l, at: first.start + 45 * 60_000 } : l)), logged("K0", Date.UTC(2026, 9, 15))];
  const earlierEnd = first.start + 30 * 60_000;
  const same: WindowSpan = { label: "K0", start: first.start, end: earlierEnd };
  const reused: WindowSpan = { label: "K0", start: Date.UTC(2026, 9, 1), end: earlierEnd };
  assert.equal(keepWithWindows(lines, tasks, [same]), first.start + 45 * 60_000, "the same label and start: the history has it");
  assert.equal(keepWithWindows(lines, tasks, [reused]), Date.UTC(2026, 9, 15), "a new start: not in the history yet");
});

test("TP-47: a window that ended does not undo a fail-closed rule", () => {
  const { tasks } = thirtyTasks();
  const lines = [...novemberLines(tasks), logged("LATE", Date.UTC(2026, 9, 15))];
  const late: WindowSpan = { label: "LATE", start: Date.UTC(2026, 9, 20), end: Date.UTC(2026, 10, 2) };
  assert.equal(keepTime({ lines, damaged: true, finished: tasks, openKeys: [], windows: [late] }), null, "a damaged log");
  assert.equal(keepWithWindows(lines, tasks.slice(1), [late]), null, "fewer than thirty finished tasks");
});

// A line of an open item or a window, with a stage, in the middle of the road range.
function stagedLine(key: string, atMs: number, stage: string | null): RangedLogLine {
  return logged(key, atMs, [100, 400], { stage });
}

test("the latest line of every stage of an open item keeps its time, and an earlier line of a stage does not", () => {
  const { lines, tasks } = thirtyTasks();
  // Fifty stages, s00 to s49, each with one line a day apart. The last stage in text order, s49,
  // has the oldest line, 1 July, so a cap on the stages in text order or in rank order drops it.
  const july = Array.from({ length: 50 }, (_, j) => stagedLine("OPEN", Date.UTC(2026, 6, 50 - j), `s${String(j).padStart(2, "0")}`));
  assert.equal(keepOf([...lines, ...july], tasks, ["OPEN"]), Date.UTC(2026, 6, 1), "the oldest stage line, with no cap on the stages");
  // s49 moves on in August and the May line is not its latest, so the oldest needed line is s48.
  const moved = [...july, stagedLine("OPEN", Date.UTC(2026, 4, 3), "s49"), stagedLine("OPEN", Date.UTC(2026, 7, 20), "s49")];
  assert.equal(keepOf([...lines, ...moved], tasks, ["OPEN"]), Date.UTC(2026, 6, 2));
});

test("the oldest of more than eight stages on a recent finished task keeps its time, whichever stage sorts last", () => {
  const { lines, tasks } = thirtyTasks();
  // Twelve stages on K7, s00 to s11. The last in text order, s11, has the oldest line, 1 July.
  const stages = Array.from({ length: 12 }, (_, j) => stagedLine("K7", Date.UTC(2026, 6, 12 - j), `s${String(j).padStart(2, "0")}`));
  assert.equal(keepOf([...lines, ...stages], tasks), Date.UTC(2026, 6, 1));
  assert.equal(keepOf([...lines, ...stages.slice(0, 11)], tasks), Date.UTC(2026, 6, 2), "without s11 the next oldest stage is s10");
});

test("TP-11: the keep time keeps the latest line that is not spent of a recent task with no stage tag, when a newer spent line exists", () => {
  const { lines, tasks } = thirtyTasks();
  const july = Date.UTC(2026, 6, 20);
  const older = lines.map((l) => (l.key === "K7" ? { ...l, at: july } : l));
  assert.equal(keepOf([...older, spentLine("K7", Date.UTC(2026, 9, 20))], tasks), july);
  assert.equal(keepMonthOf([...older, spentLine("K7", Date.UTC(2026, 9, 20))], tasks), "2026-07");
  // The control: with no spent line the same log keeps the same month.
  assert.equal(keepMonthOf(older, tasks), "2026-07");
  // A task whose only line is a spent line keeps that line.
  const onlySpent = lines.map((l) => (l.key === "K7" ? spentLine("K7", july) : l));
  assert.equal(keepMonthOf(onlySpent, tasks), "2026-07");
});

test("TP-12: the keep time keeps the latest line that is not spent of an open item and of a window that ended, when a newer spent line exists", () => {
  const { lines, tasks } = thirtyTasks();
  const open = [logged("OPEN", Date.UTC(2026, 6, 20)), spentLine("OPEN", Date.UTC(2026, 7, 2))];
  assert.equal(keepMonthOf([...lines, ...open], tasks, ["OPEN"]), "2026-07");
  assert.equal(keepMonthOf([...lines, ...open], tasks, []), "2026-10", "an item that is not open and has no window needs no line");

  const ended = [
    logged("LATE", Date.UTC(2026, 9, 5)),
    spentLine("LATE", Date.UTC(2026, 9, 15)),
    // After the end of the window, so it does not belong to it.
    spentLine("LATE", Date.UTC(2026, 10, 3)),
  ];
  const late: WindowSpan = { label: "LATE", start: Date.UTC(2026, 9, 20), end: Date.UTC(2026, 10, 2) };
  assert.equal(keepWithWindows([...novemberLines(tasks), ...ended], tasks, [late]), Date.UTC(2026, 9, 5));
});

test("an issue line in July and a later plan line of one recent finished task keep the July month", () => {
  const { lines, tasks } = thirtyTasks();
  const others = lines.filter((l) => l.key !== "K7");
  const both = [stagedLine("K7", Date.UTC(2026, 6, 5), "issue"), stagedLine("K7", Date.UTC(2026, 9, 15), "plan")];
  assert.equal(keepMonthOf([...others, ...both], tasks), "2026-07");
  const planOnly = [stagedLine("K7", Date.UTC(2026, 9, 15), "plan")];
  assert.equal(keepMonthOf([...others, ...planOnly], tasks), "2026-10");
});

test("an open item with an issue line in July and a plan line in October keeps July", () => {
  const { lines, tasks } = thirtyTasks();
  const open = [stagedLine("OPEN", Date.UTC(2026, 6, 20), "issue"), stagedLine("OPEN", Date.UTC(2026, 9, 20), "plan")];
  assert.equal(keepMonthOf([...lines, ...open], tasks, ["OPEN"]), "2026-07");
  assert.equal(keepMonthOf([...lines, ...open], tasks, []), "2026-10");
});

test("a stage that no finished task links still keeps the latest line of that stage on an open item", () => {
  const { tasks } = thirtyTasks();
  // Every finished task has a plan line in October. The open item has an issue line in August.
  const planned = tasks.map((task) => stagedLine(task.label, Date.UTC(2026, 9, 15), "plan"));
  const open = [stagedLine("OPEN", Date.UTC(2026, 7, 3), "issue"), stagedLine("OPEN", Date.UTC(2026, 9, 20), "plan")];
  assert.equal(keepMonthOf([...planned, ...open], tasks, ["OPEN"]), "2026-08");
});

test("the latest line of a stage is kept for each key, not once for all keys", () => {
  const { lines, tasks } = thirtyTasks();
  // B has a July plan line and a later October issue line. Only the stage map of B keeps the July line:
  // A has a later October plan line, and the issue line is the latest line of B.
  const open = [
    stagedLine("A", Date.UTC(2026, 9, 20), "plan"),
    stagedLine("B", Date.UTC(2026, 6, 8), "plan"),
    stagedLine("B", Date.UTC(2026, 9, 25), "issue"),
  ];
  assert.equal(keepMonthOf([...lines, ...open], tasks, ["A", "B"]), "2026-07");
  assert.equal(keepMonthOf([...lines, ...open], tasks, ["A"]), "2026-10");
});

test("a window that ended and is not in the history keeps the latest line overall and the latest line of each stage before its end", () => {
  const { tasks } = thirtyTasks();
  const lines = [
    ...novemberLines(tasks),
    stagedLine("LATE", Date.UTC(2026, 8, 5), "issue"),
    stagedLine("LATE", Date.UTC(2026, 8, 6), "issue"),
    stagedLine("LATE", Date.UTC(2026, 9, 15), "plan"),
    // After the end of the window: the issue line before it is still the latest of its stage that links.
    stagedLine("LATE", Date.UTC(2026, 10, 3), "issue"),
  ];
  const lateEnd = Date.UTC(2026, 10, 2);
  const late: WindowSpan = { label: "LATE", start: Date.UTC(2026, 9, 20), end: lateEnd };
  assert.equal(keepWithWindows(lines, tasks, [late]), Date.UTC(2026, 8, 6), "the issue line of 6 September, not the older one and not the one after the end");
  assert.equal(keepWithWindows([...lines, stagedLine("LATE", Date.UTC(2026, 7, 1), null)], tasks, [late]), Date.UTC(2026, 8, 6), "an older line with no stage is replaced by the later lines");
  assert.equal(
    keepWithWindows([...lines, stagedLine("LATE", lateEnd, "issue")], tasks, [late]),
    Date.UTC(2026, 8, 6),
    "a line at exactly the end of the window is not before the end, so it replaces no line",
  );
});

test("the oldest of more than eight stages before the end of a window that ended keeps its time, whichever stage sorts last", () => {
  const { tasks } = thirtyTasks();
  // Twelve stages on LATE, s00 to s11. The last in text order, s11, has the oldest line, 1 September.
  const stages = Array.from({ length: 12 }, (_, j) => stagedLine("LATE", Date.UTC(2026, 8, 12 - j), `s${String(j).padStart(2, "0")}`));
  const late: WindowSpan = { label: "LATE", start: Date.UTC(2026, 9, 20), end: Date.UTC(2026, 10, 2) };
  assert.equal(keepWithWindows([...novemberLines(tasks), ...stages], tasks, [late]), Date.UTC(2026, 8, 1));
  assert.equal(keepWithWindows([...novemberLines(tasks), ...stages.slice(0, 11)], tasks, [late]), Date.UTC(2026, 8, 2), "without s11 the next oldest stage is s10");
});

test("a very long list of needed lines gives the oldest time and no error", () => {
  const { lines, tasks } = thirtyTasks();
  const base = Date.UTC(2026, 6, 5);
  const count = 300_000;
  // The oldest line is on the last stage in text order, s299999.
  const stageLines = Array.from({ length: count }, (_, i) => stagedLine("OPEN", base + (count - 1 - i) * 1000, `s${String(i).padStart(6, "0")}`));
  assert.equal(keepOf([...lines, ...stageLines], tasks, ["OPEN"]), base);
});

test("the stage labels __proto__, constructor and toString each keep their latest line on an open item, and change no prototype", () => {
  const prototypeNames = Object.getOwnPropertyNames(Object.prototype).sort();
  const { lines, tasks } = thirtyTasks();
  const open = [
    stagedLine("OPEN", Date.UTC(2026, 6, 5), "__proto__"),
    stagedLine("OPEN", Date.UTC(2026, 7, 2), "constructor"),
    stagedLine("OPEN", Date.UTC(2026, 8, 9), "toString"),
  ];
  assert.equal(keepOf([...lines, ...open], tasks, ["OPEN"]), Date.UTC(2026, 6, 5));
  assert.equal(keepOf([...lines, ...open.slice(1)], tasks, ["OPEN"]), Date.UTC(2026, 7, 2));
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), prototypeNames);
});

// ---------------------------------------------------------------------------
// TP-12: imports
// ---------------------------------------------------------------------------

test("TP-12: the estimator source imports only core and type-only imports from analysis", () => {
  const source = readFileSync(new URL("../src/estimator.ts", import.meta.url), "utf8");
  // An import or a re-export on one line or many, and a bare import with no names. Each
  // match is the whole statement and its module name.
  const withNames = /^[ \t]*((?:import|export)\b[^;"'`]*?\bfrom\s*["']([^"']+)["'])/gm;
  const bare = /^[ \t]*(import\s*["']([^"']+)["'])/gm;
  const statements = [...source.matchAll(withNames), ...source.matchAll(bare)].map((match) => ({ text: at(match, 1), from: at(match, 2) }));
  assert.ok(statements.length >= 2);
  assert.doesNotMatch(source, /\bimport\s*\(|\brequire\s*\(/, "no dynamic import and no require");
  for (const { text, from } of statements) {
    if (from === "./core.ts") continue;
    assert.equal(from, "./analysis.ts", `unexpected import: ${text}`);
    assert.match(text, /^import type\b/, `the import from analysis must be type-only: ${text}`);
  }
});

// ---------------------------------------------------------------------------
// TP-15: coverage on the 30-task fixture
// ---------------------------------------------------------------------------

test("TP-15: the range covers the cost of at least 78 percent of the thirty fixture tasks", (t) => {
  let hits = 0;
  const misses: string[] = [];
  FIXTURE.forEach((row, index) => {
    const others = FIXTURE_TASKS.filter((_, i) => i !== index);
    const features = at(FIXTURE_TASKS, index).features;
    const result = only(estimateFromSignals([{ key: row[0], tags: { type: row[2] }, features }], others, CAL));
    const cost = Math.round(row[1] * 1e6);
    if (result.basis !== "none" && result.rawLow <= cost && cost <= result.rawHigh) hits += 1;
    else misses.push(`${row[0]}:${result.basisName}`);
  });
  const coverage = hits / FIXTURE.length;
  t.diagnostic(`coverage ${hits} of ${FIXTURE.length} = ${(coverage * 100).toFixed(1)} percent; misses ${misses.join(" ")}`);
  assert.ok(coverage >= 0.78, `coverage ${coverage}; misses ${misses.join(" ")}`);
});

// ---------------------------------------------------------------------------
// Project estimates
// ---------------------------------------------------------------------------

function tagged<T extends EstimateTask | EstimateItem>(entry: T, project: string): T {
  return { ...entry, tags: { ...entry.tags, project } };
}

const ALPHA = tagged(item("alpha", null), "alpha");

function costSeries(count: number, start: number, project?: string): EstimateTask[] {
  return Array.from({ length: count }, (_, i) => {
    const entry = task(start + i, null);
    return project === undefined ? entry : tagged(entry, project);
  });
}

function scoped(entry: EstimateItem, history: readonly EstimateTask[], perPct = PER_PCT) {
  const calibration = ready(perPct);
  return ranged(only(estimateFromSignals([entry], history, { claude: calibration, codex: calibration })));
}

function withoutProjects(history: readonly EstimateTask[]): EstimateTask[] {
  return history.map(({ tags: { project: _project, ...tags }, ...entry }) => ({ ...entry, tags }));
}

function ownScope(row: SignalEstimate): string | undefined {
  return row.basis === "none" ? undefined : row.basisProject;
}

function projectFixture(): EstimateTask[] {
  return [...costSeries(30, 10), ...costSeries(20, 500, "alpha")];
}

function pastCost(cost: number, label: string, end: number | null, feature?: number): EstimateTask {
  const entry = { ...tagged(task(cost, null, feature === undefined ? {} : { size: feature }), "alpha"), label };
  return end === null ? entry : timed(entry, end - 1, end);
}

test("a spent guide uses only same-repo history at the fit floor and excludes every open key", () => {
  const history = [pastCost(2, "past", 1), pastCost(1, "at-floor", null), pastCost(0.9, "under", 4),
    pastCost(30, "alpha", 5), pastCost(40, "other", 6), tagged(task(50, null), "beta")];
  const open = [{ ...ALPHA, spent: 5 }, item("other", null)];
  const [spent, untagged] = estimateFromSignals(open, history, CAL);
  assert.deepEqual([spent?.basisName, spent && "guidePct" in spent && spent.guidePct], [BASIS_SPENT, [0.2, 0.1]]);
  assert.ok(untagged && !Object.hasOwn(untagged, "guidePct"));
});

test("the fallback guide orders by end, label and history index, then stops at three", () => {
  const history = [pastCost(10, "z", null), pastCost(20, "b", 1), pastCost(30, "a", 1),
    pastCost(40, "a", 1), pastCost(50, "z", -2), pastCost(60, "z", 2)];
  assert.deepEqual(scoped(ALPHA, history).guidePct, [6, 3, 4]);
});

test("a guide is absent for no basis, no same-repo task, or a non-finite percent", () => {
  const noBasis = only(estimateFromSignals([ALPHA], [pastCost(10, "past", 1)], CAL));
  const noRepo = scoped(ALPHA, costSeries(3, 10, "beta"));
  const overflow = scoped(ALPHA, [pastCost(10, "past", 1), ...costSeries(3, 11)], Number.MIN_VALUE);
  assert.deepEqual([noBasis.basis, noRepo.basis, overflow.basis], ["none", "wide", "wide"]);
  for (const row of [noBasis, noRepo, overflow]) assert.equal(Object.hasOwn(row, "guidePct"), false);
});

test("the guide follows the selected single feature instead of task recency", () => {
  const project = costSeries(20, 500, "alpha").map((entry, i) => ({
    ...entry, features: i < 8 ? { size: 499 + i } : {},
  }));
  const history = [...costSeries(30, 10), ...project];
  const row = scoped({ ...ALPHA, features: { size: 502 } }, history);
  assert.equal(row.basisName, "size");
  assert.deepEqual(row.guidePct, [50.3, 50.4, 50.2]);
});

const SIZE_QUERY = { item: { ...ALPHA, features: { size: Math.expm1(2) } }, model: { kind: "single", feature: "size" } } as const;

function searchGuides(history: readonly EstimateTask[], queries: Parameters<typeof similarCosts>[0]) {
  const { projectGroups } = fitAll(history, "claude", 0);
  return similarCosts(queries, projectGroups.rank, CAL.claude);
}

test("equal feature distances merge tasks in time and label order across buckets", () => {
  const lower = Math.expm1(1);
  const upper = Math.expm1(3);
  const history = [pastCost(10, "a", 3, lower), pastCost(20, "b", 3, lower), pastCost(30, "c", 3, lower),
    pastCost(40, "d", 3, lower), pastCost(50, "a", 4, upper), pastCost(60, "z", 3, upper)];
  for (const entries of [history, [...history].reverse()]) {
    assert.deepEqual(searchGuides(entries, [SIZE_QUERY]).guides, [[5, 1, 2]]);
  }
});

test("a single-feature guide prefers log distance and fills from tasks without the feature", () => {
  const history = [pastCost(10, "left", 3, 3), pastCost(20, "right", 2, 20),
    pastCost(30, "newest", 5), pastCost(40, "older", 4)];
  const query = { ...SIZE_QUERY, item: { ...ALPHA, features: { size: 10 } } };
  assert.deepEqual(searchGuides(history, [query]).guides, [[2, 1, 3]]);
});

test("pair models and single models with no own item feature use the newest costs", () => {
  const history = [pastCost(10, "close", 2, Math.expm1(2)), pastCost(20, "latest", 5),
    pastCost(30, "later", 4), pastCost(40, "late", 3)];
  const pair = { ...SIZE_QUERY, model: { kind: "pair", features: ["size", "other"] } } as const;
  const noFeature = { ...SIZE_QUERY, item: ALPHA };
  assert.deepEqual(searchGuides(history, [pair, noFeature]).guides, [[2, 3, 4], [2, 3, 4]]);
});

test("the guide search visits each repo task at most twice for one feature across 500 queries", () => {
  const history = Array.from({ length: 5_000 }, (_, i) => pastCost(10 + i, `t${i}`, i, i % 2_500));
  const queries = Array.from({ length: 500 }, (_, i) => ({ ...SIZE_QUERY, item: { ...ALPHA, key: `q${i}` } }));
  const search = searchGuides(history, queries);
  assert.equal(search.guides.length, queries.length);
  assert.ok(search.guides.every((guide) => guide?.length === 3));
  assert.ok(search.visits <= 2 * history.length + 9 * queries.length, `visited ${search.visits} tasks`);
});

test("TP-103: an item with no project keeps its shared estimate", () => {
  const history = projectFixture();
  const entry = item("alpha", null);
  const row = scoped(entry, history);
  const projectRow = scoped(ALPHA, history);
  assert.equal(ownScope(projectRow), "alpha");
  assert.deepEqual(scoped({ ...entry, tags: { repo: "alpha" } }, history), projectRow);
  assert.deepEqual(row, scoped(entry, withoutProjects(history)));
  assert.ok(!Object.hasOwn(row, "basisProject"));
});

test("repo offsets use the error count, pool median and nine-task fit gate", () => {
  const counts = new Map([["alpha", 20], ["beta", 8], ["gamma", 9], ["delta", 9]]);
  const offsets = repoOffsets([1, 2, 30, -30, 4], ["alpha", "alpha", "beta", null, "gamma"], 0.5, counts);
  assert.deepEqual([...offsets.keys()], ["alpha", "gamma"]);
  close(offsets.get("alpha") ?? NaN, 2 / 11);
  close(offsets.get("gamma") ?? NaN, 3.5 / 10);
});

test("repo offsets clamp both signs and leave bad inputs neutral", () => {
  const counts = new Map([["__proto__", 9], ["constructor", 9], ["gamma", 9], ["delta", Infinity], ["eta", 9]]);
  const projects = ["__proto__", "constructor", "gamma", "gamma", "delta", "eta", "eta"];
  const errors = [100, -100, 3, NaN, 5, Number.MAX_VALUE, Number.MAX_VALUE];
  assert.equal(REPO_OFFSET_LIMIT, Math.log(2));
  assert.deepEqual(repoOffsets(errors, projects, 0, counts), new Map([["__proto__", Math.log(2)], ["constructor", -Math.log(2)]]));
  assert.equal(repoOffsets(errors, projects.slice(1), 0, counts).size, 0);
  assert.equal(repoOffsets(errors, projects, Infinity, counts).size, 0);
  assert.equal(repoOffsets([Number.MAX_VALUE], ["gamma"], -Number.MAX_VALUE, counts).size, 0);
});

function calibrationHistory(): EstimateTask[] {
  return costSeries(30, 30).map((entry, i) => byTime(i % 3 === 2 ? tagged(entry, "alpha") : entry, i));
}

function assertScaledRange(base: Ranged, row: Ranged, factor: number): void {
  assert.ok(Math.abs(factor - 1) > 1e-4, "the test requires a nonzero offset");
  assert.deepEqual([row.basis, row.basisName, row.count, row.rough, ownScope(row)],
    [base.basis, base.basisName, base.count, base.rough, undefined]);
  ladderOf(row).forEach((value, i) => close(value, at(ladderOf(base), i) * factor));
}

for (const pool of ["all", "type", "pooled"] as const) {
  test(`a shared ${pool} range shifts all four costs with its own pool factor`, () => {
    const typed = pool !== "all";
    const own = calibrationHistory().map((entry, i) => typed && (pool === "type" || i < 17)
      ? { ...entry, tags: { ...entry.tags, type: "fix" } } : entry);
    const other = costSeries(20, 400).map((entry, i) => byTime(entry, i + own.length));
    const history = typed ? [...own, ...other] : own;
    const entry = { ...ALPHA, tags: typed ? { repo: "alpha", type: "fix" } : { repo: "alpha" } };
    const errors = groupWalkErrors(pool === "type" ? own : history);
    const alpha = errors.filter((_, i) => i + 3 < own.length && (i + 3) % 3 === 2);
    const mean = alpha.reduce((sum, error) => sum + error, 0) / alpha.length;
    const factor = Math.exp((mean - median(errors)) * alpha.length / (alpha.length + 9));
    const base = scoped(entry, withoutProjects(history));
    assert.deepEqual([base.basisName, base.rough], [typed ? BASIS_TYPE : BASIS_ALL, pool === "pooled"]);
    assertScaledRange(base, scoped(entry, history), factor);
  });
}

test("Claude and Codex give the same repo shift on the same costs", () => {
  const history = calibrationHistory().map((entry) => ({ ...entry, totals: { ...entry.totals, codex: entry.totals.claude } }));
  const claude = scoped(ALPHA, history);
  const codex = only(estimateFromSignals([ALPHA], history, CAL, "codex"));
  assert.notEqual(claude.weightedHigh, scoped(ALPHA, withoutProjects(history)).weightedHigh);
  assert.deepEqual(codex, { ...claude, subscription: "codex" });
});

test("thin, absent or untimed repo history gives no shift and a spent row stays neutral", () => {
  const history = calibrationHistory();
  const untime = ({ start: _start, end: _end, ...entry }: EstimateTask): EstimateTask => entry;
  const thin = history.map((entry, i) => i < 6 ? { ...entry, tags: {} } : entry);
  const noErrors = [...history.map((entry) => entry.tags.project === "alpha" ? untime(entry) : entry), ...costSeries(30, 30).map(byTime)];
  for (const data of [thin, noErrors, history.map(untime)]) {
    assert.deepEqual(withoutGuide(scoped(ALPHA, data)), scoped(ALPHA, withoutProjects(data)));
  }
  const neutral = scoped(item("alpha", null), withoutProjects(history));
  assert.deepEqual(scoped(item("alpha", null), history), neutral);
  for (const project of ["constructor", "toString"]) {
    assert.deepEqual(scoped(tagged(ALPHA, project), history), neutral);
  }
  const started = { ...ALPHA, spent: 35 };
  assert.equal(scoped(started, history).basisName, BASIS_SPENT);
  assert.deepEqual(withoutGuide(scoped(started, history)), scoped(started, withoutProjects(history)));
});

test("the shifted shared upper end decides when a low-spend range is open", () => {
  const history = calibrationHistory();
  const perPct = 200;
  const base = scoped({ ...ALPHA, tags: {} }, history, perPct);
  const shifted = scoped(ALPHA, history, perPct);
  assert.ok(shifted.weightedHigh < base.weightedHigh);
  const spent = (shifted.weightedHigh + base.weightedHigh) / 2;
  const opened = scoped({ ...ALPHA, spent }, history, perPct);
  assert.deepEqual([opened.basisName, opened.open, opened.weightedLow, opened.typicalPct, opened.budgetPct],
    [BASIS_ALL, true, spent, null, null]);
  assert.equal(scoped({ ...ALPHA, spent, tags: {} }, history, perPct).open, false);
});

test("a repo outside the project cap can shift, but keeps the shared range if the shift overflows", () => {
  const historyAt = (unit: number) => {
    const shared = Array.from({ length: 20 }, (_, i) => task((1 + i / 100) * unit, null));
    const alpha = Array.from({ length: 10 }, (_, i) => tagged(task((9 + i / 100) * unit, null), "alpha"));
    const larger = Array.from({ length: MAX_PROJECTS }, (_, group) => Array.from({ length: 11 }, (_, i) =>
      tagged(task((1.4 + i / 100) * unit, null), `beta-${group}`))).flat();
    return [...[...shared, ...alpha].map(byTime), ...larger];
  };
  const neutral = { ...ALPHA, tags: {} };
  const finite = historyAt(1e306);
  assert.equal(projectFits(finite, "claude").has("alpha"), false);
  assertScaledRange(scoped(neutral, finite), scoped(ALPHA, finite), 2);

  // A factor of two can overflow the percent or raw high end even if the weighted high end fits.
  const cacheReads = finite.map((entry) => ({ ...entry, totals: {
    ...entry.totals, claude: flatTotals([0, 0, 0, entry.totals.claude.weighted * 10, 0]),
  } }));
  const cases = [
    [historyAt(1e307), PER_PCT, "weightedHigh"],
    [finite, 0.1, "highPct"],
    [cacheReads, PER_PCT, "rawHigh"],
  ] as const;
  for (const [history, perPct, field] of cases) {
    const base = scoped(neutral, history, perPct);
    assert.ok(Number.isFinite(base[field]) && !Number.isFinite(base[field] * 2), field);
    assert.deepEqual(withoutGuide(scoped(ALPHA, history, perPct)), base, field);
  }
});

// Only ordered ranges get offsets. One positive factor can make costs equal, but cannot reverse their order.
for (const field of ["weightedLow", "rawLow"] as const) {
  test(`a repo keeps the shared range if the shifted ${field} rounds to zero`, () => {
    const historyAt = (unit: number) => {
      const cost = (n: number) => field === "rawLow" ? taskFrom([0, 0, 0, 0, n * unit], null) : task(n * unit, null);
      const walk = Array.from({ length: 30 }, (_, i) => byTime(i < 20 ? cost(32 + i % 3) : tagged(cost(1), "alpha"), i));
      const larger = Array.from({ length: MAX_PROJECTS }, (_, group) => Array.from({ length: 11 }, (_, i) =>
        tagged(cost(32 + i % 3), `beta-${group}`))).flat();
      return [...walk, ...larger];
    };
    const neutral = { ...ALPHA, tags: {} };
    const unit = Number.MIN_VALUE;
    const safe = historyAt(2 * unit);
    assert.equal(scoped(neutral, safe, unit)[field], 2 * unit);
    assert.equal(scoped(ALPHA, safe, unit)[field], unit, "the same shift works at twice the cost");

    const history = historyAt(unit);
    const base = scoped(neutral, history, unit);
    assert.equal(base[field], unit);
    assert.deepEqual(withoutGuide(scoped(ALPHA, history, unit)), base);
  });
}

test("TP-107: a project uses its own range only when the blend improves on shared fits", () => {
  const history = projectFixture();
  assert.equal(ownScope(scoped(ALPHA, history)), "alpha");
  const sameMix = [...costSeries(20, 500), ...costSeries(20, 500, "alpha")];
  assert.deepEqual(withoutGuide(scoped(ALPHA, sameMix)), scoped(ALPHA, withoutProjects(sameMix)));
});

function projectFitPass() {
  const history = projectFixture().map((entry) => ({ ...entry, tags: { ...entry.tags, type: "work" } }));
  return fitAll(history, "claude", 0);
}

for (const fault of ["short", "non-finite"] as const) {
  test(`the project cannot win against a shared fit with a ${fault} error array`, () => {
    const pass = projectFitPass();
    const [all, type] = [at(pass.fitted, 0), at(pass.fitted, 1)];
    const prefix = type.errors.slice(0, -1);
    const errors = fault === "short" ? prefix : [...prefix, Number.NaN];
    const fitted = [all, { ...type, errors }];
    assert.equal(projectFitsOf({ ...pass, fitted: [all] }).get("alpha")?.wins, true);
    assert.equal(projectFitsOf({ ...pass, fitted }).get("alpha")?.wins ?? false, false);
  });
}

test("the project cannot win when the project count excludes a fit sample", () => {
  const pass = projectFitPass();
  const group = pass.projectGroups.fit.get("alpha");
  assert.ok(group !== undefined);
  const projectGroups = { ...pass.projectGroups, fit: new Map([["alpha", group.slice(1)]]) };
  assert.equal(projectFitsOf(pass).get("alpha")?.wins, true);
  assert.equal(projectFitsOf({ ...pass, projectGroups }).get("alpha")?.wins ?? false, false);
});

test("TP-111: a project row uses exact rank ends and clips its center to them", () => {
  const row = scoped(ALPHA, projectFixture());
  assert.deepEqual([row.basis, row.basisName, ownScope(row), row.count], ["wide", "all", "alpha", 20]);
  assert.deepEqual([row.weightedLow, row.weightedHigh], [501, 518]);
  const nine = scoped(ALPHA, [...costSeries(30, 2000), ...costSeries(9, 500, "alpha")]);
  assert.equal(ownScope(nine), "alpha");
  assert.equal(nine.budgetPct, 508 / PER_PCT);
  assert.equal(nine.highPct, nine.budgetPct);
  assert.ok(nine.typicalPct !== null && nine.typicalPct >= nine.lowPct && nine.typicalPct <= nine.budgetPct);
});

test("TP-112: constant costs give the same rows as untagged history", () => {
  const history = Array.from({ length: 20 }, () => tagged(task(500, null), "alpha"));
  assert.equal(projectFits(history, "claude").size, 0);
  const rows = estimateFromSignals([ALPHA], history, CAL);
  assert.deepEqual(rows, estimateFromSignals([ALPHA], withoutProjects(history), CAL));
  assert.ok(!Object.hasOwn(only(rows), "basisProject"));
});

test("TP-108: a project cannot win with no eligible shared fit", () => {
  const shared = Array.from({ length: 30 }, () => task(50, null));
  const history = [...shared, ...costSeries(9, 500, "alpha")];
  assert.equal(scoreCandidates(history, "claude").length, 0);
  assert.equal(projectFits(history, "claude").get("alpha")?.wins, false);
  assert.equal(only(estimateFromSignals([ALPHA], history, CAL)).basis, "none");
});

test("TP-108: an eligible type can decide the gate when the whole project has a zero baseline", () => {
  const common = Array.from({ length: 21 }, () => tagged(task(500, null), "alpha"));
  const typed = Array.from({ length: 9 }, (_, i) => tagged(task(501 + i, "beta"), "alpha"));
  const peers = Array.from({ length: 10 }, () => task(5000, "beta"));
  const history = [...common, ...typed, ...peers];
  const row = scoped({ ...ALPHA, tags: { project: "alpha", type: "beta" } }, history);
  assert.deepEqual([ownScope(row), row.count, row.basisName], ["alpha", 30, "all"]);
  assert.equal(projectFits(history, "claude").get("alpha")?.candidate.score, null);
});

test("the project gate uses each task list's own baseline when features are missing", () => {
  const common = Array.from({ length: 21 }, () => tagged(task(500, null), "alpha"));
  const typed = Array.from({ length: 9 }, (_, i) => tagged(task(501 + i, "beta", { size: i % 2, files: i % 2 }), "alpha"));
  const peers = Array.from({ length: 10 }, (_, i) => task(5000, "beta", { size: i % 2, files: i % 2 }));
  const pass = fitAll([...common, ...typed, ...peers], "claude", 0);
  const group = pass.projectGroups.fit.get("alpha");
  assert.ok(group !== undefined);
  assert.equal(pass.fitted.filter(({ candidate }) => candidate.model.kind === "single").length, 2);

  let reads = 0;
  for (const sample of group) {
    const { baseline } = sample;
    Object.defineProperty(sample, "baseline", { get: () => { reads += 1; return baseline; } });
  }
  const fit = projectFitsOf(pass).get("alpha");

  // The full project has a zero baseline. Its nine typed tasks have a positive baseline and win the gate.
  assert.deepEqual([fit?.wins, fit?.candidate.score, fit?.kept.length], [true, null, 0]);
  assert.equal(reads, group.length + typed.length);
});

test("TP-105: only project tasks at or above the floor count toward the minimum", () => {
  const shared = costSeries(30, 30);
  const small = costSeries(8, 500, "alpha");
  const atFloor = tagged(task(10, null), "alpha");
  const underFloor = tagged(task(9, null), "alpha");
  assert.equal(projectFits([...shared, ...small, underFloor], "claude", 10).has("alpha"), false);
  assert.equal(projectFits([...shared, ...small, atFloor], "claude", 10).get("alpha")?.candidate.count, 9);
});

test("TP-106: the eight largest projects qualify, with ties in text order", () => {
  const names = Array.from({ length: 10 }, (_, i) => `alpha-${i}`);
  const large = at(names, 9);
  const history = [...names].reverse().flatMap((name) => costSeries(name === large ? 10 : 9, 100, name));
  assert.deepEqual([...projectFits(history, "claude").keys()], [large, ...names.slice(0, 7)]);
});

function withoutIndex<T>(values: readonly T[], index: number): T[] {
  return values.filter((_, i) => i !== index);
}

function expandedCenter(shared: readonly number[], project: readonly number[], percentile: number): number {
  const expanded = [...shared, ...project].flatMap((cost, i) =>
    Array<number>(i < shared.length ? 9 : shared.length + project.length + 9).fill(cost),
  );
  expanded.sort((a, b) => a - b);
  return at(expanded, Math.ceil(percentile * expanded.length) - 1);
}

function blendError(shared: readonly number[], project: readonly number[], index: number, belowFloor: readonly number[] = []): number {
  const remaining = withoutIndex(project, index);
  const { low, high } = rankOracle([...remaining, ...belowFloor]);
  const prediction = Math.min(high, Math.max(low, expandedCenter(shared, remaining, 0.5)));
  return Math.abs(Math.log(at(project, index)) - Math.log(prediction));
}

test("TP-108: a partial type fit can stop a win at the nine-tenths margin", () => {
  const project = costSeries(20, 500, "alpha").map((entry, i) =>
    i < 9 ? { ...entry, tags: { ...entry.tags, type: "beta" } } : entry,
  );
  const costsOf = (entries: readonly EstimateTask[]) => entries.map((entry) => entry.totals.claude.weighted);
  const costs = costsOf(project);
  const typedItem = { ...ALPHA, tags: { ...ALPHA.tags, type: "beta" } };
  const outside = costSeries(30, 10);
  const ratios: number[] = [];
  for (let start = 485; start <= 525; start += 1) {
    const peers = costSeries(12, start).map((entry) => ({ ...entry, tags: { type: "beta" } }));
    const history = [...outside, ...peers, ...project];
    const otherCosts = costsOf([...outside, ...peers]);
    const logs = (values: readonly number[]) => values.map(Math.log);
    const typeCosts = [...costs.slice(0, 9), ...costsOf(peers)];
    const errors = costs.map((_, i) => blendError(otherCosts, costs, i));
    const allError = median(costs.map((cost, i) =>
      Math.abs(Math.log(cost) - median(logs([...otherCosts, ...withoutIndex(costs, i)]))),
    ));
    assert.ok(median(errors) <= 0.9 * allError);
    const typeError = median(costs.slice(0, 9).map((cost, i) =>
      Math.abs(Math.log(cost) - median(logs(withoutIndex(typeCosts, i)))),
    ));
    const ratio = median(errors.slice(0, 9)) / typeError;
    ratios.push(ratio);
    const expected = ratio <= 0.9;
    assert.equal(projectFits(history, "claude").get("alpha")?.wins, expected, `ratio=${ratio}`);
    assert.equal(ownScope(scoped(typedItem, history)), expected ? "alpha" : undefined);
  }
  assert.ok(ratios.some((ratio) => ratio <= 0.9));
  assert.ok(ratios.some((ratio) => ratio > 0.9 && ratio < 1));
  assert.ok(ratios.some((ratio) => ratio >= 1));
});

function candidateRange(shared: readonly number[], project: readonly number[]) {
  const history = [...shared.map((cost) => task(cost, null)), ...project.map((cost) => tagged(task(cost, null), "alpha"))];
  const range = projectFits(history, "claude").get("alpha")?.candidate.rangeFor(ALPHA);
  assert.ok(range !== undefined && range !== null);
  return range;
}

test("TP-109: the project center agrees with whole-number weight expansion", () => {
  const shared = Array.from({ length: 9 }, (_, i) => 41 + i);
  const project = [10, 20, 30, 40, 60, 70, 80, 90, 100];
  const range = candidateRange(shared, project);
  assert.deepEqual([range.typical, range.budget], [expandedCenter(shared, project, 0.5), expandedCenter(shared, project, 0.8)]);
});

test("TP-110: the project weight is one half at 9 tasks and nine tenths at 81", () => {
  const shared = Array.from({ length: 30 }, () => 20);
  for (const [count, projectWeight] of [[9, 0.5], [81, 0.9]] as const) {
    const project = Array.from({ length: count }, (_, i) => i === 0 ? 10 : 100 + i);
    const range = candidateRange(shared, project);
    const all = [...shared, ...project].sort((a, b) => a - b);
    const expected = (percentile: number) => all.find((cost) => {
      const projectCdf = project.filter((value) => value <= cost).length / project.length;
      const sharedCdf = all.filter((value) => value <= cost).length / all.length;
      return projectWeight * projectCdf + (1 - projectWeight) * sharedCdf >= percentile;
    });
    assert.deepEqual([range.typical, range.budget], [expected(0.5), expected(0.8)]);
  }
});

type Sample = ReturnType<typeof fitAll>["samples"][number];

// The reference for weightedPoint: add up the weights in cost order and stop at the target.
function walkedPoint(sorted: readonly Sample[], project: string, count: number, tenths: 5 | 8, omit?: Sample): number | null {
  const size = sorted.length - (omit === undefined ? 0 : 1);
  const target = tenths * size * (count + 9);
  let weight = 0;
  for (const sample of sorted) {
    if (sample === omit) continue;
    weight += sample.project === project ? size + 9 : 9;
    if (10 * weight >= target) return sample.weighted;
  }
  return null;
}

test("the weighted point equals a walk over all weights, for each left-out position and for none", () => {
  const random = lcg(48);
  for (let list = 0; list < 60; list += 1) {
    const share = random();
    // Few different costs, so many tasks have equal costs.
    const history = Array.from({ length: 60 }, () => {
      const entry = task(1 + Math.floor(12 * random()), null);
      return random() < share ? tagged(entry, "alpha") : entry;
    });
    const sorted = fitAll(history, "claude", 0).samples.slice(0, list + 1).sort((a, b) => a.weighted - b.weighted);
    const counts = projectCounts(sorted, "alpha");
    const own = sorted.filter(({ project }) => project === "alpha").length;
    for (const tenths of [5, 8] as const) {
      assert.equal(weightedPoint(sorted, counts, own, tenths), walkedPoint(sorted, "alpha", own, tenths));
      sorted.forEach((sample, at) => {
        const left = own - (sample.project === "alpha" ? 1 : 0);
        assert.equal(weightedPoint(sorted, counts, left, tenths, at), walkedPoint(sorted, "alpha", left, tenths, sample), `position ${at} of ${sorted.length}`);
      });
    }
  }
});

test("the weighted point reads few positions of a long list", () => {
  const history = Array.from({ length: 20_000 }, (_, i) => tagged(task(1 + i, null), `alpha-${i % 2}`));
  const sorted = [...fitAll(history, "claude", 0).samples].sort((a, b) => a.weighted - b.weighted);
  let reads = 0;
  const counts = new Proxy(projectCounts(sorted, "alpha-0"), {
    get(list, key) {
      reads += 1;
      return Reflect.get(list, key);
    },
  });
  assert.ok(weightedPoint(sorted, counts, 9_999, 5, 10_000) !== null);
  assert.ok(reads <= 20, `${reads} reads`);
});

test("TP-146: the rank counts under-floor costs and a nine-task fit clamps to the remaining ends", () => {
  const shared = costSeries(30, 50);
  const cachedTask = (cost: number) => tagged(taskFrom([0, 0, 0, cost * 10, 0], null), "alpha");
  const project = costSeries(9, 500, "alpha").map((entry, i) => i < 4 ? cachedTask(500 + i) : entry);
  const belowFloor = [2, 3, 4].map(cachedTask);
  const floor = 10;
  const fit = projectFits([...shared, ...project, ...belowFloor], "claude", floor).get("alpha");
  assert.ok(fit !== undefined);
  const range = fit.candidate.rangeFor(ALPHA);
  assert.ok(range !== null);
  assert.deepEqual([fit.candidate.count, fit.candidate.rawRatio, range.low, range.high], [9, 10, 2, 508]);
  assert.equal(projectFits([...shared, ...project.slice(1), ...belowFloor], "claude", floor).has("alpha"), false);
  const costs = (entries: readonly EstimateTask[]) => entries.map((entry) => entry.totals.claude.weighted);
  const own = costs(project);
  const outside = costs(shared);
  const baseline = median(own.map((cost, i) => Math.abs(Math.log(cost) - median([...outside, ...withoutIndex(own, i)].map(Math.log)))));
  const score = projectFits([...shared, ...project], "claude", floor).get("alpha")?.candidate.score;
  assert.ok(typeof score === "number");
  close(score, median(own.map((_, i) => blendError(outside, own, i))) / baseline);
});

test("TP-148: standalone candidates agree with the ranges and scores of both item paths", () => {
  const history = projectFixture();
  const clean = withoutProjects(history);
  const scored = (entries: readonly EstimateTask[]) => scoreCandidates(entries, "claude", 1)
    .map(({ model, score, count }) => ({ model, score, count }));
  assert.deepEqual(scored(history), scored(clean));
  const sharedItem = item("beta", null);
  const projectFit = projectFits(history, "claude", 1).get("alpha");
  assert.ok(projectFit?.wins);
  const sharedFit = at(scoreCandidates(history, "claude", 1), 0);
  const inputs = [[ALPHA, projectFit.candidate], [sharedItem, sharedFit]] as const;
  const rows = estimateFromSignals(inputs.map(([entry]) => entry), history, CAL);
  inputs.forEach(([entry, candidate], i) => {
    const expected = candidate.rangeFor(entry);
    assert.ok(expected !== null);
    const row = ranged(at(rows, i));
    assert.deepEqual([row.weightedLow, row.weightedHigh, row.count], [expected.low, expected.high, candidate.count]);
  });
});

// Project checks use an LCG and Box-Muller draws from the specified log laws.
function projectRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = nextQueueState(state);
    return (state + 0.5) / 2 ** 32;
  };
}

function drawCost(random: () => number, center: number, spread: number): number {
  const z = Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());
  return Math.exp(center + spread * z);
}

function rankOracle(costs: readonly number[]): { low: number; high: number } {
  const ordered = [...costs].sort((a, b) => a - b);
  const count = ordered.length;
  return {
    low: at(ordered, Math.max(1, Math.floor((count + 1) / 10)) - 1),
    high: at(ordered, Math.min(count, Math.ceil(9 * (count + 1) / 10)) - 1),
  };
}

test("TP-113: each of two projects keeps its basis and covers at least 78 percent in leave-one-out", (t) => {
  const random = projectRandom(101);
  const groups = [["alpha", 7], ["beta", 10]] as const;
  const history = groups.flatMap(([project, center]) =>
    Array.from({ length: 20 }, () => tagged(task(drawCost(random, center, 0.4), null), project)),
  );
  const stats = groups.map(([project]) => {
    let hits = 0;
    let wins = 0;
    history.forEach((holdout, i) => {
      if (holdout.tags.project !== project) return;
      const row = scoped(tagged(item(project, null), project), history.filter((_, j) => i !== j));
      const cost = holdout.totals.claude.weighted;
      if (row.weightedLow <= cost && cost <= row.weightedHigh) hits += 1;
      if (ownScope(row) === project) wins += 1;
    });
    t.diagnostic(`${project}: coverage=${hits}/20 wins=${wins}/20`);
    return { project, hits, wins };
  });
  for (const { project, hits, wins } of stats) {
    assert.equal(wins, 20, project);
    assert.ok(hits / 20 >= 0.78, project);
  }
});

interface TrialRange {
  readonly low: number;
  readonly high: number;
  readonly center: number;
}

function projectTrial(random: () => number, count: number, arm: "offset" | "zero") {
  const sharedCenter = 8;
  const offset = (0.75 + 1.25 * random()) * (random() < 0.5 ? -1 : 1);
  const projectCenter = sharedCenter + (arm === "offset" ? offset : 0);
  const projectSpread = arm === "offset" ? 0.4 : 0.8;
  const floor = Math.exp(Math.min(sharedCenter - 1.6448536269514722 * 0.8, projectCenter - 1.6448536269514722 * projectSpread));
  const shared = Array.from({ length: 200 }, () => task(drawCost(random, sharedCenter, 0.8), null));
  const costs: number[] = [];
  let fitCount = 0;
  for (let draw = 0; draw < 10 * count && fitCount < count; draw += 1) {
    if (draw === 10 * count - 1) assert.fail(`draw cap: ${arm} at n_fit=${count}`);
    const cost = drawCost(random, projectCenter, projectSpread);
    costs.push(cost);
    if (cost >= floor) fitCount += 1;
  }
  const newCosts = Array.from({ length: 20 }, () => drawCost(random, projectCenter, projectSpread));
  const perPct = floor / 0.1;
  const row = scoped(ALPHA, [...shared, ...costs.map((cost) => tagged(task(cost, null), "alpha"))], perPct);
  assert.ok(row.typicalPct !== null);
  const rank = { ...rankOracle(costs), center: median(costs) };
  const shown = { low: row.weightedLow, high: row.weightedHigh, center: row.typicalPct * perPct };
  const measures = ({ low, high, center }: TrialRange) => ({
    coverage: newCosts.filter((cost) => low <= cost && cost <= high).length / newCosts.length,
    width: high / low,
    centerError: Math.abs(Math.log(center) - projectCenter),
  });
  return { shown: measures(shown), rank: measures(rank), won: ownScope(row) === "alpha" };
}

for (const [arm, title] of [
  ["offset", "TP-114: the seed-101 offset fixture meets the aggregate and per-count coverage thresholds"],
  ["zero", "TP-147: the seed-101 zero-offset fixture has an aggregate project win fraction of at most 0.2"],
] as const) {
  test(title, (t) => {
    const random = projectRandom(101);
    const counts = Array.from({ length: 8 }, (_, i) => i + 9);
    const stats = counts.map((count) => {
      const trials = Array.from({ length: 100 }, () => projectTrial(random, count, arm));
      const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
      const coverage = mean(trials.map(({ shown }) => shown.coverage));
      const wins = mean(trials.map(({ won }) => Number(won)));
      const width = median(trials.map(({ shown }) => shown.width));
      const error = median(trials.map(({ shown }) => shown.centerError));
      const rankCoverage = mean(trials.map(({ rank }) => rank.coverage));
      const rankWidth = median(trials.map(({ rank }) => rank.width));
      const rankError = median(trials.map(({ rank }) => rank.centerError));
      t.diagnostic(`${arm} n_fit=${count}: coverage=${coverage.toFixed(3)} wins=${wins.toFixed(3)} width=${width.toFixed(3)} center_error=${error.toFixed(3)}; rank coverage=${rankCoverage.toFixed(3)} width=${rankWidth.toFixed(3)} center_error=${rankError.toFixed(3)}`);
      return { count, coverage, wins };
    });
    if (arm === "offset") {
      const meanCoverage = stats.reduce((sum, { coverage }) => sum + coverage, 0) / stats.length;
      assert.ok(meanCoverage >= 0.8, `seed-101 offset fixture aggregate coverage: ${meanCoverage}`);
      for (const { count, coverage } of stats) assert.ok(coverage >= 0.75, `seed-101 offset fixture coverage at n_fit=${count}: ${coverage}`);
    } else {
      const meanWins = stats.reduce((sum, { wins }) => sum + wins, 0) / stats.length;
      assert.ok(meanWins <= 0.2, `seed-101 zero-offset fixture aggregate project win fraction: ${meanWins}`);
    }
  });
}

test("TP-134: a shuffle preserves project scopes and estimate ends", () => {
  const history = projectFixture();
  const random = projectRandom(101);
  const shuffled = history.map((entry) => ({ entry, order: random() })).sort((a, b) => a.order - b.order).map(({ entry }) => entry);
  const entries = [ALPHA, tagged(item("beta", null), "beta"), item("gamma", null)];
  const rows = estimateFromSignals(entries, history, CAL);
  const reordered = estimateFromSignals(entries, shuffled, CAL);
  assert.equal(ownScope(only(rows.slice(0, 1))), "alpha");
  rows.forEach((estimate, index) => {
    const row = ranged(estimate);
    const other = ranged(at(reordered, index));
    assert.deepEqual([row.basis, row.basisName, ownScope(row)], [other.basis, other.basisName, ownScope(other)]);
    close(row.weightedLow, other.weightedLow);
    close(row.weightedHigh, other.weightedHigh);
  });
});

test("TP-135: a spent row stays shared even when its project wins", () => {
  const history = projectFixture();
  assert.equal(ownScope(scoped(ALPHA, history)), "alpha");
  const running = { ...ALPHA, spent: 500 };
  const row = scoped(running, history);
  assert.equal(row.basisName, BASIS_SPENT);
  assert.equal(ownScope(row) ?? null, null);
  assert.deepEqual(withoutGuide(row), scoped(running, withoutProjects(history)));
  assert.deepEqual(queueSum([ALPHA, running], history, CAL), queueSum([ALPHA, running], withoutProjects(history), CAL));
});

test("TP-145: a project win keeps a shared feature only when it is better on its covered tasks", () => {
  const project = costSeries(20, 500, "alpha").map((entry, i) => ({
    ...entry,
    features: i < 8 ? { files: 499 + i } : i === 8 ? { commits: 10 } : {},
  }));
  const shared = costSeries(30, 10).map((entry, i) => ({ ...entry, features: { commits: 9 + i } }));
  const history = [...shared, ...project];
  const good = { ...ALPHA, features: { files: 502 } };
  const worse = { ...ALPHA, features: { commits: 10 } };
  assert.equal(ownScope(scoped(ALPHA, history)), "alpha");
  assert.deepEqual(withoutGuide(scoped(good, history)), scoped(good, withoutProjects(history)));
  assert.equal(scoped(good, history).basisName, "files");
  assert.equal(scoped(worse, withoutProjects(history)).basisName, "commits");
  assert.equal(ownScope(scoped(worse, history)), "alpha");

  // With walk-forward ranges, the files fit has too few errors of its own to give a range to keep.
  const timedHistory = history.map(byTime);
  assert.equal(ownScope(scoped(ALPHA, timedHistory)), "alpha");
  assert.equal(ownScope(scoped(good, timedHistory)), "alpha");
  assert.equal(scoped(good, withoutProjects(timedHistory)).basisName, BASIS_ALL);
});

test("a project win keeps its feature and fallback ranges unshifted despite nonzero offsets", () => {
  const beta = costSeries(75, 10, "beta").map((entry, i) => ({
    ...entry, features: { size: (9 + i) * (1 + (i % 3) * 0.0001) },
  }));
  const alpha = costSeries(20, 500, "alpha").map((entry, i) => ({
    ...entry, features: i < 8 ? { size: (499 + i) * 0.998 } : {},
  }));
  const history = [...beta, ...alpha].map(byTime);
  const { fitted } = fitAll(history, "claude", 0);
  const feature = candidateOf(fitted.map(({ candidate }) => candidate), SIZE_MODEL);
  assert.ok(feature);
  const walk = walkForward(history, "claude", 0, fitted);
  const errors = walk.pools.get(feature) ?? [];
  const tags = walk.projects.get(feature) ?? [];
  assert.ok(errors.length >= MIN_FEATURE_ERRORS);
  const offsets = repoOffsets(errors, tags, median(errors), new Map([["alpha", alpha.length], ["beta", beta.length]]));
  assert.ok(Math.abs(offsets.get("alpha") ?? 0) > 1e-4);

  const itemWithFeature = { ...ALPHA, features: { size: 502 } };
  const kept = scoped(itemWithFeature, history);
  const neutral = scoped({ ...itemWithFeature, tags: {} }, history);
  assert.equal(kept.basisName, "size");
  assert.deepEqual(withoutGuide(kept), neutral);
  assertScaledRange(neutral, scoped(tagged(itemWithFeature, "beta"), history), Math.exp(offsets.get("beta") ?? 0));
  const projectRange = scoped(ALPHA, history);
  assert.equal(ownScope(projectRange), "alpha");
  assert.deepEqual(withoutGuide(projectRange), withoutGuide(scoped(ALPHA, [...beta, ...alpha])));
});

// ---------------------------------------------------------------------------
// The work of the walk, counted in visits
// ---------------------------------------------------------------------------

for (const rowCount of [5_000, 20_000]) {
  test(`the walk bounds predictions and task visits at ${rowCount} rows and 16 features`, (t) => {
    checkWalkVisits(rowCount, t);
  });
  test(`all type candidates together visit each of ${rowCount} tasks at most twice`, (t) => {
    const types = Math.floor(rowCount / 3);
    const history = Array.from({ length: rowCount }, (_, i) => byTime(task(100 + i, `type${i % types}`), i));
    const fitted = fitAll(history, "claude", 0).fitted.filter(({ candidate }) => candidate.model.kind === "type");
    assert.equal(fitted.length, types);
    const { visits } = walkForward(history, "claude", 0, fitted);
    t.diagnostic(`${visits} visits for ${types} types`);
    assert.ok(visits >= rowCount && visits <= 2 * rowCount, `${visits} visits`);
  });
}

function checkWalkVisits(rowCount: number, t: TestContext): void {
  const random = lcg(101);
  const names = Array.from({ length: 16 }, (_, i) => `f${i}`);
  const history = Array.from({ length: rowCount }, (_, i) => {
    const values = names.map(() => Math.floor(10 ** (1 + 4 * random())));
    const features = Object.fromEntries(names.map((name, j) => [name, at(values, j)]));
    const cost = Math.exp(3 + 0.5 * Math.log1p(at(values, 0)) + 0.7 * Math.log1p(at(values, 1)) + random());
    return byTime(task(cost, i < 4 ? "rare" : null, features), i);
  });
  const { fitted } = fitAll(history, "claude", 0);
  assert.equal(fitted.filter(({ candidate }) => candidate.model.kind === "single").length, names.length);
  const rare = candidateOf(fitted.map(({ candidate }) => candidate), { kind: "type", type: "rare" });
  assert.ok(rare, "the rare type has a candidate");
  let predictions = 0;
  let visits = 0;
  let maxPredictions = 0;
  let maxVisits = 0;
  for (const fit of fitted) {
    const walk = walkForward(history, "claude", 0, [fit]);
    if (fit.candidate === rare) {
      assert.deepEqual(walk.pools.get(rare), groupWalkErrors(history.slice(0, 4)), "the rare type has one signed walk error");
    }
    const counts = `${walk.predictions} predictions and ${walk.visits} visits for one candidate`;
    assert.ok(walk.predictions <= WALK_TARGETS, counts);
    assert.ok(walk.visits <= 2 * history.length, counts);
    predictions += walk.predictions;
    visits += walk.visits;
    maxPredictions = Math.max(maxPredictions, walk.predictions);
    maxVisits = Math.max(maxVisits, walk.visits);
  }
  const withTags = walkForward(history.map((entry) => tagged(entry, "alpha")), "claude", 0, fitted);
  assert.deepEqual([withTags.predictions, withTags.visits], [predictions, visits]);
  t.diagnostic(`${predictions} predictions and ${visits} visits for ${fitted.length} candidates`);
  t.diagnostic(`Per-candidate maxima: ${maxPredictions} predictions and ${maxVisits} visits`);
  assert.ok(predictions > 0 && predictions <= WALK_TARGETS * fitted.length, `${predictions} predictions`);
  assert.ok(visits >= predictions && visits <= 2 * history.length * fitted.length, `${visits} visits`);
}

// ---------------------------------------------------------------------------
// The queue: the sum of the costs of the open items (TP-19, TP-32 to TP-40)
// ---------------------------------------------------------------------------

const NO_WEEK: Record<"claude" | "codex", Calibration> = {
  claude: { ready: false, label: NOT_READY_LABEL },
  codex: { ready: false, label: NOT_READY_LABEL },
};

// The six sums of a queue, in the order that they are written.
const SUM_NAMES = ["expectedPct", "lowPct", "likelyLowPct", "likelyHighPct", "highPct", "spentPct"] as const;

// Items that have used the given percent of the week of WEEK_CAL each (undefined: no cost so far).
function queueItems(pcts: readonly (number | undefined)[]): EstimateItem[] {
  return pcts.map((pct, i) => item(`K${i}`, null, {}, pct === undefined ? undefined : pct * WEEK_PER_PCT));
}

function queueOf(pcts: readonly (number | undefined)[], history: readonly EstimateTask[] = percentTasks(), calibrations = WEEK_CAL): QueueSum {
  const queue = queueSum(queueItems(pcts), history, calibrations);
  assert.ok(queue !== null, "a queue was expected");
  return queue;
}

// The six sums in the order of SUM_NAMES, or null when the queue has none.
function sumsOf(queue: QueueSum): number[] | null {
  const { sums } = queue;
  return sums === null ? null : SUM_NAMES.map((name) => sums[name]);
}

function deepFrozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const inner of Object.values(value)) deepFrozen(inner);
    Object.freeze(value);
  }
  return value;
}

test("TP-32: the step of the generator from 4242 is 3779851977, the seed is 4242 and there are 4000 draws", () => {
  assert.equal(nextQueueState(4242), 3_779_851_977);
  assert.equal(QUEUE_SEED, 4242);
  assert.equal(QUEUE_DRAWS, 4000);
  // The step is exact for the largest state too, where the product is near the limit of a double.
  const top = 2 ** 32 - 1;
  assert.equal(nextQueueState(top), Number((BigInt(top) * 1664525n + 1013904223n) % 2n ** 32n));
});

test("each step of the generator equals whole-number arithmetic, from small, middle and top seeds", () => {
  for (const seed of [0, 1, QUEUE_SEED, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1]) {
    let state = seed;
    let whole = BigInt(seed);
    for (let step = 0; step < 2000; step += 1) {
      state = nextQueueState(state);
      whole = (whole * 1664525n + 1013904223n) % 2n ** 32n;
      assert.equal(state, Number(whole), `step ${step} from ${seed}`);
    }
  }
});

test("the queue costs are the usable costs in the order of a numeric compare", () => {
  const random = lcg(48);
  const usable = Array.from({ length: 2000 }, (_, i) => i % 4 === 0 ? 1 + Math.floor(120 * random()) : 10 ** (600 * random() - 300));
  const history = [0, NaN, ...usable, Infinity, -1].map((cost) => task(cost, null));
  const costs = queueCosts(history, "claude");
  const expected = [...usable].sort((a, b) => a - b);
  assert.equal(costs.length, expected.length);
  assert.equal(costs.findIndex((cost, i) => !Object.is(cost, expected[i])), -1, "index of first cost difference");
  assert.equal(queueCosts(history, "codex").length, 0);
});

test("TP-32: each draw takes the items in input order, with one step of the generator for each item that has a pool and none for an item that counts as its cost so far", () => {
  // The costs are 1 to 10 percent. In each round of four items, the first draws from all ten costs. The second
  // (20 percent) and the fourth (9.5 percent) count as their cost so far, because fewer than five tasks cost as
  // much. The third (6 percent) draws from the five tasks of 6 to 10 percent: its pool starts at index 5.
  // Five rounds make 10 draws in each sum. Each cost has its own change of up to 0.4 percent of the week, so
  // the sums are nearly all different, and a shift of one step of the generator shows in the percentiles.
  // The generator below is written with whole numbers and does not call nextQueueState.
  const round: readonly (readonly [number | undefined, readonly [number, number] | null])[] = [
    [undefined, [0, 10]],
    [20, null],
    [6, [5, 5]],
    [9.5, null],
  ];
  const plan = Array.from({ length: 5 }, () => round).flat();
  const change = lcg(7);
  const costs = Array.from({ length: 10 }, (_, i) => (i + 1) * WEEK_PER_PCT + Math.floor(change() * 0.4 * WEEK_PER_PCT));
  let state = 4242n;
  const draw = ([start, size]: readonly [number, number]): number => {
    state = (state * 1664525n + 1013904223n) % 4294967296n;
    return at(costs, start + Math.floor((Number(state) / 4294967296) * size));
  };
  const sums: number[] = [];
  let expected = 0;
  for (const [pct, pool] of plan) expected += pool === null ? (pct ?? 0) * WEEK_PER_PCT : costs.slice(pool[0], pool[0] + pool[1]).reduce((a, b) => a + b, 0) / pool[1];
  for (let i = 0; i < 4000; i += 1) {
    let total = 0;
    for (const [pct, pool] of plan) total += pool === null ? (pct ?? 0) * WEEK_PER_PCT : draw(pool);
    sums.push(total);
  }
  sums.sort((a, b) => a - b);

  const queue = queueOf(plan.map(([pct]) => pct), costs.map((cost) => task(cost, null)));
  const wanted = [expected, ...[0.1, 0.25, 0.75, 0.9].map((fraction) => percentile(sums, fraction)), 5 * 35.5 * WEEK_PER_PCT].map((value) => value / WEEK_PER_PCT);
  const actual = sumsOf(queue);
  assert.ok(actual !== null);
  actual.forEach((value, index) => close(value, at(wanted, index)));
  assert.ok(at(actual, 1) < at(actual, 4), "the draws differ");
});

test("TP-33: three items with no cost so far over four tasks of 2 percent give count 3, every sum 6 and spent 0", () => {
  const queue = queueOf([undefined, undefined, undefined], Array.from({ length: 4 }, () => task(2 * WEEK_PER_PCT, null)));
  assert.equal(queue.count, 3);
  assert.deepEqual(sumsOf(queue), [6, 6, 6, 6, 6, 0]);
});

test("TP-34: one item at 20 percent over costs of 1 to 10 percent counts as its cost so far: every sum is 20 and spent is 20", () => {
  const queue = queueOf([20]);
  assert.equal(queue.count, 1);
  assert.deepEqual(sumsOf(queue), [20, 20, 20, 20, 20, 20]);
});

test("TP-35: an item at 6 percent draws from the five tasks of 6 to 10 percent, and an item with no cost so far from all ten", () => {
  const used = queueOf([6]);
  const sums = sumsOf(used);
  assert.ok(sums !== null);
  const [expected, low, likelyLow, likelyHigh, high, spent] = sums;
  assert.equal(expected, 8);
  assert.equal(spent, 6);
  assert.ok(low !== undefined && likelyLow !== undefined && likelyHigh !== undefined && high !== undefined);
  assert.ok(6 <= low && low <= likelyLow && likelyLow <= likelyHigh && likelyHigh <= high && high <= 10, sums.join(" "));

  const fresh = sumsOf(queueOf([undefined]));
  assert.ok(fresh !== null);
  assert.equal(fresh[0], 5.5);
  assert.equal(fresh[5], 0);
});

test("TP-35: an item counts as its cost so far when fewer than 5 tasks cost as much, and draws when 5 do", () => {
  // Four tasks cost 7 percent or more: 6.5 percent counts as itself. Five cost 6 percent or more: it draws.
  assert.deepEqual(sumsOf(queueOf([6.5])), [6.5, 6.5, 6.5, 6.5, 6.5, 6.5]);
  const drawn = sumsOf(queueOf([6]));
  assert.ok(drawn !== null && drawn[1] !== drawn[4]);
});

test("TP-35: a cost so far that is 0, negative or not finite counts as no cost so far", () => {
  const base = queueOf([undefined]);
  for (const bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.deepEqual(queueOf([bad]), base, String(bad));
  }
});

test("TP-36: no items give count 0 and six sums of 0, also with no calibration and no history", () => {
  const zeros = { count: 0, sums: { expectedPct: 0, lowPct: 0, likelyLowPct: 0, likelyHighPct: 0, highPct: 0, spentPct: 0 } };
  assert.deepEqual(queueSum([], percentTasks(), WEEK_CAL), zeros);
  assert.deepEqual(queueSum([], percentTasks(), NO_WEEK), zeros);
  assert.deepEqual(queueSum([], [], NO_WEEK), zeros);
});

test("TP-37: with items, no calibration, a week that is not a finite number above 0, or two usable costs keep the count and make the six sums null", () => {
  const items = queueItems([undefined, 3]);
  const history = percentTasks();
  const nullSums = { count: 2, sums: null };
  assert.deepEqual(queueSum(items, history, NO_WEEK), nullSums);
  for (const week of [Number.POSITIVE_INFINITY, Number.NaN, 0, -1]) {
    assert.deepEqual(queueSum(items, history, { claude: ready(week), codex: ready(week) }), nullSums, String(week));
  }
  // Two tasks cost something: the third task costs 0, and a task of cost 0 is not usable.
  assert.deepEqual(queueSum(items, [task(WEEK_PER_PCT, null), task(2 * WEEK_PER_PCT, null), task(0, null)], WEEK_CAL), nullSums);
  assert.deepEqual(queueSum(items, [], WEEK_CAL), nullSums);
  // Three usable costs are enough.
  assert.notEqual(queueSum(items, [...history.slice(0, 3)], WEEK_CAL)?.sums, null);
  // The subscription decides which week and which tasks count: no task has tokens on codex.
  assert.deepEqual(queueSum(items, history, WEEK_CAL, "codex"), nullSums);
});

test("TP-37: a sum that is not a finite number makes the six sums null and keeps the count", () => {
  const huge = [task(1e308, null), task(1e308, null), task(1e308, null)];
  assert.deepEqual(queueSum(queueItems([undefined, undefined]), huge, WEEK_CAL), { count: 2, sums: null });
});

test("TP-38: five tasks of cost 0 and three tasks of 2 percent give every sum 2, so a cost of 0 is never drawn", () => {
  const history = [...Array.from({ length: 5 }, () => task(0, null)), ...Array.from({ length: 3 }, () => task(2 * WEEK_PER_PCT, null))];
  assert.deepEqual(sumsOf(queueOf([undefined], history)), [2, 2, 2, 2, 2, 0]);
});

test("TP-19: the queue gets no floor: over three tasks that are all under the floor its sums are not null, while the estimates have no basis", () => {
  const history = [1000, 2000, 3000].map((cost) => task(cost, null));
  assert.ok(3000 < FLOOR);
  assert.equal(usedEstimate(history, undefined).basis, "none");
  const sums = sumsOf(queueOf([undefined], history));
  assert.ok(sums !== null);
  close(at(sums, 0), 2000 / WEEK_PER_PCT);
  for (const value of sums.slice(0, 5)) assert.ok(value > 0 && value <= 3000 / WEEK_PER_PCT);
});

test("TP-39: 501 items give a null queue, 500 items give a queue, and 500 items with 4000 draws are quick", (t) => {
  const history = percentTasks();
  assert.equal(SYNC_MAX_OPEN_ITEMS, 500);
  assert.equal(queueSum(queueItems(Array.from({ length: SYNC_MAX_OPEN_ITEMS + 1 }, () => undefined)), history, WEEK_CAL), null);
  const pcts = Array.from({ length: SYNC_MAX_OPEN_ITEMS }, (_, i) => (i % 3 === 0 ? undefined : (i % 10) + 1));
  const start = performance.now();
  const queue = queueOf(pcts, history);
  const elapsed = performance.now() - start;
  t.diagnostic(`${elapsed.toFixed(0)} ms for ${SYNC_MAX_OPEN_ITEMS} items and ${QUEUE_DRAWS} draws`);
  assert.equal(queue.count, SYNC_MAX_OPEN_ITEMS);
  assert.ok(queue.sums !== null);
  assert.ok(elapsed < 2000, `${elapsed} ms`);
});

test("TP-40: two calls on one frozen input give the same queue, and the input is not changed", () => {
  const items = deepFrozen(queueItems([undefined, 3, 6, 20, 9.5]));
  const history = deepFrozen(percentTasks());
  const calibrations = deepFrozen({ claude: ready(WEEK_PER_PCT), codex: ready(WEEK_PER_PCT) });
  const before = JSON.stringify([items, history, calibrations]);
  const first = queueSum(items, history, calibrations);
  queueSum(queueItems([1, 2]), percentTasks(), WEEK_CAL);
  const second = queueSum(items, history, calibrations);
  assert.ok(first !== null && first.sums !== null);
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify([items, history, calibrations]), before);
});
