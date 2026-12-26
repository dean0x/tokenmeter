// Estimates for open items from finished tasks (B1 of section 4).
//
// Pure code: no file, no clock and no module state. It imports core.ts and, for
// types only, analysis.ts. The inputs are plain values that a task window, an
// open item and a history entry already match.
//
// The signal estimate (`estimateFromSignals`) fits the log of the weighted
// tokens of the finished tasks. A candidate is the history as a whole ("all"),
// the tasks of one type, a line on one feature, or a plane on two features.
// Each candidate is scored on its own tasks by its leave-one-out error divided by
// the leave-one-out error of "all" on the same tasks. The lowest score wins.
// Its range uses signed walk-forward errors when enough timed tasks give errors.
// With walk-forward ranges, a feature fit gives a range only from its own errors,
// and only when that range is narrower than the type or all range of the item.
//
// The queue sum (`queueSum`) adds up the costs of all open items by draws from the
// costs of the finished tasks.
//
// The estimate log (estimate-log.ts) holds the ranges that were shown. Here are
// the lines to write (`newLogLines`), the self-check that compares the lines
// with the cost of the finished tasks (`selfCheck`) and the time of the oldest
// line that the log must keep (`keepTime`).

import type { Calibration, TokenTotals } from "./analysis.ts";
import {
  BASIS_ALL, BASIS_NONE, BASIS_SPENT, BASIS_TYPE, SYNC_MAX_OPEN_ITEMS, TASK_FREEZE_DELAY_MS,
  type TranscriptId, compareText, percentile, rawTokens,
} from "./core.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Subscription = TranscriptId;

// The tag that names the type of a task.
const TYPE_TAG = "type";
const PROJECT_TAG = "project";
const REPO_TAG = "repo";
const MIN_PROJECT_TASKS = 9;
export const MAX_PROJECTS = 8;
const PROJECT_BLEND_TASKS = 9;
const PROJECT_GAIN = 0.9;
export const REPO_OFFSET_LIMIT = Math.log(2);
const REPO_OFFSET_BAND = { low: -REPO_OFFSET_LIMIT, high: REPO_OFFSET_LIMIT };
// The tag that names the work stage of an open item.
const STAGE_TAG = "stage";

// A finished task as the estimator reads it.
export interface EstimateTask {
  readonly tags: Readonly<Record<string, string>>;
  readonly features: Readonly<Record<string, number>>;
  readonly totals: Readonly<Record<Subscription, TokenTotals>>;
  readonly label?: string;
  // Epoch milliseconds. The walk uses a task only when both times are valid.
  readonly start?: number;
  readonly end?: number;
}

// An open item as the estimator reads it.
export interface EstimateItem {
  readonly key: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly features: Readonly<Record<string, number>>;
  // The weighted tokens that a running item has used so far. Its low end is
  // never below this. From SPENT_START_PCT of the week up, the item takes the
  // spent basis.
  readonly spent?: number;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

// An estimate needs this many finished tasks, of the same type or in all.
const MIN_GROUP_TASKS = 3;
export const WALK_TARGETS = 100;
export const MIN_ERRORS = 20;
// A line or a plane learns more numbers than a median, so its own range needs more errors.
export const MIN_FEATURE_ERRORS = 50;
// A finished task under this part of the week, in percent, is out of every fit:
// its cost says little about the cost of a task that is worth a plan.
const FIT_FLOOR_PCT = 0.1;
// A running item that has used this part of the week, in percent, or more is on
// the spent basis: its range comes from the finished tasks that cost as much.
const SPENT_START_PCT = 0.5;
// The spent range is closed, from the 10th to the 90th percentile of those costs,
// when this many finished tasks cost as much as the item has used. With fewer the
// range is open from the cost so far.
const SPENT_MIN_TASKS = 5;
// The stage of the log lines on the spent basis, whatever stage tag the item has.
const SPENT_STAGE = "run";
export const GUIDE_SIZE = 3;

// The weighted tokens of 1 percent of the week. Null while the calibration of
// the subscription is not ready, and null unless the value is a finite number
// above 0: every share of the week divides by it.
function perPctOf(calibration: Calibration): number | null {
  if (!calibration.ready) return null;
  const { perPctWeighted } = calibration;
  return Number.isFinite(perPctWeighted) && perPctWeighted > 0 ? perPctWeighted : null;
}

// The fit floor in weighted tokens: FIT_FLOOR_PCT of the week. It is 0, no floor,
// while the calibration of the subscription is not ready.
export function fitFloorOf(calibration: Calibration): number {
  const perPct = perPctOf(calibration);
  return perPct === null ? 0 : perPct * FIT_FLOOR_PCT;
}

// The part of the week, in percent, that some weighted tokens are. Null while
// the calibration of the subscription is not ready.
export function pctOfWeek(calibration: Calibration, weightedTokens: number): number | null {
  const perPct = perPctOf(calibration);
  return perPct === null ? null : weightedTokens / perPct;
}

function typeOf(tags: Readonly<Record<string, string>>): string | null {
  return Object.hasOwn(tags, TYPE_TAG) ? (tags[TYPE_TAG] ?? null) : null;
}

export function projectOf(tags: Readonly<Record<string, string>>): string | null {
  if (Object.hasOwn(tags, PROJECT_TAG)) return tags[PROJECT_TAG] ?? null;
  return Object.hasOwn(tags, REPO_TAG) ? (tags[REPO_TAG] ?? null) : null;
}

// The stage tag of an item, read as an own entry only: a stage label such as
// "constructor" must not find a member that every object already has.
function stageOf(tags: Readonly<Record<string, string>>): string | null {
  return Object.hasOwn(tags, STAGE_TAG) ? (tags[STAGE_TAG] ?? null) : null;
}

// ---------------------------------------------------------------------------
// Signal estimate: models
// ---------------------------------------------------------------------------

// A line with 2 numbers to learn needs a third task to leave one out. A plane
// with 3 numbers needs a fourth.
const MIN_LINE_TASKS = 3;
const MIN_PLANE_TASKS = 4;
// A feature fit needs this many finished tasks that carry the feature.
const MIN_FEATURE_TASKS = 8;
// A pair needs this many finished tasks that carry both features.
const MIN_PAIR_TASKS = 40;
// A pair counts only when its ratio is at most this part of the lower ratio of
// its two single fits, on the tasks of the pair.
const PAIR_GAIN = 0.95;
// A pair of columns is too close to a line when their centered 2 by 2
// determinant is below this part of the product of their variances.
const PAIR_DETERMINANT_FLOOR = 1e-9;
// The scored feature names, and the best of them that form pairs.
const MAX_FEATURE_NAMES = 16;
const MAX_PAIR_NAMES = 3;
// A leave-one-out error divides by the room that the other tasks leave. With
// less room than this the fit has nothing to learn from without that task.
const LEAVE_OUT_ROOM = 1e-9;
const MEDIAN = 0.5;
const RANGE_LOW = 0.1;
const RANGE_HIGH = 0.9;
// The budget cost of an item is this percentile of the costs or errors of its basis.
const BUDGET_FRACTION = 0.8;
// An end of the range that falls outside the sample moves outward by this part
// of the extreme error.
const WIDEN = 0.5;

export type RankedModel =
  | { readonly kind: "all" }
  | { readonly kind: "type"; readonly type: string }
  | { readonly kind: "single"; readonly feature: string }
  | { readonly kind: "pair"; readonly features: readonly [string, string] };

interface Scored {
  readonly model: RankedModel;
  // The leave-one-out error over the error of "all" on the same tasks. Lower is better.
  readonly score: number;
}

// A low end and a high end.
interface Span {
  readonly low: number;
  readonly high: number;
}

// The range of weighted tokens that a model gives an item, with the middle cost
// and the budget cost inside it.
interface ItemRange extends Span {
  // The median of the costs of the basis.
  readonly typical: number;
  // The 80th percentile of the costs of the basis.
  readonly budget: number;
  // True when a feature value of the item lay outside the values of the tasks
  // that the fit learned from, and the range is that at the nearest value.
  readonly clamped: boolean;
  // True when the prediction uses the errors of the shared all candidate.
  readonly pooled: boolean;
  readonly offsets?: ReadonlyMap<string, number>;
}

export interface Candidate extends Scored {
  // The finished tasks that the candidate was scored on.
  readonly count: number;
  // The middle raw tokens for each weighted token on those tasks.
  readonly rawRatio: number;
  // The range of weighted tokens for an item, or null when the item lacks what
  // the model needs.
  readonly rangeFor: (item: EstimateItem) => ItemRange | null;
}

interface ItemPoint {
  readonly prediction: number;
  readonly clamped: boolean;
}

interface FitCandidate extends Candidate {
  readonly pointFor: (item: EstimateItem) => ItemPoint | null;
}

// A switch over a model ends here, so a new kind fails to compile until each
// switch handles it.
function exhaustive(value: never): never {
  return value;
}

// Position in the tie order: all, type, single, pair.
function rankOf(model: RankedModel): number {
  switch (model.kind) {
    case "all":
      return 0;
    case "type":
      return 1;
    case "single":
      return 2;
    case "pair":
      return 3;
    default:
      return exhaustive(model);
  }
}

// The name that an estimate shows for its basis: a feature name, type or all. A
// pair shows both feature names.
function basisNameOf(model: RankedModel): string {
  switch (model.kind) {
    case "all":
      return BASIS_ALL;
    case "type":
      return BASIS_TYPE;
    case "single":
      return model.feature;
    case "pair":
      return `${model.features[0]}+${model.features[1]}`;
    default:
      return exhaustive(model);
  }
}

function isFeatureFit(model: RankedModel): boolean {
  return model.kind === "single" || model.kind === "pair";
}

// A type or all range is wide, and reads rough. A fit range is similar.
function basisOf(model: RankedModel): "similar" | "wide" {
  switch (model.kind) {
    case "all":
    case "type":
      return "wide";
    case "single":
    case "pair":
      return "similar";
    default:
      return exhaustive(model);
  }
}

// The lower score first. Equal scores follow the tie order, then the name.
function compareScored(a: Scored, b: Scored): number {
  return (
    a.score - b.score || rankOf(a.model) - rankOf(b.model) || compareText(basisNameOf(a.model), basisNameOf(b.model))
  );
}

// A score is an error over the error of "all". It is null when that divisor is
// zero or not finite, or when the result is not finite.
export function scoreRatio(error: number, baseline: number): number | null {
  if (!(baseline > 0) || !Number.isFinite(baseline)) return null;
  const score = error / baseline;
  return Number.isFinite(score) ? score : null;
}

// ---------------------------------------------------------------------------
// Signal estimate: fits and the range
// ---------------------------------------------------------------------------

function allFinite(values: readonly number[]): boolean {
  return values.every((value) => Number.isFinite(value));
}

function isConstant(values: readonly number[]): boolean {
  return values.every((value) => value === values[0]);
}

function sum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

// A typed array sorts by value with no compare function, which is much faster.
function sortedAscending(values: readonly number[]): number[] {
  return Array.from(Float64Array.from(values).sort());
}

// Partition until the requested rank is in place. Each partition leaves the
// values on each side of that rank in their respective halves, not in order.
function selectAt(work: Float64Array, rank: number): number {
  let left = 0;
  let right = work.length - 1;
  for (let pass = 0; pass < 16; pass += 1) {
    if (left === right) return work[rank] ?? 0;
    const pivot = work[Math.floor((left + right) / 2)] ?? 0;
    let i = left;
    let j = right;
    for (; i <= j; i += 1, j -= 1) {
      for (; i <= right && (work[i] ?? pivot) < pivot; i += 1) { /* scan */ }
      for (; j >= left && (work[j] ?? pivot) > pivot; j -= 1) { /* scan */ }
      if (i > j) break;
      const value = work[i] ?? pivot;
      work[i] = work[j] ?? pivot;
      work[j] = value;
    }
    if (rank <= j) right = j;
    else if (rank >= i) left = i;
    else return work[rank] ?? 0;
  }
  // Bound the work when the pivot repeatedly leaves an unbalanced partition.
  return work.sort()[rank] ?? 0;
}

export function medianOf(values: readonly number[]): number {
  const size = values.length;
  if (size < 64) return percentile(sortedAscending(values), MEDIAN);
  const work = Float64Array.from(values);
  // Use the typed sort's order for NaN and signed zeros.
  for (const value of work) {
    if (Number.isNaN(value) || (value === 0 && Object.is(value, -0))) return percentile(Array.from(work.sort()), MEDIAN);
  }
  const position = MEDIAN * (size - 1);
  const rank = Math.floor(position);
  const low = selectAt(work, rank);
  let high = low;
  if (rank !== position) {
    high = Number.POSITIVE_INFINITY;
    for (let i = rank + 1; i < size; i += 1) high = Math.min(high, work[i] ?? high);
  }
  return low + (high - low) * (position - rank);
}

export interface LineFit {
  readonly intercept: number;
  readonly slope: number;
  // The error of each task when the line is fitted without it: actual minus
  // predicted, in the input order.
  readonly errors: readonly number[];
}

// Least squares y = intercept + slope z, with the leave-one-out errors in closed
// form. Null for fewer than 3 tasks, all-equal z values, or a result that is
// not finite. It never throws.
export function fitLine(zs: readonly number[], ys: readonly number[]): LineFit | null {
  const count = zs.length;
  if (count < MIN_LINE_TASKS || ys.length !== count || !allFinite(zs) || !allFinite(ys) || isConstant(zs)) return null;
  const meanZ = sum(zs) / count;
  const meanY = sum(ys) / count;
  let spreadZ = 0;
  let covariance = 0;
  for (let index = 0; index < count; index += 1) {
    const dz = (zs[index] ?? Number.NaN) - meanZ;
    spreadZ += dz * dz;
    covariance += dz * ((ys[index] ?? Number.NaN) - meanY);
  }
  const slope = covariance / spreadZ;
  const intercept = meanY - slope * meanZ;
  if (!(spreadZ > 0) || !Number.isFinite(slope) || !Number.isFinite(intercept)) return null;
  const errors: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const z = zs[index] ?? Number.NaN;
    const dz = z - meanZ;
    const room = 1 - 1 / count - (dz * dz) / spreadZ;
    const error = ((ys[index] ?? Number.NaN) - intercept - slope * z) / room;
    if (!(room > LEAVE_OUT_ROOM) || !Number.isFinite(error)) return null;
    errors.push(error);
  }
  return { intercept, slope, errors };
}

