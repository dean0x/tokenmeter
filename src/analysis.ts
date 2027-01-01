// Token totals, calibration and the forecast (plan 3.5, section 4).
//
// `analyze` is a pure function of the clock, the zone, the bucket rows, the
// quota samples and the times the samples were last seen. `readAnalysis` reads
// them from the data folder and calls it. The result holds plain read-only records for the status JSON.
//
// A bucket row counts in a period when its slot is in the slot range of the
// period (see periods.ts). The values that leave this module are fresh and
// read-only. The accumulators inside `analyze` are private and mutated in place.

import {
  CODEX_UTC_DAYS_MAX,
  PERCENT_MAX,
  RESET_TOLERANCE_MS,
  ROUTES,
  type Result,
  SLOT_MS,
  TOKEN_BUCKETS,
  type TokenRecord,
  compareText,
  familyOf,
  isLogGrok,
  ok,
  percentile,
  rawTokens,
  sampleOrder,
  transcriptIds,
} from "./core.ts";
import { DayRows, localDateOf, oneGrokCount } from "./days.ts";
import { type FsDeps, defaultDeps } from "./fsafe.ts";
import {
  HOUR_MS,
  type Period,
  WEEK_MS,
  type WeekPeriod,
  type Zone,
  currentWeek,
  monthPeriod,
  slotRange,
  todayPeriod,
  weekPeriod,
} from "./periods.ts";
import { familyCost, flatTotals, tokensFromColumns } from "./prices.ts";
import { type QuotaSample, countsFromReset, pickLatestSample, readObservations, readQuotaSamples, withStart } from "./quota.ts";
import type { QuotaWindow } from "./sources.ts";
import {
  DAY_MS,
  type Provider,
  type StoreError,
  dayName,
  dayOfSlot,
  horizonStartMs,
  isSubscriptionRoute,
  loadBucketMonth,
  monthName,
  parseBucketKey,
  slotOf,
} from "./store.ts";
import { type LimitReading, MIN_SPAN_FRACTION, splitAtResets } from "./window-start.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CollectState = "ok" | "counting" | "never" | "stopped";

export type Confidence = "rough" | "low" | "medium" | "high";

export const CALIBRATION_LABEL = "local use only";
export const NOT_READY_LABEL = "not ready";

export interface BucketRow {
  readonly slot: number;
  readonly provider: string;
  readonly model: string;
  readonly folderKey: string;
  readonly tokens: TokenRecord;
}

// Five raw columns and their weighted value.
export interface TokenTotals extends TokenRecord {
  readonly weighted: number;
}

export interface PeriodTotals {
  readonly today: TokenTotals;
  readonly week: TokenTotals;
  readonly month: TokenTotals;
}

export interface ModelUsage {
  readonly route: string;
  readonly name: string;
  readonly tokens: PeriodTotals;
  readonly routes: ReadonlyMap<string, PeriodTotals>;
}

// Weighted tokens for 1 percent of the week. `intervals` is the number of valid
// intervals that were found, also when the rough value is used.
export type Calibration =
  | {
      readonly ready: true;
      readonly perPctWeighted: number;
      readonly confidence: Confidence;
      readonly intervals: number;
      readonly label: typeof CALIBRATION_LABEL;
    }
  | { readonly ready: false; readonly label: typeof NOT_READY_LABEL };

export interface ForecastPoint {
  readonly usedPercent: number;
  readonly resetsAt: number;
  readonly at: number;
  // The first reading after a reset inside the window. Absent: count from the window start.
  readonly start?: LimitReading;
}

export interface Forecast {
  readonly burnPctPerHour: number;
  // The projected percent at the reset. It is not capped at 100.
  readonly atResetPct: number;
  // Epoch milliseconds, or null for "not before reset".
  readonly runsOutAt: number | null;
  // Epoch milliseconds: the time of the reading that the burn and the run-out time use.
  readonly at: number;
  readonly basis: "latest sample" | "two samples";
}

