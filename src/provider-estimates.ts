import type { Calibration } from "./analysis.ts";
import {
  PROVIDERS_REGISTRY, SYNC_MAX_OPEN_ITEMS, TASK_HISTORY_TOTAL_MAX, asRow, isLabel, isRegistryId,
  isTranscriptId, percentile, refreshableIds, snapshotRoute, statusRouteIds, storedOnlyIds, utcMonthOf, viewIds,
  type RefreshableId, type RegistryId, type TranscriptId,
} from "./core.ts";
import { predictionOf, type Prediction, type ProviderLogLine } from "./estimate-log.ts";
import {
  ESTIMATOR_VERSION, SELF_CHECK_MIN_SCORED, SELF_CHECK_TASKS, estimateFromSignals, fitFloorOf, queueSum, selfCheck,
  type EstimateItem, type EstimateLogLine, type SelfCheck,
} from "./estimator.ts";
import type { FsDeps } from "./fsafe.ts";
import { readProviderSamples, sameLimitPeriod, type ProviderWindow } from "./limits-store.ts";
import { providerPoolReading, type PoolProviderInput } from "./pool.ts";
import { windowId, type OpenItem, type TaskEntry, type WindowUsage } from "./tasks.ts";

const MIN_TASKS = 5;
const MAX_SAMPLE_GAP_MS = 15 * 60_000;
const taskSampleIds = refreshableIds.filter((id) => PROVIDERS_REGISTRY[id].estimateBasis !== "none");
const unsavedIds: ReadonlySet<RegistryId> = new Set(statusRouteIds.filter((id) => snapshotRoute[id] === "none"));
// Only providers with an estimate policy or a view of their own local use. Released
// builds drop the whole saved list when it holds an ID that they do not know.
export const taskEstimateIds = viewIds.filter((id) =>
  PROVIDERS_REGISTRY[id].estimateBasis !== "none" || (PROVIDERS_REGISTRY[id].roles.scan && !unsavedIds.has(id)));
const MAX_ROWS = 5 * SYNC_MAX_OPEN_ITEMS;

const REASONS = ["off", "no_limits", "few_tasks", "sample_gap", "ambiguous_pool", "negative",
  "reset_between", "shared_account", "open_window", "no_basis"] as const;
type Reason = (typeof REASONS)[number];
export type ProviderEstimate = Prediction & {
  readonly key: string;
  readonly main: boolean;
  readonly reason: Reason | null;
  readonly spent: number | null;
  readonly n: number;
};

type QueueMeasure = { readonly unit: "pct_week"; readonly stat: "mean" } |
  { readonly unit: "pct_window" | "weighted_tokens"; readonly stat: "sum_p50" };
export type ProviderQueue = QueueMeasure & {
  readonly subscription: RegistryId;
  readonly expected: number | null;
  readonly low: number | null;
  readonly high: number | null;
  readonly n_items: number;
  readonly reason: Reason | null;
};

export type SampleIndex = Readonly<Partial<Record<RefreshableId, readonly ProviderWindow[]>>>;
export type TaskDelta = { readonly id: RefreshableId } & (
  { readonly pct: number; readonly reason: null } | { readonly pct: null; readonly reason: Reason });

export function poolWindowReason(id: RefreshableId, providers: PoolProviderInput | undefined, nowMs: number): "off" | "no_limits" | null {
  if (providers === undefined) return "off";
  const reading = providerPoolReading(id, nowMs, providers);
  if (reading.pct !== null) return null;
  return reading.reason === "off" ? "off" : "no_limits";
}

export function readTaskSamples(dataDir: string, providers: PoolProviderInput, nowMs: number, deps: FsDeps): SampleIndex {
  const month = utcMonthOf(nowMs);
  if (month === null) return {};
  const previous = utcMonthOf(Date.parse(`${month}-01T00:00:00Z`) - 1);
  const months = previous === null ? [month] : [previous, month];
  return Object.fromEntries(taskSampleIds.flatMap((id) => poolWindowReason(id, providers, nowMs) === null
    ? [[id, readProviderSamples(dataDir, id, months, deps)] as const] : []));
}