export interface PlaneFit {
  readonly intercept: number;
  readonly slopes: readonly [number, number];
  // As in LineFit.
  readonly errors: readonly number[];
}

// Least squares y = intercept + s1 z1 + s2 z2. Null for fewer than 4 tasks, an
// all-equal column, a centered 2 by 2 determinant below PAIR_DETERMINANT_FLOOR
// times the product of the two variances (a relative floor, so the decision
// does not change when both columns are scaled by one factor), or a result that
// is not finite. It never throws.
export function fitPlane(z1s: readonly number[], z2s: readonly number[], ys: readonly number[]): PlaneFit | null {
  const count = ys.length;
  if (count < MIN_PLANE_TASKS || z1s.length !== count || z2s.length !== count) return null;
  if (!allFinite(z1s) || !allFinite(z2s) || !allFinite(ys) || isConstant(z1s) || isConstant(z2s)) return null;
  const mean1 = sum(z1s) / count;
  const mean2 = sum(z2s) / count;
  const meanY = sum(ys) / count;
  let s11 = 0;
  let s22 = 0;
  let s12 = 0;
  let s1y = 0;
  let s2y = 0;
  for (let index = 0; index < count; index += 1) {
    const d1 = (z1s[index] ?? Number.NaN) - mean1;
    const d2 = (z2s[index] ?? Number.NaN) - mean2;
    const dy = (ys[index] ?? Number.NaN) - meanY;
    s11 += d1 * d1;
    s22 += d2 * d2;
    s12 += d1 * d2;
    s1y += d1 * dy;
    s2y += d2 * dy;
  }
  const product = s11 * s22;
  const determinant = product - s12 * s12;
  if (!(s11 > 0) || !(s22 > 0) || !(determinant >= PAIR_DETERMINANT_FLOOR * product)) return null;
  const slope1 = (s22 * s1y - s12 * s2y) / determinant;
  const slope2 = (s11 * s2y - s12 * s1y) / determinant;
  const intercept = meanY - slope1 * mean1 - slope2 * mean2;
  if (!Number.isFinite(slope1) || !Number.isFinite(slope2) || !Number.isFinite(intercept)) return null;
  const errors: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const z1 = z1s[index] ?? Number.NaN;
    const z2 = z2s[index] ?? Number.NaN;
    const d1 = z1 - mean1;
    const d2 = z2 - mean2;
    const room = 1 - 1 / count - (s22 * d1 * d1 - 2 * s12 * d1 * d2 + s11 * d2 * d2) / determinant;
    const error = ((ys[index] ?? Number.NaN) - intercept - slope1 * z1 - slope2 * z2) / room;
    if (!(room > LEAVE_OUT_ROOM) || !Number.isFinite(error)) return null;
    errors.push(error);
  }
  return { intercept, slopes: [slope1, slope2], errors };
}

// The two ends of the 80% range, as shifts of a log prediction, from errors
// sorted ascending. The 1-based indexes are
// floor(0.1 (n + 1)) and ceil(0.9 (n + 1)), worked out in whole numbers so that
// no rounding error moves one. An index outside 1 to n moves that end outward by
// half the extreme error.
export function rangeShifts(sortedErrors: readonly number[]): Span {
  const count = sortedErrors.length;
  if (count === 0) return { low: 0, high: 0 };
  const lowIndex = Math.floor((count + 1) / 10);
  const highIndex = Math.ceil((9 * (count + 1)) / 10);
  const first = sortedErrors[0] ?? 0;
  const last = sortedErrors[count - 1] ?? 0;
  return {
    low: lowIndex >= 1 ? (sortedErrors[lowIndex - 1] ?? first) : first - WIDEN * Math.abs(first),
    high: highIndex <= count ? (sortedErrors[highIndex - 1] ?? last) : last + WIDEN * Math.abs(last),
  };
}

// ---------------------------------------------------------------------------
// Signal estimate: scoring
// ---------------------------------------------------------------------------

// A finished task with tokens on the subscription.
interface Observed {
  // The log of its weighted tokens.
  readonly y: number;
  readonly weighted: number;
  // Raw tokens for each weighted token.
  readonly ratio: number;
  readonly type: string | null;
  readonly project: string | null;
  readonly label: string | null;
  readonly start: number | null;
  readonly end: number | null;
  readonly index: number;
  // log(1 + value) of each feature that the task carries.
  readonly z: ReadonlyMap<string, number>;
}

// A finished task with the error of the "all" prediction of it: the distance of
// its cost from the middle of the other tasks. A score divides by the middle of
// these errors on its own tasks.
interface Sample extends Observed {
  readonly baseline: number;
}

// The leave-one-out errors have the same order as the samples in the group.
interface Fitted {
  readonly candidate: FitCandidate;
  readonly group: readonly Sample[];
  readonly errors: readonly number[];
}

function isFeatureValue(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// The finished tasks with a finite cost above 0.
function observedOf(history: readonly EstimateTask[], subscription: Subscription): Observed[] {
  const observed: Observed[] = [];
  for (const [index, entry] of history.entries()) {
    const totals = entry.totals[subscription];
    const weightedTokens = totals.weighted;
    if (!(weightedTokens > 0) || !Number.isFinite(weightedTokens)) continue;
    const z = new Map<string, number>();
    for (const [name, value] of Object.entries(entry.features)) {
      if (isFeatureValue(value)) z.set(name, Math.log1p(value));
    }
    const { start, end } = entry;
    const finishedAt = end !== undefined && Number.isFinite(end) ? end : null;
    const timed = start !== undefined && Number.isFinite(start) && finishedAt !== null && start <= finishedAt;
    observed.push({
      y: Math.log(weightedTokens),
      weighted: weightedTokens,
      ratio: rawTokens(totals) / weightedTokens,
      type: typeOf(entry.tags),
      project: projectOf(entry.tags),
      label: entry.label ?? null,
      start: timed ? start : null,
      end: finishedAt,
      index,
      z,
    });
  }
  return observed;
}

// Each item with its leave-one-out error: the distance of its y from the median
// of the y of the other items. Needs 3 or more items.
function leaveOneOut<T extends { readonly y: number }>(items: readonly T[]): Array<{ readonly item: T; readonly error: number }> {
  const values = items.map((item) => item.y);
  const order = values.map((_, index) => index).sort((a, b) => (values[a] ?? 0) - (values[b] ?? 0));
  const sorted = order.map((index) => values[index] ?? 0);
  const rank = new Array<number>(values.length).fill(0);
  order.forEach((index, position) => {
    rank[index] = position;
  });
  // The median of the other values sits at this position of the sorted others.
  const position = MEDIAN * (values.length - 2);
  const below = Math.floor(position);
  const above = Math.ceil(position);
  return items.map((item, index) => {
    const skip = rank[index] ?? 0;
    const pick = (at: number): number => sorted[at < skip ? at : at + 1] ?? 0;
    const low = pick(below);
    return { item, error: Math.abs(item.y - (low + (pick(above) - low) * (position - below))) };
  });
}

function withBaseline(observed: readonly Observed[]): Sample[] {
  return leaveOneOut(observed).map(({ item, error }) => ({ ...item, baseline: error }));
}

function ysOf(group: readonly Sample[]): number[] {
  return group.map((sample) => sample.y);
}

// The middle baseline of a group: the divisor of every score on its tasks.
function baselineOf(group: readonly Sample[]): number {
  return medianOf(group.map((sample) => sample.baseline));
}

// The score of the errors on a group's tasks, or null for an unusable baseline.
function scoreOf(errors: readonly number[], baseline: number): number | null {
  return scoreRatio(medianOf(errors.map(Math.abs)), baseline);
}

type ValuesForGroup<T> = (group: readonly Sample[]) => T;

// Reuse a value only for the same samples in the same order. The first sample
// narrows the search without a scan of other groups, such as disjoint types.
function groupValues<T>(compute: ValuesForGroup<T>): ValuesForGroup<T> {
  const byFirst = new Map<Sample | undefined, { group: readonly Sample[]; value: T }[]>();
  return (group) => {
    const first = group[0];
    const entries = byFirst.get(first);
    if (entries !== undefined) {
      for (const entry of entries) {
        const known = entry.group;
        if (known === group || (known.length === group.length && group.every((sample, i) => sample === known[i]))) {
          return entry.value;
        }
      }
    }
    const value = compute(group);
    const entry = { group, value };
    if (entries === undefined) byFirst.set(first, [entry]);
    else entries.push(entry);
    return value;
  };
}

interface GroupStanding {
  readonly baseline: number;
  readonly rawRatio: number;
}

// What every candidate reports about its own tasks.
type Standing = Pick<Candidate, "score" | "count" | "rawRatio">;

function standingOf(count: number, errors: readonly number[], { baseline, rawRatio }: GroupStanding): Standing | null {
  const score = scoreOf(errors, baseline);
  return score === null ? null : { score, count, rawRatio };
}

// The tasks that carry the feature, and its value on each.
function carrying(samples: readonly Sample[], feature: string): { group: readonly Sample[]; zs: number[] } {
  const group: Sample[] = [];
  const zs: number[] = [];
  for (const sample of samples) {
    const z = sample.z.get(feature);
    if (z === undefined) continue;
    group.push(sample);
    zs.push(z);
  }
  return { group: group.length === samples.length ? samples : group, zs };
}

// The tasks that carry both features, and the values on each.
function carryingBoth(samples: readonly Sample[], first: string, second: string): { group: readonly Sample[]; z1s: number[]; z2s: number[] } {
  const group: Sample[] = [];
  const z1s: number[] = [];
  const z2s: number[] = [];
  for (const sample of samples) {
    const z1 = sample.z.get(first);
    const z2 = sample.z.get(second);
    if (z1 === undefined || z2 === undefined) continue;
    group.push(sample);
    z1s.push(z1);
    z2s.push(z2);
  }
  return { group: group.length === samples.length ? samples : group, z1s, z2s };
}

// The values that are not null, in order.
function kept<T>(values: readonly (T | null)[]): T[] {
  return values.filter((value): value is T => value !== null);
}

function featureValue(features: Readonly<Record<string, number>>, name: string): number | null {
  const value = Object.hasOwn(features, name) ? features[name] : undefined;
  return isFeatureValue(value) ? Math.log1p(value) : null;
}

// The shifts of a log prediction that give the ends of the range, the typical
// cost and the budget cost of a fit.
interface Shifts extends Span {
  readonly typical: number;
  readonly budget: number;
}

// Sort the errors once for all four shifts.
function shiftsOf(errors: readonly number[]): Shifts {
  const sorted = sortedAscending(errors);
  return { ...rangeShifts(sorted), typical: percentile(sorted, MEDIAN), budget: percentile(sorted, BUDGET_FRACTION) };
}

// The smallest and the largest of the values.
function boundsOf(values: readonly number[]): Span {
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  return { low, high };
}

function clampTo(value: number, bounds: Span): number {
  return Math.min(Math.max(value, bounds.low), bounds.high);
}

// The range at a prediction, or null unless its low end is above 0 and its high
// end is finite.
function rangeAt(prediction: number, shifts: Shifts, clamped: boolean): ItemRange | null {
  const low = Math.exp(prediction + shifts.low);
  const high = Math.exp(prediction + shifts.high);
  if (!(low > 0) || !Number.isFinite(high)) return null;
  return { low, high, typical: Math.exp(prediction + shifts.typical), budget: Math.exp(prediction + shifts.budget), clamped, pooled: false };
}

// Type and all: the 10th, 50th, 80th and 90th percentile of the weighted tokens of the group.
function groupCandidate(
  model: RankedModel, group: readonly Sample[], standingFor: ValuesForGroup<GroupStanding>,
): Fitted | null {
  if (group.length < MIN_GROUP_TASKS) return null;
  const errors = leaveOneOut(group).map(({ error }) => error);
  const standing = standingOf(group.length, errors, standingFor(group));
  if (standing === null) return null;
  const costs = sortedAscending(group.map((sample) => sample.weighted));
  const range: ItemRange = {
    low: percentile(costs, RANGE_LOW),
    high: percentile(costs, RANGE_HIGH),
    typical: percentile(costs, MEDIAN),
    budget: percentile(costs, BUDGET_FRACTION),
    clamped: false,
    pooled: false,
  };
  const type = model.kind === "type" ? model.type : null;
  const applies = (item: EstimateItem): boolean => type === null || typeOf(item.tags) === type;
  const point = { prediction: medianOf(ysOf(group)), clamped: false };
  const candidate: FitCandidate = {
    ...standing,
    model,
    pointFor: (item) => applies(item) ? point : null,
    rangeFor: (item) => applies(item) ? range : null,
  };
  return { candidate, group, errors };
}

function singleCandidate(
  feature: string, samples: readonly Sample[], standingFor: ValuesForGroup<GroupStanding>,
): Fitted | null {
  const { group, zs } = carrying(samples, feature);
  const fit = fitLine(zs, ysOf(group));
  if (fit === null) return null;
  const standing = standingOf(group.length, fit.errors, standingFor(group));
  if (standing === null) return null;
  const shifts = shiftsOf(fit.errors);
  const bounds = boundsOf(zs);
  const pointFor = (item: EstimateItem): ItemPoint | null => {
    const z = featureValue(item.features, feature);
    if (z === null) return null;
    // The fit does not predict outside the values that it learned from.
    const inside = clampTo(z, bounds);
    return { prediction: fit.intercept + fit.slope * inside, clamped: inside !== z };
  };
  const candidate: FitCandidate = {
    ...standing,
    model: { kind: "single", feature },
    pointFor,
    rangeFor: (item) => {
      const point = pointFor(item);
      return point === null ? null : rangeAt(point.prediction, shifts, point.clamped);
    },
  };
  return { candidate, group, errors: fit.errors };
}

// The score of one line fitted to a group, or null.
function lineScore(group: readonly Sample[], zs: readonly number[], baseline: number): number | null {
  const fit = fitLine(zs, ysOf(group));
  return fit === null ? null : scoreOf(fit.errors, baseline);
}

function pairCandidate(
  names: readonly [string, string], samples: readonly Sample[], standingFor: ValuesForGroup<GroupStanding>,
): Fitted | null {
  const [first, second] = names;
  const { group, z1s, z2s } = carryingBoth(samples, first, second);
  if (group.length < MIN_PAIR_TASKS) return null;
  const fit = fitPlane(z1s, z2s, ysOf(group));
  if (fit === null) return null;
  const stats = standingFor(group);
  const standing = standingOf(group.length, fit.errors, stats);
  if (standing === null) return null;
  // A single fit that cannot be scored on these tasks does not stand in the way.
  const better = Math.min(
    lineScore(group, z1s, stats.baseline) ?? Number.POSITIVE_INFINITY,
    lineScore(group, z2s, stats.baseline) ?? Number.POSITIVE_INFINITY,
  );
  if (standing.score > PAIR_GAIN * better) return null;
  const shifts = shiftsOf(fit.errors);
  const bounds1 = boundsOf(z1s);
  const bounds2 = boundsOf(z2s);
  const pointFor = (item: EstimateItem): ItemPoint | null => {
    const z1 = featureValue(item.features, first);
    const z2 = featureValue(item.features, second);
    if (z1 === null || z2 === null) return null;
    const inside1 = clampTo(z1, bounds1);
    const inside2 = clampTo(z2, bounds2);
    return {
      prediction: fit.intercept + fit.slopes[0] * inside1 + fit.slopes[1] * inside2,
      clamped: inside1 !== z1 || inside2 !== z2,
    };
  };
  const candidate: FitCandidate = {
    ...standing,
    model: { kind: "pair", features: names },
    pointFor,
    rangeFor: (item) => {
      const point = pointFor(item);
      return point === null ? null : rangeAt(point.prediction, shifts, point.clamped);
    },
  };
  return { candidate, group, errors: fit.errors };
}

// The names of the features that tasks carry, with their task counts: at most
// MAX_FEATURE_NAMES names with enough tasks, the most tasks first, ties by name.
function scoredFeatureNames(samples: readonly Sample[]): string[] {
  const counts = new Map<string, number>();
  for (const sample of samples) {
    for (const name of sample.z.keys()) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, count]) => count >= MIN_FEATURE_TASKS)
    .sort(([nameA, countA], [nameB, countB]) => countB - countA || compareText(nameA, nameB))
    .slice(0, MAX_FEATURE_NAMES)
    .map(([name]) => name);
}