export interface SubscriptionUsage {
  readonly provider: Provider;
  readonly week: WeekPeriod;
  readonly tokens: PeriodTotals;
  // The latest sample of each window whose reset time is after `nowMs`.
  readonly latest: Readonly<Record<QuotaWindow, QuotaSample | null>>;
  readonly forecast: Forecast | null;
  readonly calibration: Calibration;
}

export interface Analysis {
  readonly today: Period;
  readonly month: Period;
  readonly rollingWeek: WeekPeriod;
  // Always claude, then codex.
  readonly subscriptions: readonly SubscriptionUsage[];
  // Every model with tokens in a period, the largest week first.
  readonly models: readonly ModelUsage[];
  readonly codexUtcDays: ReadonlyMap<string, number>;
}

export interface AnalysisInput {
  readonly nowMs: number;
  readonly zone: Zone;
  readonly rows: readonly BucketRow[];
  readonly samples: readonly QuotaSample[];
  // The last time the numbers of a sample were seen, where that is later than the sample.
  // A repeat is not stored as a sample (see storeCodexQuota and recordStatuslineQuota). See lastSeen.
  readonly observations: readonly QuotaSample[];
  readonly collectState: CollectState;
}

// ---------------------------------------------------------------------------
// Constants (section 4)
// ---------------------------------------------------------------------------

// Two reset times this close are the same reset period.
export { RESET_TOLERANCE_MS } from "./core.ts";

const MIN_INTERVAL_MS = HOUR_MS;
const MIN_INTERVAL_POINTS = 5;
const MIN_INTERVALS = 2;
const MIN_ROUGH_PERCENT = 5;
const HIGH_INTERVALS = 6;
const HIGH_SPREAD = 0.25;
const MEDIUM_INTERVALS = 3;
const MEDIUM_SPREAD = 0.5;
const MEDIAN = 0.5;
const LOWER_QUARTILE = 0.25;
const UPPER_QUARTILE = 0.75;

// ---------------------------------------------------------------------------
// Token totals
// ---------------------------------------------------------------------------

interface PeriodAcc {
  readonly today: number[];
  readonly week: number[];
  readonly month: number[];
}

export function newColumns(): number[] {
  return TOKEN_BUCKETS.map(() => 0);
}

function newAcc(): PeriodAcc {
  return { today: newColumns(), week: newColumns(), month: newColumns() };
}

export function addColumns(columns: number[], tokens: TokenRecord): void {
  TOKEN_BUCKETS.forEach((bucket, index) => {
    columns[index] = (columns[index] ?? 0) + tokens[bucket];
  });
}

function periodTotals(make: (period: PeriodName) => TokenTotals): PeriodTotals {
  return { today: make("today"), week: make("week"), month: make("month") };
}

interface PeriodSum {
  readonly columns: PeriodAcc;
  readonly weights: Record<PeriodName, number>;
}

function newSum(): PeriodSum {
  return { columns: newAcc(), weights: { today: 0, week: 0, month: 0 } };
}

function addPeriods(sum: PeriodSum, periods: PeriodTotals): void {
  for (const period of PERIOD_NAMES) {
    addColumns(sum.columns[period], periods[period]);
    sum.weights[period] += periods[period].weighted;
  }
}

function summedPeriods(sum: PeriodSum): PeriodTotals {
  return periodTotals((period) => ({ ...tokensFromColumns(sum.columns[period]), weighted: sum.weights[period] }));
}

interface RatedFamily {
  readonly name: string;
  readonly cost: (tokens: TokenRecord) => number;
}

function modelLookup(): (route: string, model: string) => RatedFamily {
  const routes = new Map<string, Map<string, RatedFamily>>();
  return (route, model) => {
    let models = routes.get(route);
    if (models === undefined) {
      models = new Map();
      routes.set(route, models);
    }
    const known = models.get(model);
    if (known !== undefined) return known;
    const name = familyOf(route, model);
    const price = { name, cost: familyCost(route, name) };
    models.set(model, price);
    return price;
  };
}

export interface SlotRange {
  readonly from: number;
  readonly to: number;
}

export function within(slot: number, range: SlotRange): boolean {
  return slot >= range.from && slot < range.to;
}

export type PeriodName = "today" | "week" | "month";