// First position not selected by the predicate. Each step halves the range.
function boundary<T>(sorted: readonly T[], before: (value: T) => boolean): number {
  let lo = 0;
  let hi = sorted.length;
  const steps = Math.ceil(Math.log2(hi + 1));
  for (let step = 0; step < steps && lo < hi; step += 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const value = sorted[mid];
    if (value !== undefined && before(value)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function overlapCheck(history: readonly TaskEntry[], usage: readonly WindowUsage[]): (start: number, end: number) => boolean {
  const known = new Map(usage.map(({ window }) => [windowId(window.label, window.start), window]));
  for (const task of history) known.set(windowId(task.label, task.start), { ...task, folderKeys: [] });
  const spans = [...known.values()];
  const starts = spans.map(({ start }) => start).sort((a, b) => a - b);
  const ends = spans.map(({ end }) => end ?? Infinity).sort((a, b) => a - b);
  // The task itself counts once. Touching a bracket edge from outside does not count.
  return (start, end) => boundary(starts, (v) => v < end) - boundary(ends, (v) => v <= start) > 1;
}

function deltaOf(
  id: RefreshableId, task: TaskEntry, samples: readonly ProviderWindow[], ambiguous: boolean,
  overlaps: (start: number, end: number) => boolean,
): TaskDelta {
  const none = (reason: Reason): TaskDelta => ({ id, pct: null, reason });
  if (ambiguous) return none("ambiguous_pool");
  if (task.end - task.start < PROVIDERS_REGISTRY[id].limits.intervalMs) return none("sample_gap");
  const before = samples[boundary(samples, ({ at }) => at <= task.start) - 1];
  const after = samples[boundary(samples, ({ at }) => at < task.end)];
  if (before === undefined || after === undefined || task.start - before.at > MAX_SAMPLE_GAP_MS ||
    after.at - task.end > MAX_SAMPLE_GAP_MS) return none("sample_gap");
  if (overlaps(before.at, after.at)) return none("shared_account");
  if (before.resets_at <= after.at || !sameLimitPeriod(before, after)) return none("reset_between");
  const pct = after.pct - before.pct;
  return pct < 0 ? none("negative") : { id, pct, reason: null };
}

type Costs = { readonly all: readonly number[]; readonly byType: ReadonlyMap<string, readonly number[]> };
function costsOf(history: readonly TaskEntry[], valueOf: (task: TaskEntry) => number | undefined): Costs {
  const all: number[] = [];
  const byType = new Map<string, number[]>();
  for (const task of history) {
    const value = valueOf(task);
    if (value === undefined) continue;
    all.push(value);
    const type = task.tags["type"];
    if (type === undefined) continue;
    const group = byType.get(type);
    if (group === undefined) byType.set(type, [value]);
    else group.push(value);
  }
  for (const array of [all, ...byType.values()]) array.sort((a, b) => a - b);
  return { all, byType };
}

interface PercentCosts {
  readonly deltas: ReadonlyMap<TaskEntry, TaskDelta>;
  readonly costs: Costs;
  readonly reason: Reason;
}

interface TaskEstimateInput {
  readonly nowMs: number;
  readonly history: readonly TaskEntry[];
  readonly usage: readonly WindowUsage[];
  readonly providerSamples?: SampleIndex;
  readonly providers?: PoolProviderInput;
}

export function taskEstimateContext(input: TaskEstimateInput) {
  const { nowMs, history, usage, providers, providerSamples } = input;
  const overlaps = overlapCheck(history, usage);
  const percent = new Map<RegistryId, PercentCosts>();
  for (const id of taskSampleIds) {
    const available = poolWindowReason(id, providers, nowMs);
    const points = providerSamples?.[id] ?? [];
    const { pool, window } = PROVIDERS_REGISTRY[id].limits.poolWindow;
    const selected = points.filter((p) => p.pool === pool && p.window === window).sort((a, b) => a.at - b.at);
    const deltas = new Map(history.map((task): [TaskEntry, TaskDelta] => [task, available === null
      ? deltaOf(id, task, selected, points.length > 0 && selected.length === 0, overlaps)
      : { id, pct: null, reason: available }]));
    const costs = costsOf(history, (task) => deltas.get(task)?.pct ?? undefined);
    const failures = new Set([...deltas.values()].map(({ reason }) => reason));
    const reason = available ?? (costs.all.length === 0 && failures.size === 1 ? [...failures][0] ?? "few_tasks" : "few_tasks");
    percent.set(id, { deltas, costs, reason });
  }
  return { percent, kimi: costsOf(history, (task) => task.routes.kimi?.weighted) };
}

type Context = ReturnType<typeof taskEstimateContext>;

export function deltasOf(task: TaskEntry, context: Context): readonly TaskDelta[] {
  return [...context.percent.values()].flatMap(({ deltas }) => deltas.get(task) ?? []);
}

export type CostedItem = OpenItem & EstimateItem;

// An open window and its item must have the same source. Neither name can contain "|".
function costKey(source: string | undefined, label: string): string {
  return `${source ?? ""}|${label}`;
}

// If several windows match one item, keep the largest cost.
export function withCostSoFar(items: readonly OpenItem[], usage: readonly WindowUsage[], subscription: TranscriptId | "kimi"): readonly CostedItem[] {
  const spentBy = new Map<string, number>();
  for (const { window, totals, routes } of usage) {
    if (window.end !== null) continue;
    const spent = subscription === "kimi" ? routes.kimi?.weighted : totals[subscription].weighted;
    const key = costKey(window.source, window.label);
    if (spent !== undefined) spentBy.set(key, Math.max(spentBy.get(key) ?? 0, spent));
  }
  return items.map((item) => {
    const spent = spentBy.get(costKey(item.source, item.key));
    return spent === undefined ? item : { ...item, spent };
  });
}

function none(item: EstimateItem, subscription: RegistryId, unit: Prediction["unit"], reason: Reason, spent: number | null, n = 0): ProviderEstimate {
  return { key: item.key, subscription, main: false, basis: "none", unit, reason, low: null, typical: null, high: null, spent, n };
}

function percentileRange(item: EstimateItem, subscription: RegistryId, costs: Costs, unit: Prediction["unit"], reason: Reason): ProviderEstimate {
  const type = item.tags["type"];
  const typed = type === undefined ? undefined : costs.byType.get(type);
  const cohort = typed !== undefined && typed.length >= MIN_TASKS ? typed : costs.all;
  const spent = unit === "pct" ? null : item.spent ?? null;
  if (cohort.length < MIN_TASKS) return none(item, subscription, unit, reason, spent, cohort.length);
  return { key: item.key, subscription, main: false, basis: unit === "pct" ? "pct_delta" : "tokens", unit,
    reason: unit === "pct" ? "open_window" : null, low: percentile(cohort, 0.25), typical: percentile(cohort, 0.5),
    high: percentile(cohort, 0.9), spent, n: cohort.length };
}

function estimateUnit(subscription: RegistryId, context: Context): Prediction["unit"] {
  if (subscription !== "kimi") return "pct";
  const percent = context.percent.get(subscription);
  if (percent === undefined || percent.reason === "off" || percent.reason === "no_limits") return "weighted_tokens";
  return context.kimi.all.length >= MIN_TASKS ? "weighted_tokens" : "pct";
}

export function otherEstimates(subscription: Exclude<RegistryId, TranscriptId>, items: readonly EstimateItem[], context: Context): readonly ProviderEstimate[] {
  const percent = context.percent.get(subscription);
  const unit = estimateUnit(subscription, context);
  if (unit === "weighted_tokens") {
    const reason = context.kimi.all.length === 0 ? "no_limits" : "few_tasks";
    return items.map((item) => percentileRange(item, subscription, context.kimi, unit, reason));
  }
  return items.map((item) => percent === undefined ? none(item, subscription, unit, "no_limits", null)
    : percentileRange(item, subscription, percent.costs, unit, percent.reason));
}

type Calibrations = Readonly<Record<TranscriptId, Calibration>>;

function queueOf(subscription: Exclude<RegistryId, TranscriptId>, rows: readonly ProviderEstimate[], context: Context): ProviderQueue {
  const unit = estimateUnit(subscription, context) === "pct" ? "pct_window" : "weighted_tokens";
  let expected = 0;
  let low = 0;
  let high = 0;
  for (const row of rows) {
    if (row.low === null || row.typical === null || row.high === null) return { subscription, unit, stat: "sum_p50",
      expected: null, low: null, high: null, n_items: rows.length, reason: row.reason ?? "no_basis" };
    expected += row.typical;
    low += row.low;
    high += row.high;
  }
  return { subscription, unit, stat: "sum_p50", expected, low, high, n_items: rows.length, reason: null };
}

export function buildProviderEstimates(
  input: TaskEstimateInput, context: Context, items: readonly EstimateItem[], calibrations: Calibrations,
  claude: ReturnType<typeof estimateFromSignals>,
): { readonly rows: readonly ProviderEstimate[]; readonly queue: readonly ProviderQueue[] } {
  const rows = new Map<RegistryId, readonly ProviderEstimate[]>();
  const queue: ProviderQueue[] = [];
  for (const id of taskEstimateIds) {
    const spent = isTranscriptId(id) || id === "kimi" ? withCostSoFar(items, input.usage, id) : items;
    if (isTranscriptId(id)) {
      const signals = id === "claude" ? claude : estimateFromSignals(spent, input.history, calibrations, id);
      rows.set(id, spent.map((item, i): ProviderEstimate => {
        const signal = signals[i];
        if (signal === undefined || signal.basis === "none") return none(item, id, "weighted_tokens",
          calibrations[id].ready ? "few_tasks" : "no_basis", item.spent ?? null);
        return { key: item.key, subscription: id, main: false, basis: "tokens", unit: "weighted_tokens", reason: null,
          low: signal.weightedLow, typical: signal.weightedTypical ?? null, high: signal.open ? null : signal.weightedHigh,
          spent: item.spent ?? null, n: signal.count };
      }));
      if (id === "claude") continue;
      const sums = queueSum(spent, input.history, calibrations, id)?.sums;
      queue.push({ subscription: id, unit: "pct_week", stat: "mean", n_items: items.length,
        expected: sums?.expectedPct ?? null, low: sums?.lowPct ?? null, high: sums?.highPct ?? null, reason: sums == null ? "no_basis" : null });
    } else {
      const estimates = otherEstimates(id, spent, context);
      rows.set(id, estimates);
      queue.push(queueOf(id, estimates, context));
    }
  }
  return { rows: items.flatMap((_, i) => {
    const group = [...rows.values()].flatMap((entries) => entries[i] ?? []).slice(0, 5);
    group.sort((a, b) => (b.spent ?? 0) - (a.spent ?? 0));
    return group.map((row, index) => ({ ...row, main: index === 0 }));
  }), queue };
}

function logKey(line: Pick<ProviderLogLine, "subscription" | "key" | "unit">): string {
  return JSON.stringify([line.key, line.subscription, line.unit]);
}

export function newProviderLogLines(rows: readonly ProviderEstimate[], previous: readonly ProviderLogLine[], at: number): readonly ProviderLogLine[] {
  const latest = new Map([...previous].sort((a, b) => a.at - b.at).map((line) => [logKey(line), line]));
  return rows.flatMap(({ key, subscription, unit, basis, low, typical, high }) => {
    if (subscription === "claude" || (basis !== "none" && high === null)) return [];
    const estimator = subscription === "codex" ? ESTIMATOR_VERSION : undefined;
    const line = { at, key, subscription, unit, basis, low, typical, high, ...(estimator === undefined ? {} : { estimator }) };
    const before = latest.get(logKey(line));
    return before?.basis === basis && (before.estimator ?? 1) === (estimator ?? 1) &&
      before.low === low && before.typical === typical && before.high === high ? [] : [line];
  });
}

type Score = { readonly n: number | null; readonly hit_rate: number | null };
export interface ProviderCheck extends Score {
  readonly subscription: RegistryId;
  readonly unit: Prediction["unit"];
}

function scoreOf(lines: readonly ProviderLogLine[], history: readonly TaskEntry[], valueOf: (task: TaskEntry) => number | null | undefined): Score {
  const sorted = [...history].sort((a, b) => a.end - b.end);
  const groups = new Map<string, TaskEntry[]>();
  for (const task of sorted) {
    const group = groups.get(task.label);
    if (group === undefined) groups.set(task.label, [task]);
    else group.push(task);
  }
  const linked = new Map<TaskEntry, ProviderLogLine>();
  for (const line of lines) {
    const group = groups.get(line.key);
    const task = group?.[boundary(group, ({ end }) => end <= line.at)];
    if (task === undefined) continue;
    const prior = linked.get(task);
    if (prior === undefined || prior.at <= line.at) linked.set(task, line);
  }
  let n = 0;
  let hits = 0;
  for (const task of sorted.filter((task) => linked.has(task)).slice(-SELF_CHECK_TASKS)) {
    const line = linked.get(task);
    const value = valueOf(task);
    if (line?.low == null || line.high === null || value == null) continue;
    n += 1;
    if (value >= line.low && value <= line.high) hits += 1;
  }
  return { n, hit_rate: n < SELF_CHECK_MIN_SCORED ? null : hits / n };
}

function codexLineOf({ at, key, low, high, typical, estimator }: ProviderLogLine): EstimateLogLine {
  const head = { at, key, features: [], stage: null, estimator: estimator ?? null };
  return low === null || high === null
    ? { ...head, basis: "none", basisName: "none", low: null, high: null }
    : { ...head, basis: "wide", basisName: "all", low, high, typical };
}

export function providerChecks(
  log: { readonly lines: readonly ProviderLogLine[]; readonly damaged: boolean }, context: Context,
  history: readonly TaskEntry[], calibrations: Calibrations,
): { readonly rows: readonly ProviderCheck[]; readonly codex: SelfCheck | null } {
  const forUnit = (subscription: RegistryId, unit: Prediction["unit"]) => log.lines.filter((line) => line.subscription === subscription && line.unit === unit);
  const codex = log.damaged ? null : selfCheck(forUnit("codex", "weighted_tokens").map(codexLineOf),
    history, "codex", fitFloorOf(calibrations.codex));
  const unknown = { n: null, hit_rate: null };
  const check = (subscription: RegistryId, unit: Prediction["unit"], valueOf: (task: TaskEntry) => number | null | undefined): ProviderCheck => ({
    subscription, unit, ...(log.damaged ? unknown : scoreOf(forUnit(subscription, unit), history, valueOf)),
  });
  return { codex, rows: [check("kimi", "weighted_tokens", (task) => task.routes.kimi?.weighted),
    ...[...context.percent].map(([id, { deltas }]) => check(id, "pct", (task) => deltas.get(task)?.pct))] };
}

function reasonOf(value: unknown): Reason | null | undefined {
  return value === null ? null : REASONS.find((reason) => reason === value);
}

function amount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function count(value: unknown, max: number): value is number {
  return amount(value) && Number.isSafeInteger(value) && value <= max;
}

function boundedRows<T>(value: unknown, max: number, parse: (row: unknown) => T | null): readonly T[] {
  if (!Array.isArray(value) || value.length > max) return [];
  return (value as readonly unknown[]).flatMap((row) => parse(row) ?? []);
}

// An older snapshot can hold a row of a route that holds only stored use.
export function readProviderEstimates(value: unknown): readonly ProviderEstimate[] {
  return boundedRows(value, MAX_ROWS, (value) => {
    const row = asRow(value);
    if (row === null) return null;
    const { key, main, spent, n } = row;
    const prediction = predictionOf(row, true);
    const reason = reasonOf(row["reason"]);
    if (prediction === null || storedOnlyIds.has(prediction.subscription) || !isLabel(key) || typeof main !== "boolean" ||
      (spent !== null && !amount(spent)) || !count(n, TASK_HISTORY_TOTAL_MAX) || reason === undefined) return null;
    return { key, ...prediction, main, reason, spent, n };
  });
}

export function readProviderQueue(value: unknown): readonly ProviderQueue[] {
  return boundedRows(value, 5, (value) => {
    const row = asRow(value);
    if (row === null) return null;
    const { subscription, unit, stat, expected, low, high, n_items } = row;
    const reason = reasonOf(row["reason"]);
    if (!isRegistryId(subscription) || storedOnlyIds.has(subscription) || reason === undefined || !count(n_items, SYNC_MAX_OPEN_ITEMS)) return null;
    const totals = expected === null && low === null && high === null ? { expected, low, high }
      : amount(expected) && amount(low) && amount(high) && low <= high ? { expected, low, high } : null;
    if (totals === null) return null;
    const head = { subscription, ...totals, n_items, reason };
    if (unit === "pct_week" && stat === "mean") return { ...head, unit, stat };
    return (unit === "pct_window" || unit === "weighted_tokens") && stat === "sum_p50" ? { ...head, unit, stat } : null;
  });
}

export function readTaskDeltas(value: unknown): readonly TaskDelta[] {
  return boundedRows(value, taskSampleIds.length, (value) => {
    const row = asRow(value);
    const id = taskSampleIds.find((candidate) => candidate === row?.["id"]);
    if (row === null || id === undefined) return null;
    const { pct } = row;
    const reason = reasonOf(row["reason"]);
    if (pct === null && reason != null) return { id, pct, reason };
    return amount(pct) && pct <= 100 && reason === null ? { id, pct, reason } : null;
  });
}