// The candidate on the whole history.
function allCandidates(samples: readonly Sample[], standingFor: ValuesForGroup<GroupStanding>): Fitted[] {
  return kept([groupCandidate({ kind: "all" }, samples, standingFor)]);
}

// One candidate for each type with enough tasks, by type name.
function typeCandidates(samples: readonly Sample[], standingFor: ValuesForGroup<GroupStanding>): Fitted[] {
  const types = [...groupBy(samples, typeKey)].sort(([a], [b]) => compareText(a, b));
  return kept(types.map(([type, group]) => groupCandidate({ kind: "type", type }, group, standingFor)));
}

// One candidate for each scored feature name, by name.
function singleCandidates(samples: readonly Sample[], standingFor: ValuesForGroup<GroupStanding>): Fitted[] {
  return kept(scoredFeatureNames(samples).sort(compareText).map((name) => singleCandidate(name, samples, standingFor)));
}

// One candidate for each pair of the MAX_PAIR_NAMES features with the best single
// scores, by name.
function pairCandidates(
  samples: readonly Sample[], singles: readonly Fitted[], standingFor: ValuesForGroup<GroupStanding>,
): Fitted[] {
  const best = singles.map(({ candidate }) => candidate).sort(compareScored).slice(0, MAX_PAIR_NAMES);
  const names = best.flatMap((candidate) => (candidate.model.kind === "single" ? [candidate.model.feature] : [])).sort(compareText);
  return kept(names.flatMap((first, at) => names.slice(at + 1).map((second) => pairCandidate([first, second], samples, standingFor))));
}

// The tasks of each key, in the order given. A task with a null key is in no group.
function groupBy<T extends Observed>(tasks: readonly T[], keyOf: (task: Observed) => string | null): ReadonlyMap<string, readonly T[]> {
  const groups = new Map<string, T[]>();
  for (const task of tasks) {
    const key = keyOf(task);
    if (key === null) continue;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [task]);
    else group.push(task);
  }
  return groups;
}

const typeKey = (task: Observed): string | null => task.type;
const projectKey = (task: Observed): string | null => task.project;

interface FitPass {
  readonly samples: readonly Sample[];
  readonly fitted: readonly Fitted[];
  readonly observed: readonly Observed[];
  readonly projectGroups: {
    readonly fit: ReadonlyMap<string, readonly Sample[]>;
    readonly rank: ReadonlyMap<string, readonly Observed[]>;
  };
}

export function fitAll(history: readonly EstimateTask[], subscription: Subscription, floor: number): FitPass {
  const observed = observedOf(history, subscription);
  // A NaN floor leaves every task out of the fit.
  const forFit = observed.filter(({ weighted }) => weighted >= floor);
  const samples = forFit.length < MIN_GROUP_TASKS ? [] : withBaseline(forFit);
  const standingFor = groupValues((group) => ({
    baseline: baselineOf(group), rawRatio: medianOf(group.map((sample) => sample.ratio)),
  }));
  const singles = singleCandidates(samples, standingFor);
  const fitted = [
    ...allCandidates(samples, standingFor), ...typeCandidates(samples, standingFor),
    ...singles, ...pairCandidates(samples, singles, standingFor),
  ];
  return { samples, fitted, observed, projectGroups: { fit: groupBy(samples, projectKey), rank: groupBy(observed, projectKey) } };
}

// ---------------------------------------------------------------------------
// The guide: past costs of the same repo
// ---------------------------------------------------------------------------

interface GuideIndex {
  readonly values: readonly number[];
  readonly buckets: ReadonlyMap<number, readonly Observed[]>;
  readonly missing: readonly Observed[];
}

function compareGuideTasks(a: Observed, b: Observed): number {
  if (a.end !== b.end) {
    if (a.end === null) return 1;
    if (b.end === null) return -1;
    return b.end - a.end;
  }
  return compareText(a.label ?? "", b.label ?? "") || a.index - b.index;
}

// At most four entries take part in a sort, no matter how large the history is.
function bestGuideTasks(best: readonly Observed[], task: Observed): readonly Observed[] {
  const last = best[GUIDE_SIZE - 1];
  if (last !== undefined && compareGuideTasks(task, last) >= 0) return best;
  const next = [...best, task].sort(compareGuideTasks);
  if (next.length > GUIDE_SIZE) next.pop();
  return next;
}

function guideIndex(tasks: readonly Observed[], feature: string): GuideIndex {
  const buckets = new Map<number, readonly Observed[]>();
  let missing: readonly Observed[] = [];
  for (const task of tasks) {
    const value = task.z.get(feature);
    if (value === undefined) missing = bestGuideTasks(missing, task);
    else buckets.set(value, bestGuideTasks(buckets.get(value) ?? [], task));
  }
  return { values: sortedAscending([...buckets.keys()]), buckets, missing };
}

// Merge the two sides of the value index. At equal distance, take the best
// remaining task across both buckets, not the whole of one bucket first.
function nearestGuideTasks(index: GuideIndex, z: number): { tasks: readonly Observed[]; visits: number } {
  let right = firstAtOrAbove(index.values, z);
  let left = right - 1;
  let leftAt = 0;
  let rightAt = 0;
  let visits = 0;
  const tasks: Observed[] = [];
  for (let i = 0; i < GUIDE_SIZE; i++) {
    const below = index.values[left];
    const above = index.values[right];
    const leftTasks = below === undefined ? undefined : index.buckets.get(below);
    const rightTasks = above === undefined ? undefined : index.buckets.get(above);
    const a = leftTasks?.[leftAt];
    const b = rightTasks?.[rightAt];
    if (a !== undefined) visits++;
    if (b !== undefined) visits++;
    const distanceOrder = (z - (below ?? z)) - ((above ?? z) - z);
    if (a !== undefined && (b === undefined || (distanceOrder || compareGuideTasks(a, b)) <= 0)) {
      tasks.push(a);
      if (++leftAt === leftTasks?.length) {
        left--;
        leftAt = 0;
      }
    } else if (b !== undefined) {
      tasks.push(b);
      if (++rightAt === rightTasks?.length) {
        right++;
        rightAt = 0;
      }
    } else {
      break;
    }
  }
  return { tasks: [...tasks, ...index.missing.slice(0, GUIDE_SIZE - tasks.length)], visits };
}

interface GuideQuery {
  readonly item: EstimateItem;
  readonly model: RankedModel | null;
}

interface GuideRepo {
  readonly tasks: readonly Observed[];
  readonly newest: readonly Observed[];
  readonly features: Map<string, GuideIndex>;
}

function guideSearch(rank: FitPass["projectGroups"]["rank"], items: readonly EstimateItem[], perPct: number) {
  const openKeys = new Set(items.map(({ key }) => key));
  const floor = perPct * FIT_FLOOR_PCT;
  const repos = new Map<string, GuideRepo>();
  let visits = 0;
  const tasksFor = (repo: GuideRepo, item: EstimateItem, model: RankedModel | null): readonly Observed[] => {
    if (model?.kind !== "single") return repo.newest;
    const z = featureValue(item.features, model.feature);
    if (z === null) return repo.newest;
    let index = repo.features.get(model.feature);
    if (index === undefined) {
      visits += repo.tasks.length;
      index = guideIndex(repo.tasks, model.feature);
      repo.features.set(model.feature, index);
    }
    const nearest = nearestGuideTasks(index, z);
    visits += nearest.visits;
    return nearest.tasks;
  };
  const costsFor = (project: string | null, item: EstimateItem, model: RankedModel | null): readonly number[] | undefined => {
    if (project === null) return undefined;
    let repo = repos.get(project);
    if (repo === undefined) {
      const tasks: Observed[] = [];
      let newest: readonly Observed[] = [];
      for (const task of rank.get(project) ?? []) {
        visits++;
        if (task.weighted < floor || (task.label !== null && openKeys.has(task.label))) continue;
        tasks.push(task);
        newest = bestGuideTasks(newest, task);
      }
      repo = { tasks, newest, features: new Map() };
      repos.set(project, repo);
    }
    const costs: number[] = [];
    for (const task of tasksFor(repo, item, model)) {
      visits++;
      const pct = finitePositive(task.weighted / perPct);
      if (pct === null) return undefined;
      costs.push(pct);
    }
    return costs.length === 0 ? undefined : costs;
  };
  return { costsFor, get visits() { return visits; } };
}