export const PERIOD_NAMES: readonly PeriodName[] = ["today", "week", "month"];

// Task routes share today and the month. Proxy uses a rolling week, not a quota week.
export type PeriodSlots = Readonly<Record<Provider | "proxy", Readonly<Record<PeriodName, SlotRange>>>>;

const NO_SLOTS: SlotRange = { from: 0, to: 0 };
const NO_PERIODS = { today: NO_SLOTS, week: NO_SLOTS, month: NO_SLOTS };

// Periods that hold no slot.
export const NO_PERIOD_SLOTS: PeriodSlots = { claude: NO_PERIODS, codex: NO_PERIODS, proxy: NO_PERIODS };

export function periodSlots(analysis: Analysis): PeriodSlots {
  const today = slotRange(analysis.today);
  const month = slotRange(analysis.month);
  const of = (provider: Provider): Readonly<Record<PeriodName, SlotRange>> => {
    const week = analysis.subscriptions.find((s) => s.provider === provider)?.week;
    return { today, week: week === undefined ? NO_SLOTS : slotRange(week), month };
  };
  return { claude: of("claude"), codex: of("codex"), proxy: { today, week: slotRange(analysis.rollingWeek), month } };
}

function compareModels(a: ModelUsage, b: ModelUsage): number {
  return b.tokens.week.weighted - a.tokens.week.weighted || compareText(a.name, b.name);
}

const ROUTE_ORDER = new Map<string, number>(ROUTES.map((route, index) => [route, index]));

interface RatedPeriods {
  readonly columns: PeriodAcc;
  readonly cost: (tokens: TokenRecord) => number;
}

interface FamilyAcc {
  readonly firstRoute: string;
  readonly routes: Map<string, RatedPeriods>;
}

// The snapshot ranks families and their routes by weighted week use.
function modelUsage(name: string, family: FamilyAcc, subscriptions: Record<Provider, PeriodSum>): ModelUsage {
  const sum = newSum();
  const routes = new Map<string, PeriodTotals>();
  let route = family.firstRoute;
  let bestWeight = -1;
  let priced = false;
  for (const [id, { columns, cost }] of family.routes) {
    const totals = periodTotals((period) => {
      const tokens = tokensFromColumns(columns[period]);
      return { ...tokens, weighted: cost(tokens) };
    });
    routes.set(id, totals);
    addPeriods(sum, totals);
    if (isSubscriptionRoute(id)) {
      priced = true;
      addPeriods(subscriptions[id], totals);
    }
    const weight = totals.week.weighted;
    const order = (ROUTE_ORDER.get(id) ?? ROUTES.length) - (ROUTE_ORDER.get(route) ?? ROUTES.length);
    if (weight > bestWeight || (weight === bestWeight && (order || compareText(id, route)) < 0)) {
      route = id;
      bestWeight = weight;
    }
  }
  // Keep the same arithmetic for families with no price on any of their routes.
  const tokens = priced ? summedPeriods(sum) : periodTotals((period) => flatTotals(sum.columns[period]));
  return { route, name, tokens, routes };
}

// ---------------------------------------------------------------------------
// Forecast
// ---------------------------------------------------------------------------

// Burn is percent per hour from the start of the count to the sample. The start is the
// window start, or the first reading after a reset inside the window.
// No burn while the count is shorter than 3 percent of the window.
export function forecastFrom(point: ForecastPoint, windowMs = WEEK_MS): Forecast | null {
  const start = point.start ?? { at: point.resetsAt - windowMs, usedPercent: 0 };
  const elapsedMs = point.at - start.at;
  if (!(elapsedMs >= MIN_SPAN_FRACTION * windowMs)) return null;
  const used = Math.max(0, point.usedPercent - start.usedPercent);
  return projectForecast(point, used / (elapsedMs / HOUR_MS), "latest sample");
}