// Counts task visits in the repo and feature indexes and at query time. The
// binary search reads only numeric keys, and does not visit history tasks.
export function similarCosts(queries: readonly GuideQuery[], rank: FitPass["projectGroups"]["rank"], calibration: Calibration) {
  const perPct = perPctOf(calibration);
  if (perPct === null) return { guides: queries.map(() => undefined), visits: 0 };
  const search = guideSearch(rank, queries.map(({ item }) => item), perPct);
  const guides = queries.map(({ item, model }) => search.costsFor(projectOf(item.tags), item, model));
  return { guides, visits: search.visits };
}

// ---------------------------------------------------------------------------
// Signal estimate: walk-forward errors
// ---------------------------------------------------------------------------

type TimedObserved = Observed & { readonly start: number; readonly end: number };
type WalkPoint = Pick<TimedObserved, "start" | "y" | "z" | "project">;

interface WalkPrefix {
  readonly add: (point: WalkPoint) => void;
  readonly predict: (point: WalkPoint) => number | null;
}

function appliesTo(model: RankedModel, task: Observed): boolean {
  switch (model.kind) {
    case "all": return true;
    case "type": return model.type === task.type;
    case "single": return task.z.has(model.feature);
    case "pair": return task.z.has(model.features[0]) && task.z.has(model.features[1]);
    default: return exhaustive(model);
  }
}

function medianPrefix(): WalkPrefix {
  const ys: number[] = [];
  return {
    add: ({ y }) => { ys.splice(firstAtOrAbove(ys, y), 0, y); },
    predict: () => ys.length < MIN_GROUP_TASKS ? null : percentile(ys, MEDIAN),
  };
}

function regressionPrefix(first: string, second?: string): WalkPrefix {
  let count = 0;
  let mean1 = 0;
  let mean2 = 0;
  let meanY = 0;
  let s11 = 0;
  let s22 = 0;
  let s12 = 0;
  let s1y = 0;
  let s2y = 0;
  const bounds1 = { low: Infinity, high: -Infinity };
  const bounds2 = { low: Infinity, high: -Infinity };
  return {
    add: ({ y, z }) => {
      const z1 = z.get(first);
      const z2 = second === undefined ? 0 : z.get(second);
      if (z1 === undefined || z2 === undefined) return;
      count += 1;
      // Welford updates keep the same centered sums as fitLine and fitPlane.
      const d1 = z1 - mean1;
      mean1 += d1 / count;
      meanY += (y - meanY) / count;
      s11 += d1 * (z1 - mean1);
      s1y += d1 * (y - meanY);
      bounds1.low = Math.min(bounds1.low, z1);
      bounds1.high = Math.max(bounds1.high, z1);
      if (second === undefined) return;
      const d2 = z2 - mean2;
      mean2 += d2 / count;
      s22 += d2 * (z2 - mean2);
      s12 += d1 * (z2 - mean2);
      s2y += d2 * (y - meanY);
      bounds2.low = Math.min(bounds2.low, z2);
      bounds2.high = Math.max(bounds2.high, z2);
    },
    predict: ({ z }) => {
      const z1 = z.get(first);
      if (z1 === undefined || !(bounds1.low < bounds1.high) || !(s11 > 0)) return null;
      const x1 = clampTo(z1, bounds1) - mean1;
      if (second === undefined) return count < MIN_FEATURE_TASKS ? null : meanY + (s1y / s11) * x1;
      const z2 = z.get(second);
      if (count < MIN_PAIR_TASKS || z2 === undefined || !(s22 > 0)) return null;
      const product = s11 * s22;
      const determinant = product - s12 * s12;
      if (!(determinant > 0) || !(determinant >= PAIR_DETERMINANT_FLOOR * product)) return null;
      const slope1 = (s22 * s1y - s12 * s2y) / determinant;
      const slope2 = (s11 * s2y - s12 * s1y) / determinant;
      return meanY + slope1 * x1 + slope2 * (clampTo(z2, bounds2) - mean2);
    },
  };
}

function prefixOf(model: RankedModel): WalkPrefix {
  switch (model.kind) {
    case "all":
    case "type": return medianPrefix();
    case "single": return regressionPrefix(model.feature);
    case "pair": return regressionPrefix(...model.features);
    default: return exhaustive(model);
  }
}

function walkCandidate(model: RankedModel, newest: readonly TimedObserved[], members: readonly TimedObserved[]) {
  const targets: WalkPoint[] = [];
  let visits = 0;
  for (const task of newest) {
    visits += 1;
    if (!appliesTo(model, task)) continue;
    targets.push({ start: task.start, y: task.y, z: task.z, project: task.project });
    if (targets.length === WALK_TARGETS) break;
  }
  const errors: number[] = [];
  const projects: (string | null)[] = [];
  if (targets.length === 0) return { errors, projects, predictions: 0, visits };
  const prefix = prefixOf(model);
  let predictions = 0;
  const record = (target: WalkPoint): void => {
    predictions += 1;
    const prediction = prefix.predict(target);
    if (prediction === null) return;
    const error = target.y - prediction;
    if (!Number.isFinite(error)) return;
    errors.push(error);
    projects.push(target.project);
  };
  // Merge in time order. Each iteration removes one of at most WALK_TARGETS targets.
  let target = targets.pop();
  for (const member of members) {
    visits += 1;
    for (; target !== undefined && target.start - member.end < TASK_FREEZE_DELAY_MS; target = targets.pop()) record(target);
    if (target === undefined) break;
    if (appliesTo(model, member)) prefix.add(member);
  }
  for (; target !== undefined; target = targets.pop()) record(target);
  return { errors, projects, predictions, visits };
}

interface WalkForward {
  readonly pools: ReadonlyMap<Candidate, readonly number[]>;
  readonly projects: ReadonlyMap<Candidate, readonly (string | null)[]>;
  readonly predictions: number;
  readonly visits: number;
}

function walkForwardOf(observed: readonly Observed[], floor: number, fitted: readonly Fitted[]): WalkForward {
  const pools = new Map<Candidate, readonly number[]>();
  const projects = new Map<Candidate, readonly (string | null)[]>();
  let predictions = 0;
  let visits = 0;
  if (fitted.length === 0) return { pools, projects, predictions, visits };
  // A task below the floor is in no fit, so it is no target and no prefix member.
  const timed = observed.filter(
    (task): task is TimedObserved => task.start !== null && task.end !== null && task.weighted >= floor,
  );
  const members = [...timed].sort((a, b) => a.end - b.end);
  const newest = timed.sort((a, b) => b.start - a.start || b.end - a.end || b.index - a.index);
  // A type candidate walks only the tasks of its type, in the same order.
  const membersOf = groupBy(members, typeKey);
  const newestOf = groupBy(newest, typeKey);
  for (const { candidate } of fitted) {
    const { model } = candidate;
    const walk = model.kind === "type"
      ? walkCandidate(model, newestOf.get(model.type) ?? [], membersOf.get(model.type) ?? [])
      : walkCandidate(model, newest, members);
    pools.set(candidate, walk.errors);
    projects.set(candidate, walk.projects);
    predictions += walk.predictions;
    visits += walk.visits;
  }
  return { pools, projects, predictions, visits };
}

// Signed errors and their target projects, keyed by the candidates of the same fit pass.
export function walkForward(
  history: readonly EstimateTask[], subscription: Subscription, floor: number, fitted: readonly Fitted[],
): WalkForward {
  return walkForwardOf(observedOf(history, subscription), floor, fitted);
}

// Compare each repo with the median of the pool that sets the range.
export function repoOffsets(
  errors: readonly number[], projects: readonly (string | null)[], median: number, fitCounts: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  const offsets = new Map<string, number>();
  if (errors.length !== projects.length || !Number.isFinite(median)) return offsets;
  const sums = new Map<string, { sum: number; count: number }>();
  for (let i = 0; i < projects.length; i += 1) {
    const project = projects[i];
    if (typeof project !== "string") continue;
    const fitCount = fitCounts.get(project);
    if (fitCount === undefined || !Number.isSafeInteger(fitCount) || fitCount < MIN_PROJECT_TASKS) continue;
    const error = errors[i];
    const aggregate = sums.get(project) ?? { sum: 0, count: 0 };
    aggregate.sum += error !== undefined && Number.isFinite(error) ? error : NaN;
    aggregate.count += 1;
    sums.set(project, aggregate);
  }
  for (const [project, { sum, count }] of sums) {
    const offset = (count / (count + PROJECT_BLEND_TASKS)) * (sum / count - median);
    if (Number.isFinite(offset)) offsets.set(project, clampTo(offset, REPO_OFFSET_BAND));
  }
  return offsets;
}

interface PoolShifts extends Shifts {
  readonly offsets: ReadonlyMap<string, number>;
}

function honestRange(point: ItemPoint, shifts: PoolShifts | undefined, pooled: boolean): ItemRange | null {
  if (shifts === undefined) return null;
  const range = rangeAt(point.prediction, shifts, point.clamped);
  if (range === null) return null;
  const { low, typical, budget, high } = range;
  if (!(Number.isFinite(low) && low <= typical && typical <= budget && budget <= high)) return null;
  return { ...range, pooled, offsets: shifts.offsets };
}

function honestCandidate(candidate: FitCandidate, own: PoolShifts | undefined, all: PoolShifts | undefined): FitCandidate {
  if (own === undefined && all === undefined) return candidate;
  return {
    ...candidate,
    rangeFor: (item) => {
      const point = candidate.pointFor(item);
      if (point === null) return null;
      return honestRange(point, own, false)
        ?? honestRange(point, all, true)
        ?? candidate.rangeFor(item);
    },
  };
}

type CandidatesFor = (item: EstimateItem) => readonly Candidate[];

// The candidates that can apply to an item, in the order given: each one that is
// not for a type, and the one for the type of the item.
function candidatesByType(candidates: readonly Candidate[]): CandidatesFor {
  const untyped = candidates.filter(({ model }) => model.kind !== "type");
  const byType = new Map<string, readonly Candidate[]>();
  let before = 0;
  for (const candidate of candidates) {
    const { model } = candidate;
    if (model.kind === "type") byType.set(model.type, [...untyped.slice(0, before), candidate, ...untyped.slice(before)]);
    else before += 1;
  }
  return (item) => {
    const type = typeOf(item.tags);
    return (type === null ? undefined : byType.get(type)) ?? untyped;
  };
}

// A feature fit gives a range only from its own walk errors, and only when that
// range is narrower than the range that the item gets from its type or from all.
// An item that gets no range from type or all has nothing to fall back on: the
// fit then keeps its range, from its own walk errors or from the cold rule.
function honestFeature(candidate: FitCandidate, own: PoolShifts | undefined, groupsFor: CandidatesFor): FitCandidate {
  return {
    ...candidate,
    rangeFor: (item) => {
      const point = candidate.pointFor(item);
      if (point === null) return null;
      const range = honestRange(point, own, false);
      const group = bestApplied(item, groupsFor(item));
      if (group === null) return range ?? candidate.rangeFor(item);
      return range !== null && range.high / range.low < group.range.high / group.range.low ? range : null;
    },
  };
}

function honestPass(pass: FitPass, floor: number): FitPass {
  const { pools, projects } = walkForwardOf(pass.observed, floor, pass.fitted);
  const fitCounts = new Map<string, number>();
  for (const [project, group] of pass.projectGroups.fit) fitCounts.set(project, group.length);
  const shifts = new Map<Candidate, PoolShifts>();
  let all: PoolShifts | undefined;
  for (const [candidate, errors] of pools) {
    if (errors.length < (isFeatureFit(candidate.model) ? MIN_FEATURE_ERRORS : MIN_ERRORS)) continue;
    const base = shiftsOf(errors);
    const offsets = repoOffsets(errors, projects.get(candidate) ?? [], base.typical, fitCounts);
    const value = { ...base, offsets };
    shifts.set(candidate, value);
    if (candidate.model.kind === "all") all = value;
  }
  if (shifts.size === 0) return pass;
  const groups = new Map<Candidate, FitCandidate>();
  for (const { candidate } of pass.fitted) {
    if (isFeatureFit(candidate.model)) continue;
    const own = shifts.get(candidate);
    groups.set(candidate, honestCandidate(candidate, own, own === all ? undefined : all));
  }
  const groupsFor = candidatesByType([...groups.values()]);
  const fitted = pass.fitted.map((fit) => ({
    ...fit,
    candidate: groups.get(fit.candidate) ?? honestFeature(fit.candidate, shifts.get(fit.candidate), groupsFor),
  }));
  return { ...pass, fitted };
}

// Entry i is the number of tasks of the project from the start of the list to position i.
export function projectCounts(sorted: readonly Sample[], project: string): Int32Array {
  const counts = new Int32Array(sorted.length);
  let count = 0;
  for (const [i, sample] of sorted.entries()) {
    if (sample.project === project) count += 1;
    counts[i] = count;
  }
  return counts;
}

// The cost where the summed weight first gets to `tenths` of the total. A project
// task gets the shared weight k plus the project weight N. When the task at position
// `omit` is left out, both N and the project count exclude it. The weight up to a
// position follows from `counts` and never falls, so a binary search finds the cost.
export function weightedPoint(
  sorted: readonly Sample[], counts: Int32Array, count: number, tenths: 5 | 8, omit = sorted.length,
): number | null {
  const size = sorted.length - (omit < sorted.length ? 1 : 0);
  if (size === 0) return null;
  const target = tenths * size * (count + PROJECT_BLEND_TASKS);
  const omittedOwn = (counts[omit] ?? 0) - (counts[omit - 1] ?? 0);
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const past = middle >= omit;
    const tasks = middle + 1 - (past ? 1 : 0);
    const own = (counts[middle] ?? 0) - (past ? omittedOwn : 0);
    if (10 * (PROJECT_BLEND_TASKS * tasks + size * own) >= target) high = middle;
    else low = middle + 1;
  }
  return sorted[low]?.weighted ?? null;
}

// Exact order statistics in weighted tokens. With a task left out, an index
// outside the remaining list takes the nearest end.
function rankRange(sorted: readonly number[], omit = sorted.length): Span | null {
  const leftOut = omit < sorted.length;
  const count = sorted.length - (leftOut ? 1 : 0);
  const lowRank = Math.floor((count + 1) / 10);
  const highRank = Math.ceil(9 * (count + 1) / 10);
  const pick = (rank: number) => sorted[rank <= omit ? rank - 1 : rank] ?? Number.NaN;
  const low = pick(leftOut ? Math.max(1, lowRank) : lowRank);
  const high = pick(leftOut ? Math.min(count, highRank) : highRank);
  return low > 0 && Number.isFinite(low) && Number.isFinite(high) && low <= high ? { low, high } : null;
}

// Check the count and the samples once, before the leave-one-out pass.
function projectGroupMatches(sorted: readonly Sample[], project: string, group: readonly Sample[]): boolean {
  const unmatched = new Set(group);
  if (unmatched.size !== group.length) return false;
  for (const sample of sorted) {
    if (sample.project === project && !unmatched.delete(sample)) return false;
  }
  return unmatched.size === 0;
}

function projectErrors(
  sorted: readonly Sample[], counts: Int32Array, costs: readonly number[], project: string, group: readonly Sample[],
): ReadonlyMap<Sample, number> | null {
  if (!projectGroupMatches(sorted, project, group)) return null;
  const positions = new Map(sorted.map((sample, i) => [sample, i]));
  const errors = new Map<Sample, number>();
  for (const sample of group) {
    const position = positions.get(sample);
    // Without a position, the task would stay in its own prediction.
    if (position === undefined) return null;
    // Equal costs are interchangeable for the rank ends, not for the fit sample.
    const span = rankRange(costs, firstAtOrAbove(costs, sample.weighted));
    const center = weightedPoint(sorted, counts, group.length - 1, 5, position);
    if (span === null || center === null) return null;
    errors.set(sample, Math.abs(sample.y - Math.log(clampTo(center, span))));
  }
  return errors;
}

interface ProjectFit {
  readonly candidate: Omit<Candidate, "score"> & { readonly score: number | null };
  readonly wins: boolean;
  readonly kept: readonly Candidate[];
}

interface ProjectScores {
  readonly baseline: number;
  readonly blendScore: number | null;
}

// A malformed shared fit prevents a project win. Do not skip that competitor.
function projectGate(
  fitted: readonly Fitted[], errors: ReadonlyMap<Sample, number>, scoresFor: ValuesForGroup<ProjectScores>,
): Omit<ProjectFit, "candidate"> | null {
  let eligible = false;
  const kept: Candidate[] = [];
  for (const fit of fitted) {
    if (fit.group.length !== fit.errors.length) return null;
    const group: Sample[] = [];
    const sharedErrors: number[] = [];
    for (let i = 0; i < fit.group.length; i += 1) {
      const sample = fit.group[i];
      const sharedError = fit.errors[i];
      if (sample === undefined || sharedError === undefined || !Number.isFinite(sharedError)) return null;
      if (!errors.has(sample)) continue;
      group.push(sample);
      sharedErrors.push(sharedError);
    }
    const { candidate } = fit;
    const feature = isFeatureFit(candidate.model);
    if (group.length === 0 || (!feature && group.length < MIN_PROJECT_TASKS)) continue;
    const { baseline, blendScore } = scoresFor(group);
    const sharedScore = scoreOf(sharedErrors, baseline);
    if (blendScore === null || sharedScore === null) continue;
    if (group.length >= MIN_PROJECT_TASKS) {
      eligible = true;
      if (blendScore > PROJECT_GAIN * sharedScore) return { wins: false, kept: [] };
    }
    if (feature && sharedScore < blendScore) kept.push(candidate);
  }
  return { wins: eligible, kept: eligible ? kept : [] };
}

function blendFit(
  project: string, group: readonly Sample[], observed: readonly Observed[], sorted: readonly Sample[], fitted: readonly Fitted[],
): ProjectFit | null {
  const costs = sortedCostsOf(observed);
  const span = rankRange(costs);
  if (span === null) return null;
  const counts = projectCounts(sorted, project);
  const errors = projectErrors(sorted, counts, costs, project, group);
  if (errors === null) return null;
  const scoresFor = groupValues((own) => {
    const baseline = baselineOf(own);
    const blendScore = scoreOf(own.map((sample) => errors.get(sample) ?? Number.NaN), baseline);
    return { baseline, blendScore };
  });
  const gate = projectGate(fitted, errors, scoresFor);
  if (gate === null) return null;
  const score = scoresFor(group).blendScore;
  // An eligible subset can decide the gate even when the whole project has a zero baseline.
  if (score === null && !gate.wins) return null;
  const middle = weightedPoint(sorted, counts, group.length, 5);
  const upper = weightedPoint(sorted, counts, group.length, 8);
  if (middle === null || upper === null) return null;
  const typical = clampTo(middle, span);
  const budget = Math.max(typical, clampTo(upper, span));
  const range = { ...span, typical, budget, clamped: false, pooled: false };
  return {
    candidate: {
      model: { kind: "all" },
      score,
      count: group.length,
      rawRatio: medianOf(observed.map((sample) => sample.ratio)),
      rangeFor: (item) => projectOf(item.tags) === project ? range : null,
    },
    ...gate,
  };
}

export function projectFitsOf({ samples, fitted, projectGroups }: FitPass): ReadonlyMap<string, ProjectFit> {
  const qualified = [...projectGroups.fit]
    .filter(([, group]) => group.length >= MIN_PROJECT_TASKS)
    .sort(([a, groupA], [b, groupB]) => groupB.length - groupA.length || compareText(a, b))
    .slice(0, MAX_PROJECTS);
  const blends = new Map<string, ProjectFit>();
  if (qualified.length === 0) return blends;
  const sorted = [...samples].sort((a, b) => a.weighted - b.weighted);
  for (const [project, group] of qualified) {
    const observed = projectGroups.rank.get(project);
    if (observed === undefined) continue;
    const blend = blendFit(project, group, observed, sorted, fitted);
    if (blend !== null) blends.set(project, blend);
  }
  return blends;
}

// The bounded project candidates and their verdicts on the shared score scale.
export function projectFits(history: readonly EstimateTask[], subscription: Subscription, floor = 0): ReadonlyMap<string, ProjectFit> {
  return projectFitsOf(fitAll(history, subscription, floor));
}

// Every candidate that qualifies, scored on its own tasks. The score table
// belongs to this call: nothing is kept between calls. A candidate whose
// divisor is zero or not finite is dropped, and so is a fit that is null. A task
// under `floor` weighted tokens is left out of every candidate; with no floor
// every task with a cost counts.
export function scoreCandidates(history: readonly EstimateTask[], subscription: Subscription, floor = 0): readonly Candidate[] {
  return fitAll(history, subscription, floor).fitted.map(({ candidate }) => candidate);
}

// ---------------------------------------------------------------------------
// Signal estimate
// ---------------------------------------------------------------------------

export type SignalEstimate =
  | {
      readonly key: string;
      readonly subscription: Subscription;
      readonly basis: "similar" | "wide";
      // A feature name (two for a pair), type, all or spent.
      readonly basisName: string;
      readonly label: "similar" | "wide, low confidence";
      readonly lowPct: number;
      readonly highPct: number;
      // The same range in raw tokens. It has the same factors as the percent range.
      readonly rawLow: number;
      readonly rawHigh: number;
      // The same range in weighted tokens, the unit of the fit and of the estimate log.
      readonly weightedLow: number;
      readonly weightedHigh: number;
      readonly weightedTypical?: number | null;
      readonly count: number;
      // True when a running item has used more than the high end of the range of
      // its basis. The range is then open from the cost so far: it has no high
      // end, and it reads rough whatever its basis. The high fields then hold the
      // low end, and the basis stays: these are the values of the estimate log.
      readonly open: boolean;
      // True when the range is open, or when a feature value of the item lay
      // outside the values of the fit and the range is that at the nearest value.
      // A rough range reads wide. The basis stays, so the log writes no new line.
      readonly rough: boolean;
      // The median cost and the 80th percentile cost of the basis, in percent of
      // the week. Both are null for an open range, or when one of them is not a
      // finite number above 0. Low end <= typical <= budget <= high end.
      readonly typicalPct: number | null;
      readonly budgetPct: number | null;
      readonly guidePct?: readonly number[];
      readonly basisProject?: string;
    }
  | {
      readonly key: string;
      readonly subscription: Subscription;
      readonly basis: "none";
      readonly basisName: "none";
      readonly label: "no basis yet";
    };

interface Applied {
  readonly candidate: Pick<Candidate, "model" | "count" | "rawRatio">;
  readonly range: ItemRange;
}

function noBasis(key: string, subscription: Subscription): SignalEstimate {
  return { key, subscription, basis: "none", basisName: BASIS_NONE, label: "no basis yet" };
}

// What an estimate with a range is made of.
interface Shown {
  readonly basis: "similar" | "wide";
  readonly basisName: string;
  readonly count: number;
  // The middle raw tokens for each weighted token.
  readonly rawRatio: number;
  // The range of the basis, with its typical and budget costs.
  readonly range: ItemRange;
  // The ends in weighted tokens that the estimate shows. The low end may be raised
  // to the cost so far, and an open range has its high end equal to its low end.
  readonly low: number;
  readonly high: number;
  readonly open: boolean;
  readonly rough: boolean;
  readonly basisProject?: string;
}

function rangedEstimate(
  key: string, subscription: Subscription, perPct: number, shown: Shown, guidePct: readonly number[] | undefined,
): SignalEstimate {
  const { basis, rawRatio, low, high, open, rough } = shown;
  return {
    key,
    subscription,
    basis,
    basisName: shown.basisName,
    label: basis === "similar" && !rough ? "similar" : "wide, low confidence",
    lowPct: low / perPct,
    highPct: high / perPct,
    rawLow: low * rawRatio,
    rawHigh: high * rawRatio,
    weightedLow: low,
    weightedHigh: high,
    count: shown.count,
    open,
    rough,
    ...costsOf(shown.range, low, open, perPct),
    ...(guidePct === undefined ? {} : { guidePct }),
    ...(shown.basisProject === undefined ? {} : { basisProject: shown.basisProject }),
  };
}

function bestApplied(item: EstimateItem, candidates: readonly Candidate[]): Applied | null {
  let best: { candidate: Candidate; range: ItemRange } | null = null;
  for (const candidate of candidates) {
    const range = candidate.rangeFor(item);
    if (range !== null && (best === null || compareScored(candidate, best.candidate) < 0)) best = { candidate, range };
  }
  return best;
}