export function projectForecast(point: ForecastPoint, burn: number, basis: Forecast["basis"]): Forecast {
  const atResetPct = point.usedPercent + burn * ((point.resetsAt - point.at) / HOUR_MS);
  const runsOut = burn > 0 ? point.at + ((PERCENT_MAX - point.usedPercent) / burn) * HOUR_MS : Number.POSITIVE_INFINITY;
  return {
    burnPctPerHour: burn,
    atResetPct,
    runsOutAt: runsOut <= point.resetsAt ? Math.round(runsOut) : null,
    at: point.at,
    basis,
  };
}

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

// The week samples of the current reset period: the same reset time within a
// minute, and taken inside the week.
function samplesOfPeriod(samples: readonly QuotaSample[], provider: Provider, week: WeekPeriod): QuotaSample[] {
  return samples.filter(
    (s) =>
      s.provider === provider &&
      s.window === "week" &&
      Math.abs(s.resetsAt - week.end) <= RESET_TOLERANCE_MS &&
      s.at >= week.start - RESET_TOLERANCE_MS,
  );
}

// The sample with the time its numbers were last seen. A sample line holds the
// time of the change, the observation holds the time of the last repeat. The
// forecast and the shown sample use the later time. The calibration does not: it
// needs the time of the change.
function lastSeen(sample: QuotaSample, observations: readonly QuotaSample[]): QuotaSample {
  let at = sample.at;
  for (const seen of observations) {
    const same =
      seen.provider === sample.provider &&
      seen.window === sample.window &&
      seen.usedPercent === sample.usedPercent &&
      seen.resetsAt === sample.resetsAt;
    if (same && seen.at > at) at = seen.at;
  }
  return at === sample.at ? sample : { ...sample, at };
}

function lastSeenOrNull(sample: QuotaSample | null, observations: readonly QuotaSample[]): QuotaSample | null {
  return sample === null ? null : lastSeen(sample, observations);
}

// These samples already belong to one period, including reset times within
// the tolerance. Claude takes the latest; Codex takes the highest percent.
function latestOf(samples: readonly QuotaSample[], provider: Provider): QuotaSample | null {
  const order = sampleOrder[provider];
  let best: QuotaSample | null = null;
  for (const sample of samples) {
    if (best === null) {
      best = sample;
      continue;
    }
    const time = sample.at - best.at;
    const percent = sample.usedPercent - best.usedPercent;
    switch (order) {
      case "latest":
        if ((time || percent) > 0) best = sample;
        break;
      case "highest":
        if ((percent || time) > 0) best = sample;
        break;
      default:
        order satisfies never;
        return null;
    }
  }
  return best;
}

// Weighted tokens of one subscription for each slot of the week, as running
// sums. The slot of the week end is included, so a sample just before the reset
// is inside.
interface SlotSums {
  readonly from: number;
  readonly prefix: readonly number[];
}

function slotSums(
  rows: readonly BucketRow[], provider: Provider, week: WeekPeriod, modelOf: ReturnType<typeof modelLookup>,
): SlotSums {
  const range = slotRange(week);
  const length = range.to - range.from + 1;
  const perSlot = new Array<number>(length).fill(0);
  for (const row of rows) {
    if (row.provider !== provider || row.slot < range.from || row.slot - range.from >= length) continue;
    const index = row.slot - range.from;
    perSlot[index] = (perSlot[index] ?? 0) + modelOf(provider, row.model).cost(row.tokens);
  }
  const prefix = [0];
  perSlot.forEach((value, index) => prefix.push((prefix[index] ?? 0) + value));
  return { from: range.from, prefix };
}

// Weighted tokens in the slots [fromSlot, toSlot).
function weightedBetween(sums: SlotSums, fromSlot: number, toSlot: number): number {
  const last = sums.prefix.length - 1;
  const low = Math.min(Math.max(fromSlot - sums.from, 0), last);
  const high = Math.min(Math.max(toSlot - sums.from, 0), last);
  return high > low ? (sums.prefix[high] ?? 0) - (sums.prefix[low] ?? 0) : 0;
}

interface Level {
  readonly percent: number;
  readonly at: number;
}

// Codex uses the first sample of each percent. A restamped copy does not move it.
function codexLevels(samples: readonly LimitReading[]): Level[] {
  const firstAt = new Map<number, number>();
  for (const sample of samples) {
    const seen = firstAt.get(sample.usedPercent);
    if (seen === undefined || sample.at < seen) firstAt.set(sample.usedPercent, sample.at);
  }
  return [...firstAt].map(([percent, at]) => ({ percent, at })).sort((a, b) => a.percent - b.percent);
}

// Claude keeps only new highs in time order. The higher percent wins a time tie.
function claudeLevels(samples: readonly LimitReading[]): Level[] {
  let high = -Infinity;
  return samples.map(({ usedPercent, at }) => ({ percent: usedPercent, at }))
    .sort((a, b) => a.at - b.at || b.percent - a.percent)
    .filter(({ percent }) => {
      if (percent <= high) return false;
      high = percent;
      return true;
    });
}

// Weighted tokens for 1 percent, one value for each interval. An interval needs
// at least 1 hour and a rise of 5 points.
// Intervals do not overlap. An interval with no tokens gives no value.
function intervalValues(levels: readonly Level[], sums: SlotSums): number[] {
  const values: number[] = [];
  let anchor: Level | null = null;
  for (const level of levels) {
    if (anchor === null) {
      anchor = level;
      continue;
    }
    const elapsedMs = level.at - anchor.at;
    const points = level.percent - anchor.percent;
    if (elapsedMs < MIN_INTERVAL_MS || points < MIN_INTERVAL_POINTS) continue;
    const tokens = weightedBetween(sums, slotOf(anchor.at), slotOf(level.at));
    if (tokens > 0) values.push(tokens / points);
    anchor = level;
  }
  return values;
}

function confidenceOf(count: number, spread: number): Confidence {
  if (count >= HIGH_INTERVALS && spread <= HIGH_SPREAD) return "high";
  if (count >= MEDIUM_INTERVALS && spread <= MEDIUM_SPREAD) return "medium";
  return "low";
}

const NOT_READY: Calibration = { ready: false, label: NOT_READY_LABEL };

function ready(perPctWeighted: number, confidence: Confidence, intervals: number): Calibration {
  return { ready: true, perPctWeighted, confidence, intervals, label: CALIBRATION_LABEL };
}

interface CalibrationInput {
  readonly provider: Provider;
  readonly week: WeekPeriod;
  readonly inPeriod: readonly QuotaSample[];
  readonly latest: QuotaSample | null;
  readonly sums: SlotSums;
  readonly collectState: CollectState;
}

// The samples of the week in time order, in one part for each reset. Only the samples up to
// the latest one count. For Codex, that is the highest percent: a later, lower one is a
// copy, or comes after a reset that the use did not pass yet.
function partsOf({ inPeriod, latest }: CalibrationInput): readonly (readonly QuotaSample[])[] {
  if (latest === null) return [];
  const samples = inPeriod.filter((s) => s.at <= latest.at).sort((a, b) => a.at - b.at || a.usedPercent - b.usedPercent);
  return countsFromReset(latest) ? splitAtResets(samples) : [samples];
}