function shiftedRange({ range, candidate }: Applied, project: string | null, perPct: number): ItemRange {
  const offset = project === null ? undefined : range.offsets?.get(project);
  if (offset === undefined || offset === 0 || !Number.isFinite(offset)) return range;
  const factor = Math.exp(clampTo(offset, REPO_OFFSET_BAND));
  const low = range.low * factor;
  const typical = range.typical * factor;
  const budget = range.budget * factor;
  const high = range.high * factor;
  if (!(low > 0 && low <= typical && typical <= budget && budget <= high && Number.isFinite(high))) return range;
  // A finite weighted range can still overflow or round to zero in either output unit.
  if (!(low / perPct > 0) || !Number.isFinite(high / perPct)) return range;
  if (!(low * candidate.rawRatio > 0) || !Number.isFinite(high * candidate.rawRatio)) return range;
  return { ...range, low, typical, budget, high };
}

function estimateOne(
  item: EstimateItem,
  subscription: Subscription,
  perPct: number,
  candidatesFor: CandidatesFor,
  projects: ReadonlyMap<string, ProjectFit>,
  spentBase: SpentBase,
  guideFor: ReturnType<typeof guideSearch>["costsFor"],
): SignalEstimate {
  const project = projectOf(item.tags);
  const started = spentRange(item, perPct, spentBase);
  if (started !== null) return rangedEstimate(item.key, subscription, perPct, { ...started, rough: true }, guideFor(project, item, null));
  const blend = project === null ? undefined : projects.get(project);
  let basisProject: string | undefined;
  let best: Applied | null;
  if (blend?.wins && project !== null) {
    best = bestApplied(item, blend.kept);
    if (best === null) {
      const range = blend.candidate.rangeFor(item);
      if (range !== null) {
        best = { candidate: blend.candidate, range };
        basisProject = project;
      }
    }
  } else {
    const shared = bestApplied(item, candidatesFor(item));
    best = shared === null ? null : { ...shared, range: shiftedRange(shared, project, perPct) };
  }
  if (best === null) return noBasis(item.key, subscription);
  // A running item has used some tokens already, so its low end cannot be less.
  const spent = item.spent ?? 0;
  const low = Number.isFinite(spent) && spent > best.range.low ? spent : best.range.low;
  // Past the high end, the range is open: one exact number would be false precision.
  const open = low > best.range.high;
  return rangedEstimate(item.key, subscription, perPct, {
    basis: basisOf(best.candidate.model),
    basisName: basisNameOf(best.candidate.model),
    count: best.candidate.count,
    rawRatio: best.candidate.rawRatio,
    range: best.range,
    low,
    high: Math.max(best.range.high, low),
    open,
    rough: open || best.range.clamped || best.range.pooled,
    ...(basisProject === undefined ? {} : { basisProject }),
  }, guideFor(project, item, best.candidate.model));
}

// The typical cost is at least the low end. The budget is at least the typical
// cost. Both percentages are null if either is not finite and above 0.
// An open range has neither cost.
function costsOf(range: ItemRange, low: number, open: boolean, perPct: number): {
  weightedTypical: number | null;
  typicalPct: number | null;
  budgetPct: number | null;
} {
  if (open) return { weightedTypical: null, typicalPct: null, budgetPct: null };
  const typical = Math.max(range.typical, low);
  const budget = Math.max(range.budget, typical);
  const weightedTypical = isLogTypical(typical, low, range.high) ? typical : null;
  const typicalPct = finitePositive(typical / perPct);
  const budgetPct = finitePositive(budget / perPct);
  return typicalPct === null || budgetPct === null
    ? { weightedTypical, typicalPct: null, budgetPct: null }
    : { weightedTypical, typicalPct, budgetPct };
}

// The weighted tokens of the finished tasks, smallest first.
function sortedCostsOf(observed: readonly Observed[]): number[] {
  return sortedAscending(observed.map((entry) => entry.weighted));
}

// The index of the first cost in `sorted` that is at or above `value`: the length
// of the list when no cost is. A binary search over at most log2(length) steps.
function firstAtOrAbove(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? Number.NEGATIVE_INFINITY) >= value) high = middle;
    else low = middle + 1;
  }
  return low;
}

// The finished tasks as the spent rule reads them, with no floor: their costs in
// weighted tokens, smallest first, and the middle raw tokens for each weighted token.
interface SpentBase {
  readonly costs: readonly number[];
  readonly rawRatio: number;
}

function spentBaseOf(observed: readonly Observed[]): SpentBase {
  return { costs: sortedCostsOf(observed), rawRatio: medianOf(observed.map((entry) => entry.ratio)) };
}

// The estimate of a running item that has used SPENT_START_PCT of the week or
// more, or null for any other item and for a history with no finished task. Its
// range is the 10th to the 90th percentile of the costs of the finished tasks that
// cost as much as the item has used, with their median and 80th percentile as the
// typical and budget costs. With fewer than SPENT_MIN_TASKS such tasks the range is
// open from the cost so far. The rule has no memory: it reads the cost so far only.
function spentRange(item: EstimateItem, perPct: number, base: SpentBase): Omit<Shown, "rough" | "basisProject"> | null {
  const { spent } = item;
  if (spent === undefined || !Number.isFinite(spent) || !(spent >= SPENT_START_PCT * perPct) || base.costs.length === 0) return null;
  const costs = base.costs.slice(firstAtOrAbove(base.costs, spent));
  const open = costs.length < SPENT_MIN_TASKS;
  const range: ItemRange = open
    ? { low: spent, high: spent, typical: spent, budget: spent, clamped: false, pooled: false }
    : {
        low: percentile(costs, RANGE_LOW),
        high: percentile(costs, RANGE_HIGH),
        typical: percentile(costs, MEDIAN),
        budget: percentile(costs, BUDGET_FRACTION),
        clamped: false,
        pooled: false,
      };
  return {
    basis: "wide",
    basisName: BASIS_SPENT,
    count: costs.length,
    rawRatio: base.rawRatio,
    range,
    low: range.low,
    high: range.high,
    open,
  };
}

// One estimate for each open item, in the order given. Each item takes the
// candidate with the lowest score among those it can use. The fit prediction
// uses the nearest feature values inside the fit bounds. Signed walk errors
// shift that prediction. A type or all candidate uses its own pool first, then
// the all pool, then the cold range. A feature fit uses only its own pool, and
// only for a range narrower than the type or all range of the item. Each range
// has a typical cost (the median) and a budget cost (the 80th percentile). The
// percent and raw ranges have the same factors. With no ready calibration there
// is no basis. A finished task under FIT_FLOOR_PCT of the week gives no walk
// error and stays out of the fit. A project that wins the gate uses its rank
// range or a better shared feature fit. Otherwise a shared walk range can shift
// by the bounded offset of the repo. A running item that has used SPENT_START_PCT
// of the week or more takes the spent basis. Each range can show up to GUIDE_SIZE
// past costs of the same repo at or above the fit floor.
export function estimateFromSignals(
  items: readonly EstimateItem[],
  history: readonly EstimateTask[],
  calibrations: Readonly<Record<Subscription, Calibration>>,
  subscription: Subscription = "claude",
): readonly SignalEstimate[] {
  const perPct = perPctOf(calibrations[subscription]);
  if (perPct === null || items.length === 0) return items.map((item) => noBasis(item.key, subscription));
  const floor = fitFloorOf(calibrations[subscription]);
  const pass = honestPass(fitAll(history, subscription, floor), floor);
  const candidatesFor = candidatesByType(pass.fitted.map(({ candidate }) => candidate));
  const projects = projectFitsOf(pass);
  const spentBase = spentBaseOf(pass.observed);
  const { costsFor } = guideSearch(pass.projectGroups.rank, items, perPct);
  return items.map((item) => estimateOne(item, subscription, perPct, candidatesFor, projects, spentBase, costsFor));
}


// ---------------------------------------------------------------------------
// The queue: the sum of the costs of the open items
// ---------------------------------------------------------------------------

// The queue sum is drawn this many times. Each draw adds one cost of the finished
// tasks for every open item. The first state of the generator is QUEUE_SEED, so the
// same input always gives the same sums.
export const QUEUE_DRAWS = 4000;
export const QUEUE_SEED = 4242;
// The generator is a linear congruential one: state' = (state * MULTIPLIER +
// INCREMENT) mod MODULUS. The modulus is 2 ** 32, so whole-number arithmetic on 32
// bits gives every step exactly.
const LCG_MULTIPLIER = 1664525;
const LCG_INCREMENT = 1013904223;
const LCG_MODULUS = 2 ** 32;
// The likely range of the sum is from this to this percentile of the draws. Its low
// and high ends are RANGE_LOW and RANGE_HIGH, as for one item.
const QUEUE_LIKELY_LOW = 0.25;
const QUEUE_LIKELY_HIGH = 0.75;

export function nextQueueState(state: number): number {
  return (Math.imul(state, LCG_MULTIPLIER) + LCG_INCREMENT) >>> 0;
}

// The sums of the queue in percent of the week. `expectedPct` is the sum of the
// mean costs of the items. `lowPct` to `highPct` are percentiles of the drawn sums.
// `spentPct` is the sum of the costs so far.
export interface QueueSums {
  readonly expectedPct: number;
  readonly lowPct: number;
  readonly likelyLowPct: number;
  readonly likelyHighPct: number;
  readonly highPct: number;
  readonly spentPct: number;
}

// `count` is the number of items. The sums are null when they can not be worked
// out: no ready week, fewer than MIN_GROUP_TASKS finished tasks with a cost, or a
// value that is not finite.
export interface QueueSum {
  readonly count: number;
  readonly sums: QueueSums | null;
}

const EMPTY_QUEUE_SUMS: QueueSums = { expectedPct: 0, lowPct: 0, likelyLowPct: 0, likelyHighPct: 0, highPct: 0, spentPct: 0 };

// What one item adds to a draw. A drawn item takes one of the sorted costs from
// index `start` up (`size` costs, with their mean). An item that counts as its
// cost so far adds that cost, and takes no draw.
type QueuePool =
  | { readonly kind: "drawn"; readonly start: number; readonly size: number; readonly mean: number }
  | { readonly kind: "spent"; readonly cost: number };

// The cost so far of an item when it counts: a finite number above 0.
function costSoFarOf(item: EstimateItem): number | null {
  const { spent } = item;
  return spent !== undefined && Number.isFinite(spent) && spent > 0 ? spent : null;
}

// Entry i is the sum of costs i and up. The last entry is 0.
function suffixSums(costs: readonly number[]): number[] {
  const suffix = new Array<number>(costs.length + 1).fill(0);
  for (let index = costs.length - 1; index >= 0; index -= 1) suffix[index] = (suffix[index + 1] ?? 0) + (costs[index] ?? 0);
  return suffix;
}

// The pool of each item, in the order given, over the sorted costs of the finished
// tasks (at least one). An item with no cost so far takes any cost. An item with a
// cost so far takes the costs at or over it, and counts as its cost so far when
// fewer than SPENT_MIN_TASKS tasks cost as much.
function queuePoolsOf(
  items: readonly EstimateItem[], costs: readonly number[], suffix: readonly number[],
): QueuePool[] {
  return items.map((item): QueuePool => {
    const spent = costSoFarOf(item);
    const start = spent === null ? 0 : firstAtOrAbove(costs, spent);
    const size = costs.length - start;
    if (spent !== null && size < SPENT_MIN_TASKS) return { kind: "spent", cost: spent };
    return { kind: "drawn", start, size, mean: (suffix[start] ?? 0) / size };
  });
}

// QUEUE_DRAWS sums. Each draw takes the items in the order given. A drawn item
// first advances the one generator of the call, then takes the cost at index start
// + floor(state / MODULUS * size). An item that counts as its cost so far takes no
// state.
function queueDraws(pools: readonly QueuePool[], costs: readonly number[]): number[] {
  const draws = new Array<number>(QUEUE_DRAWS).fill(0);
  let state = QUEUE_SEED;
  for (let draw = 0; draw < QUEUE_DRAWS; draw += 1) {
    let total = 0;
    for (const pool of pools) {
      if (pool.kind === "spent") {
        total += pool.cost;
      } else {
        state = nextQueueState(state);
        total += costs[pool.start + Math.floor((state / LCG_MODULUS) * pool.size)] ?? Number.NaN;
      }
    }
    draws[draw] = total;
  }
  return draws;
}

// The sums of the queue in percent of the week, or null unless every draw and
// every sum is a finite number.
function queueSummary(draws: readonly number[], pools: readonly QueuePool[], spent: number, perPct: number): QueueSums | null {
  if (!allFinite(draws)) return null;
  const sorted = sortedAscending(draws);
  let expected = 0;
  for (const pool of pools) expected += pool.kind === "spent" ? pool.cost : pool.mean;
  const sums: QueueSums = {
    expectedPct: expected / perPct,
    lowPct: percentile(sorted, RANGE_LOW) / perPct,
    likelyLowPct: percentile(sorted, QUEUE_LIKELY_LOW) / perPct,
    likelyHighPct: percentile(sorted, QUEUE_LIKELY_HIGH) / perPct,
    highPct: percentile(sorted, RANGE_HIGH) / perPct,
    spentPct: spent / perPct,
  };
  return allFinite(Object.values(sums)) ? sums : null;
}

// The costs that a queue draws from, smallest first. No floor applies: every
// finished task with a cost counts.
export function queueCosts(history: readonly EstimateTask[], subscription: Subscription): readonly number[] {
  return sortedAscending(history.map((entry) => entry.totals[subscription].weighted).filter((cost) => cost > 0 && Number.isFinite(cost)));
}

// The sum of the costs of the open items, as draws from the finished tasks. Each
// item takes a cost of a finished task at random: any cost, or, for a running item,
// one of the costs at or over its cost so far (see queuePoolsOf). Null for more than
// SYNC_MAX_OPEN_ITEMS items. No items give zero sums, whatever the calibration. The
// sums depend on the items that the caller sends.
export function queueSum(
  items: readonly EstimateItem[],
  history: readonly EstimateTask[],
  calibrations: Readonly<Record<Subscription, Calibration>>,
  subscription: Subscription = "claude",
): QueueSum | null {
  return queueSummer(queueCosts(history, subscription), calibrations[subscription])(items);
}

type QueueSummer = (items: readonly EstimateItem[]) => QueueSum | null;

// All queues over these costs use the same suffix sums.
export function queueSummer(costs: readonly number[], calibration: Calibration): QueueSummer {
  const suffix = suffixSums(costs);
  return (items) => queueSumOver(items, costs, suffix, calibration);
}

function queueSumOver(
  items: readonly EstimateItem[], costs: readonly number[], suffix: readonly number[], calibration: Calibration,
): QueueSum | null {
  const count = items.length;
  if (count > SYNC_MAX_OPEN_ITEMS) return null;
  if (count === 0) return { count, sums: EMPTY_QUEUE_SUMS };
  const perPct = perPctOf(calibration);
  if (perPct === null || costs.length < MIN_GROUP_TASKS) return { count, sums: null };
  const pools = queuePoolsOf(items, costs, suffix);
  let spent = 0;
  for (const item of items) spent += costSoFarOf(item) ?? 0;
  return { count, sums: queueSummary(queueDraws(pools, costs), pools, spent, perPct) };
}

// ---------------------------------------------------------------------------
// The estimate log and the self-check
// ---------------------------------------------------------------------------

// A self-check covers this many of the most recent finished tasks.
export const SELF_CHECK_TASKS = 30;
// Its hit rate, error factor, bias and band show from this many scored tasks.
export const SELF_CHECK_MIN_SCORED = 5;
// A range is useful for a week plan when its high end is at most this many times
// its low end. The bound is inclusive.
const USEFUL_WIDTH = 4;

// The band that the hit rate of `n` scored tasks should fall in when the range
// holds what it claims: the 2.5% and the 97.5% quantile of a count of hits with
// the chance 4/5 (RANGE_HIGH - RANGE_LOW), divided by n. The probabilities are
// C(n, j) 4^j / 5^n, so the quantiles compare as whole numbers and no rounding
// decides one. Null unless n is a whole number from 1 to SELF_CHECK_TASKS: the
// check comes before any BigInt, so no input makes the work large. Null too unless
// both quantiles were found and the low one is not above the high one. Never throws.
export function hitRateBand(n: number): { readonly low: number; readonly high: number } | null {
  if (!Number.isSafeInteger(n) || n < 1 || n > SELF_CHECK_TASKS) return null;
  const total = 5n ** BigInt(n);
  let choose = 1n;
  let power = 1n;
  let cumulative = 0n;
  let low = -1;
  let high = -1;
  // The chance of k or fewer hits is cumulative / total. The 2.5% quantile is the
  // first k where it reaches 1/40, and the 97.5% quantile the first where it reaches 39/40.
  for (let k = 0; k <= n; k += 1) {
    cumulative += choose * power;
    if (low < 0 && 40n * cumulative >= total) low = k;
    if (high < 0 && 40n * cumulative >= 39n * total) high = k;
    choose = (choose * BigInt(n - k)) / BigInt(k + 1);
    power *= 4n;
  }
  if (low < 0 || high < 0 || low > high) return null;
  return { low: low / n, high: high / n };
}

export const ESTIMATOR_VERSION = 5;
// This floor marks the unit change. A price table change does not move it.
const FIRST_PRICED_ESTIMATOR = 5;

interface EstimateLogLineBase {
  // Epoch milliseconds.
  readonly at: number;
  readonly key: string;
  readonly basisName: string;
  // The names of the features that the item carried, sorted. Not their values.
  readonly features: readonly string[];
  // The stage tag of the item, or null when it had none.
  readonly stage: string | null;
  // The project of the basis, if any. An absent scope has the same meaning as null.
  readonly basisProject?: string | null;
  // An absent version or null means version 1.
  readonly estimator?: number | null;
}

// A line of an estimate with a basis, and the range that it showed in weighted tokens.
export interface RangedLogLine extends EstimateLogLineBase {
  readonly basis: "similar" | "wide";
  readonly low: number;
  readonly high: number;
  readonly typical?: number | null;
}

// A line of an estimate with no basis: it showed no range.
export interface NoBasisLogLine extends EstimateLogLineBase {
  readonly basis: "none";
  readonly basisProject?: null;
  readonly low: null;
  readonly high: null;
  readonly typical?: null;
}

// One line of the estimate log: what the estimate of an item rested on when the
// line was written.
export type EstimateLogLine = RangedLogLine | NoBasisLogLine;

function hasPricedUnit(line: EstimateLogLine): boolean {
  return (line.estimator ?? 1) >= FIRST_PRICED_ESTIMATOR;
}

// A numeric typical cost must sit inside the logged range.
export function isLogTypical(value: unknown, low: number, high: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= low && value <= high;
}

function logLineOf(item: EstimateItem, estimate: SignalEstimate, at: number): EstimateLogLine {
  const features = Object.keys(item.features).sort(compareText);
  const stage = stageOf(item.tags);
  const head = { at, key: item.key, features, estimator: ESTIMATOR_VERSION };
  if (estimate.basis === "none") {
    return { ...head, basis: "none", basisName: BASIS_NONE, stage, basisProject: null, low: null, high: null, typical: null };
  }
  const { weightedLow: low, weightedHigh: high, weightedTypical, open } = estimate;
  return {
    ...head,
    basis: estimate.basis,
    basisName: estimate.basisName,
    // A spent line has a fixed stage, so the stage tag of the item cannot start a new line.
    stage: estimate.basisName === BASIS_SPENT ? SPENT_STAGE : stage,
    basisProject: estimate.basisProject ?? null,
    low,
    // An open range logs its low end as its high end. The item has already used
    // more than the range of its basis, so the self-check scores the line a miss
    // unless the item stops at its cost so far.
    high,
    typical: !open && isLogTypical(weightedTypical, low, high) ? weightedTypical : null,
  };
}

// The same basis, basis name, project scope, feature names, stage and estimator
// version. The range is not part of it: it moves with every new finished task.
function sameBasis(a: EstimateLogLine, b: EstimateLogLine): boolean {
  return (
    a.basis === b.basis &&
    a.basisName === b.basisName &&
    (a.basisProject ?? null) === (b.basisProject ?? null) &&
    (a.estimator ?? 1) === (b.estimator ?? 1) &&
    a.stage === b.stage &&
    a.features.length === b.features.length &&
    a.features.every((name, index) => name === b.features[index])
  );
}

// The lines in time order, each repeat of the latest state of its key left out:
// the log as the writer sees it, where a line is a change.
export function settledLines(lines: readonly EstimateLogLine[]): readonly EstimateLogLine[] {
  const last = new Map<string, EstimateLogLine>();
  const kept: EstimateLogLine[] = [];
  for (const line of [...lines].sort((a, b) => a.at - b.at)) {
    const before = last.get(line.key);
    if (before !== undefined && sameBasis(before, line)) continue;
    last.set(line.key, line);
    kept.push(line);
  }
  return kept;
}

// The latest line of each key. Of two lines with one time, the later one in the input wins.
function latestByKey(lines: readonly EstimateLogLine[]): Map<string, EstimateLogLine> {
  const latest = new Map<string, EstimateLogLine>();
  for (const line of lines) {
    const last = latest.get(line.key);
    if (last === undefined || line.at >= last.at) latest.set(line.key, line);
  }
  return latest;
}

// The lines to write for the estimates of a pass: one for each key that has no
// line yet, and one for each key whose basis, basis name, project scope, feature
// names, stage or estimator version differ from its latest line. `estimates` is
// in the order of `items`.
export function newLogLines(
  items: readonly EstimateItem[],
  estimates: readonly SignalEstimate[],
  logged: readonly EstimateLogLine[],
  at: number,
): readonly EstimateLogLine[] {
  const last = latestByKey(logged);
  const fresh: EstimateLogLine[] = [];
  items.forEach((item, index) => {
    const estimate = estimates[index];
    if (estimate === undefined) return;
    const line = logLineOf(item, estimate, at);
    const before = last.get(line.key);
    if (before !== undefined && sameBasis(before, line)) return;
    last.set(line.key, line);
    fresh.push(line);
  });
  return fresh;
}

// A finished task as the self-check reads it.
export interface FinishedTask {
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly tags?: Readonly<Record<string, string>>;
  readonly totals: Readonly<Record<Subscription, TokenTotals>>;
}

// How the logged ranges did on a set of scored tasks.
export interface StageCheck {
  // The tasks among the most recent finished ones that had a range in the log
  // before they ended and a cost, at or over the floor, to compare with it.
  readonly scored: number;
  // The part of the scored tasks whose cost fell inside the logged range. Null
  // under SELF_CHECK_MIN_SCORED tasks.
  readonly hitRate: number | null;
  // The median factor between the cost and the middle of the logged range, 1 or
  // more. Null under SELF_CHECK_MIN_SCORED tasks, and null when it is not finite
  // (the exp of a very large offset overflows).
  readonly errorFactor: number | null;
  // The median factor from the cost to the middle of the logged range: above 1
  // when the ranges sit above the cost (high), below 1 when they sit below it
  // (low). Null under SELF_CHECK_MIN_SCORED tasks, and null when it is not finite
  // or not above 0 (the exp of a very large offset overflows or underflows).
  readonly bias: number | null;
  // The band that the hit rate falls in when the ranges hold what they claim
  // (hitRateBand). Null under SELF_CHECK_MIN_SCORED tasks.
  readonly bandLow: number | null;
  readonly bandHigh: number | null;
  // The median of the high end over the low end of the logged ranges, 1 or more:
  // how wide the ranges are. An open line has equal ends, so its ratio is 1. Null
  // under SELF_CHECK_MIN_SCORED tasks, and null when it is not finite (a range
  // from a tiny low end to a huge high end).
  readonly width: number | null;
  // The part of the scored tasks whose cost fell inside the logged range and
  // whose high end was at most USEFUL_WIDTH times its low end: a hit that a week
  // plan can use. At most the hit rate. Null under SELF_CHECK_MIN_SCORED tasks.
  readonly usefulRate: number | null;
}

export interface SelfCheck extends StageCheck {
  // The tasks that the top level would score but that cost less than the floor.
  // A shared range does not aim at them, so they are in no number of the check.
  readonly underFloor: number;
  // Each stage uses its latest linked line unless its project scope differs from
  // the task's project. A line with no stage does not count in the stages. The
  // lines on the spent basis have the stage run, so they count here and not above:
  // the top level reads the latest line that is not on the spent basis, and skips
  // a task that has none. At most MAX_STAGES stages, the ones with the most scored
  // tasks first (ties by text), then in text order. A task can count in several
  // stages. The map holds labels as keys only: a label is never a property name.
  readonly stages: ReadonlyMap<string, StageCheck>;
  // The top-level scores by task project. A line with a different project scope
  // counts only at the top level. At most MAX_PROJECTS projects in text order.
  readonly projects: ReadonlyMap<string, StageCheck>;
}

// The stages that a self-check shows. A stage past this is left out.
export const MAX_STAGES = 8;

function newestFirst(a: FinishedTask, b: FinishedTask): number {
  return b.end - a.end || b.start - a.start || compareText(a.label, b.label);
}

// The index of the first task that ends after `atMs`, in tasks sorted by end.
function firstEndingAfter(tasks: readonly FinishedTask[], atMs: number): number {
  let low = 0;
  let high = tasks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((tasks[middle]?.end ?? Number.NEGATIVE_INFINITY) > atMs) high = middle;
    else low = middle + 1;
  }
  return low;
}