// The interval method from two intervals on: the median, with a confidence from
// the count and the spread. Else the day-one rough value: the weighted tokens
// from the week start to the latest sample, divided by its percent. It needs
// 5 percent, a finished scan (no backlog), and a latest percent at the week high.
//
// After a reset inside the week, no interval crosses it. The rough value then takes the
// tokens and the points from the first sample after it.
function calibrate(input: CalibrationInput): Calibration {
  const order = sampleOrder[input.provider];
  let levelsOf: (readings: readonly LimitReading[]) => Level[];
  switch (order) {
    case "latest":
      levelsOf = claudeLevels;
      break;
    case "highest":
      levelsOf = codexLevels;
      break;
    default:
      order satisfies never;
      return NOT_READY;
  }
  const parts = partsOf(input);
  const levels = parts.map(levelsOf);
  const values = levels.flatMap((part) => intervalValues(part, input.sums));
  if (values.length >= MIN_INTERVALS) {
    const sorted = [...values].sort((a, b) => a - b);
    const median = percentile(sorted, MEDIAN);
    const spread = (percentile(sorted, UPPER_QUARTILE) - percentile(sorted, LOWER_QUARTILE)) / median;
    return ready(median, confidenceOf(sorted.length, spread), sorted.length);
  }
  const { latest, week, sums, collectState } = input;
  const first = parts.length > 1 ? parts.at(-1)?.[0] : undefined;
  const { at: fromMs, usedPercent: fromPercent } = first ?? { at: week.start, usedPercent: 0 };
  if (latest === null || collectState !== "ok" || latest.usedPercent - fromPercent < MIN_ROUGH_PERCENT) return NOT_READY;
  const high = levels.at(-1)?.at(-1);
  if (high !== undefined && latest.usedPercent < high.percent) return NOT_READY;
  const tokens = weightedBetween(sums, slotOf(fromMs), slotOf(latest.at));
  return tokens > 0 ? ready(tokens / (latest.usedPercent - fromPercent), "rough", values.length) : NOT_READY;
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

// The rows with one Grok count for each local day. The choice is that of the day
// rows (see oneGrokCount), so that the models agree with the periods.
function oneGrokRows(rows: readonly BucketRow[], zone: Zone): readonly BucketRow[] {
  const days = new DayRows();
  const dates = new Map<BucketRow, string>();
  for (const row of rows) {
    if (row.provider !== "grok" && !isLogGrok(row.provider, row.model)) continue;
    const date = localDateOf(zone, row.slot * SLOT_MS);
    dates.set(row, date);
    days.add(date, row.provider, row.model, TOKEN_BUCKETS.map((bucket) => row.tokens[bucket]), 1);
  }
  const logWins = new Set(days.dates().filter((date) => {
    const day = days.get(date);
    return day !== undefined && oneGrokCount(day).logWins;
  }));
  return rows.flatMap((row) => {
    const date = dates.get(row);
    if (date === undefined) return [row];
    if (row.provider === "grok") return logWins.has(date) ? [] : [row];
    return logWins.has(date) ? [{ ...row, provider: "grok" }] : [];
  });
}

function perProvider<T>(make: (provider: Provider) => T): Record<Provider, T> {
  return { claude: make("claude"), codex: make("codex") };
}

// The Codex raw sums by UTC date, for the snapshot. A damaged bucket file can hold
// any date, so the writer keeps the reader contract: only the dates from the store
// horizon through tomorrow, at most CODEX_UTC_DAYS_MAX of them, and no date whose
// sum is not a safe integer.
function codexRawByUtcDate(rows: readonly BucketRow[], nowMs: number): ReadonlyMap<string, number> {
  const firstDay = Math.floor(horizonStartMs(nowMs) / DAY_MS);
  const lastDay = Math.floor(nowMs / DAY_MS) + 1;
  const sums = new Map<number, number>();
  for (const row of rows) {
    if (row.provider !== "codex") continue;
    const day = dayOfSlot(row.slot);
    if (day < firstDay || day > lastDay) continue;
    const raw = rawTokens(row.tokens);
    if (raw === 0) continue;
    sums.set(day, (sums.get(day) ?? 0) + raw);
  }
  const days = new Map<string, number>();
  for (const [day, sum] of sums) {
    if (Number.isSafeInteger(sum) && days.size < CODEX_UTC_DAYS_MAX) days.set(dayName(day), sum);
  }
  return days;
}

export function analyze(input: AnalysisInput): Analysis {
  const { nowMs, zone, rows, samples, observations, collectState } = input;
  const today = todayPeriod(zone, nowMs);
  const month = monthPeriod(zone, nowMs);
  const weeks = perProvider((provider) => weekPeriod(samples, provider, nowMs));
  const todaySlots = slotRange(today);
  const monthSlots = slotRange(month);
  const weekSlots = perProvider((provider) => slotRange(weeks[provider]));
  const rollingWeek = currentWeek(null, nowMs);
  const rollingSlots = slotRange(rollingWeek);

  const modelOf = modelLookup();
  const bySubscription = perProvider(newSum);
  const byFamily = new Map<string, FamilyAcc>();
  // The calibration below reads all rows, as the tasks do.
  for (const row of oneGrokRows(rows, zone)) {
    const route = row.provider;
    const subscription = isSubscriptionRoute(route) ? route : null;
    const inToday = within(row.slot, todaySlots);
    const inWeek = within(row.slot, subscription === null ? rollingSlots : weekSlots[subscription]);
    const inMonth = within(row.slot, monthSlots);
    if (!inToday && !inWeek && !inMonth) continue;
    const { name, cost } = modelOf(route, row.model);
    let family = byFamily.get(name);
    if (family === undefined) {
      family = { firstRoute: route, routes: new Map() };
      byFamily.set(name, family);
    }
    let routeAcc = family.routes.get(route);
    if (routeAcc === undefined) {
      routeAcc = { columns: newAcc(), cost };
      family.routes.set(route, routeAcc);
    }
    if (inToday) addColumns(routeAcc.columns.today, row.tokens);
    if (inWeek) addColumns(routeAcc.columns.week, row.tokens);
    if (inMonth) addColumns(routeAcc.columns.month, row.tokens);
  }

  const models = [...byFamily].map(([name, family]) => modelUsage(name, family, bySubscription)).sort(compareModels);
  const subscriptions = transcriptIds.map((provider): SubscriptionUsage => {
    const week = weeks[provider];
    const inPeriod = samplesOfPeriod(samples, provider, week);
    const latest = latestOf(inPeriod, provider);
    const calibration =
      inPeriod.length === 0
        ? NOT_READY
        : calibrate({ provider, week, inPeriod, latest, sums: slotSums(rows, provider, week, modelOf), collectState });
    return {
      provider,
      week,
      tokens: summedPeriods(bySubscription[provider]),
      latest: {
        five_hour: lastSeenOrNull(pickLatestSample(samples, provider, "five_hour", nowMs), observations),
        week: lastSeenOrNull(pickLatestSample(samples, provider, "week", nowMs), observations),
      },
      forecast: latest === null ? null : forecastFrom(withStart(lastSeen(latest, observations), samples)),
      calibration,
    };
  });

  return { today, month, rollingWeek, subscriptions, models, codexUtcDays: codexRawByUtcDate(rows, nowMs) };
}

// ---------------------------------------------------------------------------
// Reading the data folder
// ---------------------------------------------------------------------------

// The store keeps rows from the horizon: seven days before the UTC month start.
// So the rows and samples of every period are in the UTC month before the
// current one and in the current one.
function horizonMonths(nowMs: number): readonly string[] {
  return [monthName(slotOf(horizonStartMs(nowMs))), monthName(slotOf(nowMs))];
}

export function loadBucketRows(
  dataDir: string,
  nowMs: number,
  deps: FsDeps = defaultDeps(),
): Result<readonly BucketRow[], StoreError> {
  const rows: BucketRow[] = [];
  for (const month of horizonMonths(nowMs)) {
    const loaded = loadBucketMonth(dataDir, month, deps);
    if (!loaded.ok) return loaded;
    for (const [key, columns] of loaded.value) {
      const parts = parseBucketKey(key);
      if (parts === null) continue;
      const [input, cacheWrite5m, cacheWrite1h, cacheRead, output] = columns;
      rows.push({
        slot: parts.slot,
        provider: parts.route,
        model: parts.model,
        folderKey: parts.folderKey,
        tokens: {
          input: input ?? 0,
          cacheWrite5m: cacheWrite5m ?? 0,
          cacheWrite1h: cacheWrite1h ?? 0,
          cacheRead: cacheRead ?? 0,
          output: output ?? 0,
        },
      });
    }
  }
  return ok(rows);
}

// `rows` are the bucket rows of `nowMs` from `loadBucketRows`, so that the caller
// reads them once. Unreadable quota samples read as none.
export function readAnalysis(
  dataDir: string,
  nowMs: number,
  zone: Zone,
  collectState: CollectState,
  rows: readonly BucketRow[],
  deps: FsDeps = defaultDeps(),
): Analysis {
  const samples = readQuotaSamples(dataDir, horizonMonths(nowMs), nowMs, deps);
  const observations = readObservations(dataDir, nowMs, deps);
  return analyze({ nowMs, zone, rows, samples, observations, collectState });
}