// Of two lines with one time, the later one in the input wins.
function laterLine(before: EstimateLogLine | undefined, line: EstimateLogLine): EstimateLogLine {
  return before === undefined || line.at >= before.at ? line : before;
}

// The lines that link to one window: the latest line of any stage, the latest line
// that is not on the spent basis (null when every line is), and the latest line of
// each stage tag. A line with no stage counts in the first two only. With no spent
// line, the first two are the same line. A line is on the spent basis by its basis
// name alone, never by its stage.
interface Links {
  readonly latest: EstimateLogLine;
  readonly latestUnspent: EstimateLogLine | null;
  readonly byStage: ReadonlyMap<string, EstimateLogLine>;
}

// The links of one window while its lines come in. The builder owns its map: only
// `add` changes it, and `links` hands out a copy, made once for a window and not
// once for a line, so no later `add` shows in a value that was handed out. A stage
// label is only a key of the map.
interface LinkBuilder {
  add(line: EstimateLogLine): void;
  links(): Links;
}

function linkBuilder(first: EstimateLogLine): LinkBuilder {
  let latest = first;
  let latestUnspent: EstimateLogLine | null = null;
  const byStage = new Map<string, EstimateLogLine>();
  const add = (line: EstimateLogLine): void => {
    latest = laterLine(latest, line);
    if (line.basisName !== BASIS_SPENT) latestUnspent = laterLine(latestUnspent ?? undefined, line);
    if (line.stage !== null) byStage.set(line.stage, laterLine(byStage.get(line.stage), line));
  };
  add(first);
  return { add, links: () => ({ latest, latestUnspent, byStage: new Map(byStage) }) };
}

// Each line links to the first window with its label that ends strictly after the
// log time: the one link rule of the self-check and of the keep rule.
function linkedLines(lines: readonly EstimateLogLine[], finished: readonly FinishedTask[]): Map<FinishedTask, Links> {
  const byLabel = new Map<string, FinishedTask[]>();
  for (const task of finished) {
    const group = byLabel.get(task.label);
    if (group === undefined) byLabel.set(task.label, [task]);
    else group.push(task);
  }
  for (const group of byLabel.values()) group.sort((a, b) => a.end - b.end);
  const builders = new Map<FinishedTask, LinkBuilder>();
  for (const line of lines) {
    const group = byLabel.get(line.key);
    const task = group?.[firstEndingAfter(group, line.at)];
    if (task === undefined) continue;
    const builder = builders.get(task);
    if (builder === undefined) builders.set(task, linkBuilder(line));
    else builder.add(line);
  }
  return new Map([...builders].map(([task, builder]) => [task, builder.links()] as const));
}

interface RecentTask {
  readonly task: FinishedTask;
  readonly latest: EstimateLogLine;
  readonly latestUnspent: EstimateLogLine | null;
  readonly byStage: ReadonlyMap<string, EstimateLogLine>;
}

// The lines of one key that the keep rule needs: the latest line of any stage, the
// latest line that is not on the spent basis (the line that the top level of the
// self-check reads), and the latest line of each stage. There is no cap on the
// stages here.
function neededOf({ latest, latestUnspent, byStage }: Links): readonly EstimateLogLine[] {
  return [latest, ...(latestUnspent === null ? [] : [latestUnspent]), ...byStage.values()];
}

// Each of the SELF_CHECK_TASKS most recent finished tasks that has a line, with
// its lines, the most recent task first.
function recentLinked(lines: readonly EstimateLogLine[], finished: readonly FinishedTask[]): readonly RecentTask[] {
  const linked = linkedLines(lines, finished);
  return [...finished]
    .sort(newestFirst)
    .slice(0, SELF_CHECK_TASKS)
    .flatMap((task) => {
      const links = linked.get(task);
      return links === undefined ? [] : [{ task, ...links }];
    });
}

export interface ScoredPair {
  readonly task: FinishedTask;
  readonly line: EstimateLogLine;
}

// The value, or null when it is not finite or not above 0: the exp of a very large
// offset overflows or underflows.
function finitePositive(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? value : null;
}

// The cost of the task of a pair that has a range and a cost to compare, else null.
function costOf({ task, line }: ScoredPair, subscription: Subscription): number | null {
  const cost = task.totals[subscription].weighted;
  return line.basis === "none" || !(cost > 0) || !Number.isFinite(cost) ? null : cost;
}

// Scores the lines against the cost of their tasks. A line with no basis, a task
// with no cost and a task under `floor` weighted tokens are not scored. The
// numbers show from SELF_CHECK_MIN_SCORED scored tasks, and only with a band: when
// hitRateBand has none (more scored tasks than it covers) every number is null.
export function checkOf(pairs: readonly ScoredPair[], subscription: Subscription, floor = 0): StageCheck {
  // The log of the middle of the range over the cost, for each scored task.
  const offsets: number[] = [];
  // The high end over the low end, for each scored task.
  const ratios: number[] = [];
  let hits = 0;
  let useful = 0;
  for (const pair of pairs) {
    const { line } = pair;
    const cost = costOf(pair, subscription);
    if (line.basis === "none" || cost === null || cost < floor) continue;
    const inside = line.low <= cost && cost <= line.high;
    if (inside) hits += 1;
    if (inside && line.high <= USEFUL_WIDTH * line.low) useful += 1;
    offsets.push((Math.log(line.low) + Math.log(line.high)) / 2 - Math.log(cost));
    ratios.push(line.high / line.low);
  }
  const scored = offsets.length;
  const band = scored < SELF_CHECK_MIN_SCORED ? null : hitRateBand(scored);
  if (band === null) {
    return { scored, hitRate: null, errorFactor: null, bias: null, bandLow: null, bandHigh: null, width: null, usefulRate: null };
  }
  return {
    scored,
    hitRate: hits / scored,
    errorFactor: finitePositive(medianOf(offsets.map((offset) => Math.exp(Math.abs(offset))))),
    bias: finitePositive(Math.exp(medianOf(offsets))),
    bandLow: band.low,
    bandHigh: band.high,
    width: finitePositive(medianOf(ratios)),
    usefulRate: useful / scored,
  };
}

// The groups with the most scored tasks, ties by text, in text order.
function keptChecks(checks: readonly (readonly [string, StageCheck])[], cap: number): Map<string, StageCheck> {
  const ranked = [...checks]
    .sort(([nameA, checkA], [nameB, checkB]) => checkB.scored - checkA.scored || compareText(nameA, nameB))
    .slice(0, cap)
    .sort(([nameA], [nameB]) => compareText(nameA, nameB));
  return new Map(ranked);
}

function matchesProject(line: EstimateLogLine, project: string | null): boolean {
  const scope = line.basisProject ?? null;
  return scope === null || scope === project;
}

function projectChecks(top: readonly ScoredPair[], subscription: Subscription, floor: number): ReadonlyMap<string, StageCheck> {
  const groups = new Map<string, ScoredPair[]>();
  for (const pair of top) {
    const { task, line } = pair;
    const project = task.tags === undefined ? null : projectOf(task.tags);
    if (project === null || !matchesProject(line, project)) continue;
    const group = groups.get(project);
    if (group === undefined) groups.set(project, [pair]);
    else group.push(pair);
  }
  const checks = [...groups].map(([project, pairs]) => [project, checkOf(pairs, subscription, floor)] as const);
  return keptChecks(checks.filter(([, check]) => check.scored > 0), MAX_PROJECTS);
}

// How the logged ranges in the new unit did against the cost of the
// SELF_CHECK_TASKS most recent finished tasks. The top level and the project
// checks use the latest line not on the spent basis. Each stage uses its latest
// line. A task under `floor` weighted tokens is scored at no level: the top level
// counts these tasks apart.
// This function has no file and no clock.
export function selfCheck(
  lines: readonly EstimateLogLine[],
  finished: readonly FinishedTask[],
  subscription: Subscription = "claude",
  floor = 0,
): SelfCheck {
  const recent = recentLinked(lines.filter(hasPricedUnit), finished);
  const pairsOfStage = new Map<string, ScoredPair[]>();
  for (const { task, byStage } of recent) {
    const project = task.tags === undefined ? null : projectOf(task.tags);
    for (const [stage, line] of byStage) {
      if (!matchesProject(line, project)) continue;
      const pairs = pairsOfStage.get(stage);
      if (pairs === undefined) pairsOfStage.set(stage, [{ task, line }]);
      else pairs.push({ task, line });
    }
  }
  const stages = keptChecks([...pairsOfStage].map(([stage, pairs]) => [stage, checkOf(pairs, subscription, floor)] as const), MAX_STAGES);
  const top = recent.flatMap(({ task, latestUnspent }) => (latestUnspent === null ? [] : [{ task, line: latestUnspent }]));
  const underFloor = top.filter((pair) => {
    const cost = costOf(pair, subscription);
    return cost !== null && cost < floor;
  }).length;
  return { ...checkOf(top, subscription, floor), underFloor, stages, projects: projectChecks(top, subscription, floor) };
}

// A window of the last sync, as the keep rule reads it.
export interface WindowSpan {
  readonly label: string;
  readonly start: number;
  // Null while the task is open.
  readonly end: number | null;
}

// What can still need a line of the estimate log.
export interface KeepInput {
  readonly lines: readonly EstimateLogLine[];
  // True when the log was not read in full: what it holds is not known.
  readonly damaged: boolean;
  readonly finished: readonly FinishedTask[];
  // The keys of the items that are open now.
  readonly openKeys: readonly string[];
  // The windows of the last sync. One that has ended and is not among `finished`
  // (the freeze waits for the delay and for a scan with no backlog) still needs
  // its line.
  readonly windows: readonly WindowSpan[];
}

// The lines that the self-check reads for the most recent finished tasks: the
// latest line of any stage, the latest line that is not on the spent basis, and
// the latest line of each stage.
function linesOfRecentTasks(input: KeepInput): readonly EstimateLogLine[] {
  return recentLinked(input.lines, input.finished).flatMap(neededOf);
}

// The latest line of each open item, its latest line that is not on the spent
// basis, and the latest line of each of its stages: its window is not in the
// history yet, and these are the lines that the score of the finished task will
// read.
function linesOfOpenItems(input: KeepInput): readonly EstimateLogLine[] {
  const open = new Set(input.openKeys);
  const builders = new Map<string, LinkBuilder>();
  for (const line of input.lines) {
    if (!open.has(line.key)) continue;
    const builder = builders.get(line.key);
    if (builder === undefined) builders.set(line.key, linkBuilder(line));
    else builder.add(line);
  }
  return [...builders.values()].flatMap((builder) => neededOf(builder.links()));
}

// A task is the same window when its label and start are the same.
function windowId(label: string, start: number): string {
  return `${start}:${label}`;
}

// For each window that has ended and has no entry in the history, the latest line
// of its label before its end, the latest such line that is not on the spent
// basis, and the latest line of each stage before its end: the lines that the
// score of the task will read once the freeze has run.
function linesOfEndedWindows(input: KeepInput): readonly EstimateLogLine[] {
  const frozen = new Set(input.finished.map((task) => windowId(task.label, task.start)));
  const ended = input.windows.flatMap((window) =>
    window.end !== null && !frozen.has(windowId(window.label, window.start)) ? [{ label: window.label, end: window.end }] : [],
  );
  if (ended.length === 0) return [];
  const byKey = new Map<string, EstimateLogLine[]>();
  for (const line of input.lines) {
    const group = byKey.get(line.key);
    if (group === undefined) byKey.set(line.key, [line]);
    else group.push(line);
  }
  return ended.flatMap(({ label, end }) => {
    let builder: LinkBuilder | undefined;
    for (const line of byKey.get(label) ?? []) {
      if (!(line.at < end)) continue;
      if (builder === undefined) builder = linkBuilder(line);
      else builder.add(line);
    }
    return builder === undefined ? [] : neededOf(builder.links());
  });
}

// The epoch time of the oldest line of the log that is still needed. A month file
// may go only when it is older than the month of this time. Null: no file may
// go. Three cases give null: the log was not read in full, fewer than
// SELF_CHECK_TASKS tasks have finished, or no line is needed. This function has
// no file and no clock.
export function keepTime(input: KeepInput): number | null {
  if (input.damaged || input.finished.length < SELF_CHECK_TASKS) return null;
  const priced = { ...input, lines: input.lines.filter(hasPricedUnit) };
  const needed = [...linesOfRecentTasks(priced), ...linesOfOpenItems(priced), ...linesOfEndedWindows(priced)];
  // A loop, not Math.min(...times): the list can hold a line for each stage of each
  // key, and a spread of that many arguments overflows the stack.
  let oldest: number | null = null;
  for (const line of needed) {
    if (oldest === null || line.at < oldest) oldest = line.at;
  }
  return oldest;
}
