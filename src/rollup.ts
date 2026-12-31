// The periods of the status output: the day rows of days.json added into days,
// weeks and months. Pure functions of the rows, the zone and the clock.
//
//   periods { week_start, days, weeks, months }   each list oldest first
//
// A row is {start, start_ms, end_ms, full, current, subs, models}. `start` is the
// first local day, `start_ms` and `end_ms` are the local midnights of the start
// and of the next period. A week or month is the sum of its days, so every total
// agrees with the days. The list starts at the first day with data and has no
// gap after it: a day with no tokens is a row of zeros.
//
// `full` is true when the store covers every day of the row. That needs all of:
//   - the row ended before the last collect, and the last collect read everything
//     (a row that ended after it, or a backlog of unread lines, may miss tokens);
//   - the row starts after the first day with data (its start may be cut by the
//     logs that are gone or by the day horizon), so the week and the month of
//     that day are not full, and neither is the current period;
//   - the row starts after the last day that a cut backfill may have left
//     incomplete (days.json keeps it).
//
// The lists share a byte budget, so that the whole output stays under the cap of
// its reader: the months first, then the weeks, then the days. A list drops its
// oldest rows when the budget is short.

import {
  DAYS_MAX_MODELS,
  ESTIMATE_SUFFIX,
  PERIODS_LONG_ROW_MODELS,
  PERIODS_MAX_DAYS,
  PERIODS_MAX_MONTHS,
  PERIODS_MAX_WEEKS,
  ROUTES,
  compareText,
  familyOf,
} from "./core.ts";
import { accountSum, isFreshAccount, type AccountUsage } from "./account-usage.ts";
import {
  type DayRows, type DayTotals, type LeftOut, type PromptCount, type PromptCounts, addPrompts, cutoffDateOf, localDateOf, monthStartDate, nextMonthStartDate, oneGrokCount, shiftDate, topModels, topPrompts, zeroColumns,
} from "./days.ts";
import type { DevinReason } from "./devin-pass.ts";
import { type Zone, localDayStart } from "./periods.ts";
import { type PriceRoute, costOf, costOfFamily, isPriceRoute, tokensFromColumns } from "./prices.ts";
import { type TokenColumnsJson, tokensJson } from "./status.ts";

// Index is the day of the week as JS counts it: 0 is Sunday.
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export type Weekday = (typeof WEEKDAYS)[number];

export function isWeekday(value: string): value is Weekday {
  return (WEEKDAYS as readonly string[]).includes(value);
}

// Locale weekInfo gives the first day as 1 (Monday) to 7 (Sunday). A runtime
// without it, or a locale it does not know, gives Sunday.
interface WeekInfoLocale {
  getWeekInfo?: () => { firstDay: number };
  weekInfo?: { firstDay: number };
}

export function firstWeekdayOf(locale: string): Weekday {
  try {
    const parsed = new Intl.Locale(locale) as Intl.Locale & WeekInfoLocale;
    const info = typeof parsed.getWeekInfo === "function" ? parsed.getWeekInfo() : parsed.weekInfo;
    const index = (info?.firstDay ?? 7) % WEEKDAYS.length;
    return WEEKDAYS[index] ?? "sun";
  } catch {
    return "sun";
  }
}

// The locale of this process, as ICU has it from the environment.
export function systemLocale(): string {
  return new Intl.DateTimeFormat().resolvedOptions().locale;
}

// ---------------------------------------------------------------------------
// The output shape
// ---------------------------------------------------------------------------

// `raw` has the same columns as the periods of `subscriptions`.
// `in` adds input and all cache columns. `out` is the output.
export interface TotalJson {
  readonly raw: TokenColumnsJson;
  readonly in: number;
  readonly out: number;
}

// Devin use. The token fields are null when prompts ran and none of them gave a
// number: 0 would say that they used nothing.
export interface DevinUseJson {
  readonly raw: TokenColumnsJson | null;
  readonly in: number | null;
  readonly out: number | null;
  readonly estimated: boolean;
  readonly prompts: number;
  readonly prompts_without_count: number;
  readonly prompts_by_model: Readonly<Record<string, number>>;
  readonly note: string | null;
}

// For prompts that an earlier build saved: not each of them has a count.
export const DEVIN_NOTE =
  "Devin gives no full token count. The numbers here can be missing, too low or an estimate.";
const DEVIN_UNCOUNTED_NOTE = "The Devin count can be too low.";
const DEVIN_REASON_NOTES: Readonly<Record<DevinReason, string>> = {
  format: "Devin's data has a form that Token Meter does not know.",
  unsafe: "A Devin file or folder is not safe to read.",
  unreadable: "Token Meter can not read all of Devin's data.",
  node_old: "Devin's database needs Node 22.15 or later (23.10 or later in line 23).",
  backlog: "collect has not read all Devin use yet.",
};

export const GROK_LEFT_OUT_NOTE = "For each day, the larger Grok count shows and the smaller one is left out.";
export const GROK_UNCOUNTED_NOTE = "The Grok count can be too low. In rare cases, it can be too high.";

// Grok use, and the tokens of the smaller counts that are in no sum.
export interface GrokUseJson extends TotalJson {
  readonly left_out: LeftOut;
  readonly note: string | null;
}

type InOut = readonly [input: number, output: number];

export interface PeriodModelJson extends TotalJson {
  readonly route: string;
  readonly routes: Readonly<Record<string, InOut>>;
}

export interface PeriodRowJson {
  readonly start: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly full: boolean;
  readonly current: boolean;
  readonly subs: {
    readonly claude: TotalJson;
    readonly codex: TotalJson & { readonly account: number | null };
    readonly devin?: DevinUseJson;
    readonly grok?: GrokUseJson;
    readonly total: TotalJson;
    readonly [route: string]: TotalJson | DevinUseJson | undefined;
  };
  readonly models: Readonly<Record<string, PeriodModelJson>>;
}

export interface PeriodsJson {
  readonly week_start: Weekday;
  readonly days: readonly PeriodRowJson[];
  readonly weeks: readonly PeriodRowJson[];
  readonly months: readonly PeriodRowJson[];
  // Rows within the count caps that did not fit the byte budget.
  readonly cut: { readonly days: number; readonly weeks: number; readonly months: number };
}

// ---------------------------------------------------------------------------
// Sums
// ---------------------------------------------------------------------------

type RouteSums = Map<string, number[]>;

interface FamilySum {
  readonly total: number[];
  readonly routes: RouteSums;
}

export interface Sum {
  readonly routes: RouteSums;
  readonly pricedRoutes: Map<string, number>;
  readonly models: Map<string, FamilySum>;
  // The Devin use holds an estimate, or can hold one.
  devinEstimated: boolean;
  // The Devin prompts by family name.
  readonly devinPrompts: PromptCounts;
  readonly grokLeftOut: { in: number; out: number };
}

export function newSum(): Sum {
  return {
    routes: new Map(), pricedRoutes: new Map(), models: new Map(), devinEstimated: false, devinPrompts: new Map(),
    grokLeftOut: { in: 0, out: 0 },
  };
}

export function addInto(target: number[], columns: readonly number[]): void {
  target.forEach((value, index) => {
    target[index] = value + (columns[index] ?? 0);
  });
}

function addRoute(routes: RouteSums, route: string, columns: readonly number[]): void {
  const into = routes.get(route) ?? zeroColumns();
  addInto(into, columns);
  routes.set(route, into);
}

const NO_COLUMNS: readonly number[] = [];
const DEVIN_PREFIX = "devin|";

// A day row at its cap of names can lose a Devin name. Then its use is above the
// sum of the names, and no one can tell if the lost use was an estimate.
function holdsDevinEstimate(day: DayTotals): boolean {
  const total = day.routes.get("devin");
  if (total === undefined) return false;
  const named = zeroColumns();
  for (const [key, columns] of day.models) {
    if (!key.startsWith(DEVIN_PREFIX)) continue;
    if (key.endsWith(ESTIMATE_SUFFIX)) return true;
    addInto(named, columns);
  }
  return total.some((count, index) => count > (named[index] ?? 0));
}

export function addDay(sum: Sum, day: DayTotals | undefined, routes?: ReadonlySet<string>): void {
  if (day === undefined) return;
  if (holdsDevinEstimate(day)) sum.devinEstimated = true;
  const priced = new Map<PriceRoute, RouteSums>();
  for (const [key, columns] of day.models) {
    const separator = key.indexOf("|");
    const route = key.slice(0, separator);
    if (routes !== undefined && !routes.has(route)) continue;
    const name = familyOf(route, key.slice(separator + 1));
    const family = sum.models.get(name) ?? { total: zeroColumns(), routes: new Map() };
    addInto(family.total, columns);
    addRoute(family.routes, route, columns);
    sum.models.set(name, family);
    if (isPriceRoute(route)) {
      const named = priced.get(route) ?? new Map();
      addRoute(named, name, columns);
      priced.set(route, named);
    }
  }
  // Check each split against its own day, not against the whole window.
  for (const [route, columns] of day.routes) {
    if (routes !== undefined && !routes.has(route)) continue;
    addRoute(sum.routes, route, columns);
    if (!isPriceRoute(route)) continue;
    const weight = costOf(route, columns, priced.get(route));
    sum.pricedRoutes.set(route, (sum.pricedRoutes.get(route) ?? 0) + weight);
  }
}

function ioOf(columns: readonly number[]): InOut {
  const [input = 0, cacheWrite5m = 0, cacheWrite1h = 0, cacheRead = 0, output = 0] = columns;
  return [input + cacheWrite5m + cacheWrite1h + cacheRead, output];
}

export function totalJson(columns: readonly number[], weight: number): TotalJson {
  const [input, output] = ioOf(columns);
  return { raw: tokensJson({ ...tokensFromColumns(columns), weighted: weight }), in: input, out: output };
}

// Route rows keep the full count even when retained model rows omit use.
export function totalOf(sum: Sum): TotalJson {
  const total = zeroColumns();
  let weight = 0;
  for (const [route, columns] of sum.routes) {
    addInto(total, columns);
    weight += sum.pricedRoutes.get(route) ?? costOf(route, columns);
  }
  return totalJson(total, weight);
}

const ROUTE_ORDER = new Map<string, number>(ROUTES.map((id, index) => [id, index]));

export function addDevinPrompts(sum: Sum, prompts: ReadonlyMap<string, PromptCount>): void {
  for (const [model, count] of prompts) addPrompts(sum.devinPrompts, familyOf("devin", model), count);
}

// `uncounted` says that the caller knows of use that is possibly not in the sum.
// `reason` says why Devin's own data is not all read now.
export function devinUseJson(
  { routes, devinEstimated, devinPrompts }: Sum, uncounted = false, reason: DevinReason | null = null,
): DevinUseJson {
  const columns = routes.get("devin") ?? NO_COLUMNS;
  const counts = totalJson(columns, costOf("devin", columns));
  const byModel = topPrompts(devinPrompts);
  let prompts = 0;
  let withoutCount = 0;
  for (const [, count] of byModel) {
    prompts += count.prompts;
    withoutCount += count.withoutCount;
  }
  const unknown = withoutCount > 0 && counts.in === 0 && counts.out === 0;
  return {
    ...(unknown ? { raw: null, in: null, out: null } : counts),
    estimated: devinEstimated, prompts, prompts_without_count: withoutCount,
    prompts_by_model: Object.fromEntries(byModel.map(([model, count]) => [model, count.prompts])),
    note: reason !== null ? DEVIN_REASON_NOTES[reason]
      : withoutCount > 0 || devinEstimated ? DEVIN_NOTE : uncounted ? DEVIN_UNCOUNTED_NOTE : null,
  };
}

export function addLeftOut(sum: Sum, { in: input, out }: LeftOut): void {
  sum.grokLeftOut.in += input;
  sum.grokLeftOut.out += out;
}

// `uncounted` says that the caller knows of use that is possibly not in the sum.
export function grokUseJson(counts: TotalJson, { grokLeftOut }: Sum, uncounted = false): GrokUseJson {
  const note = grokLeftOut.in > 0 || grokLeftOut.out > 0 ? GROK_LEFT_OUT_NOTE : uncounted ? GROK_UNCOUNTED_NOTE : null;
  return { ...counts, left_out: { ...grokLeftOut }, note };
}

export function familyWeight(name: string, family: FamilySum): number {
  let weight = 0;
  for (const [route, columns] of family.routes) weight += costOfFamily(route, name, columns);
  return weight;
}

function modelsOf(sum: Sum, limit: number): PeriodRowJson["models"] {
  const models = new Map<string, PeriodModelJson>();
  for (const [name, family] of topModels(sum.models, familyWeight, limit)) {
    const splits = new Map<string, InOut>();
    let route = "";
    let bestWeight = -1;
    let totalWeight = 0;
    for (const [id, counts] of family.routes) {
      splits.set(id, ioOf(counts));
      const weight = costOfFamily(id, name, counts);
      totalWeight += weight;
      const order = (ROUTE_ORDER.get(id) ?? ROUTES.length) - (ROUTE_ORDER.get(route) ?? ROUTES.length);
      if (weight > bestWeight || (weight === bestWeight && (order || compareText(id, route)) < 0)) {
        route = id;
        bestWeight = weight;
      }
    }
    models.set(name, { ...totalJson(family.total, totalWeight), route, routes: Object.fromEntries(splits) });
  }
  return Object.fromEntries(models);
}

function subsOf(sum: Sum, account: number | null): PeriodRowJson["subs"] {
  const { routes, pricedRoutes } = sum;
  const other = new Map<string, TotalJson>();
  for (const [id, columns] of routes) {
    if (id === "claude" || id === "codex" || id === "devin" || columns.every((value) => value === 0)) continue;
    // The route grammar excludes ':'. Keep the v1 aggregate at subs.total.
    other.set(id === "total" ? "route:total" : id, totalJson(columns, costOf(id, columns)));
  }
  const grok = other.get("grok");
  if (grok !== undefined) other.set("grok", grokUseJson(grok, sum));
  const devin = devinUseJson(sum);
  const priced = (id: PriceRoute): TotalJson => {
    const columns = routes.get(id) ?? NO_COLUMNS;
    return totalJson(columns, pricedRoutes.get(id) ?? costOf(id, columns));
  };
  const codex = { ...priced("codex"), account };
  return {
    claude: priced("claude"),
    codex,
    ...Object.fromEntries(other),
    ...(devin.prompts === 0 && devin.in === 0 && devin.out === 0 ? {} : { devin }),
    total: totalOf(sum),
  };
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

function weekStartDate(date: string, weekStart: Weekday): string {
  const day = new Date(Date.parse(`${date}T00:00:00Z`)).getUTCDay();
  const back = (day - WEEKDAYS.indexOf(weekStart) + WEEKDAYS.length) % WEEKDAYS.length;
  return shiftDate(date, -back);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface Clock {
  readonly zone: Zone;
  readonly nowMs: number;
  readonly account: AccountUsage | null;
  // A row is full only if it ended by this time: the end of the last collect, or
  // never when that collect left a backlog.
  readonly coveredUntilMs: number;
  // The first day with data.
  readonly first: string;
  // The last day that a cut backfill may have left incomplete, or null.
  readonly cutThrough: string | null;
  // The local midnight of each date that a row needs, found once.
  readonly starts: Map<string, number>;
}

function startOf(clock: Clock, date: string): number {
  let ms = clock.starts.get(date);
  if (ms === undefined) {
    ms = localDayStart(clock.zone, date);
    clock.starts.set(date, ms);
  }
  return ms;
}

function rowOf(clock: Clock, start: string, next: string, sum: Sum, modelLimit: number): PeriodRowJson {
  const startMs = startOf(clock, start);
  const endMs = startOf(clock, next);
  const account = clock.account === null ? null : accountSum(clock.account, start, next);
  const covered = start > clock.first && (clock.cutThrough === null || start > clock.cutThrough);
  return {
    start,
    start_ms: startMs,
    end_ms: endMs,
    full: covered && endMs <= clock.coveredUntilMs,
    current: startMs <= clock.nowMs && clock.nowMs < endMs,
    subs: subsOf(sum, account),
    models: modelsOf(sum, modelLimit),
  };
}

interface Fitted {
  readonly rows: readonly PeriodRowJson[];
  // The JSON text of the rows, with one byte for each separator.
  readonly bytes: number;
  readonly cut: number;
}

// The newest rows, as many as fit in `maxBytes` of JSON text.
function newestWithin(rows: readonly PeriodRowJson[], maxBytes: number): Fitted {
  let bytes = 0;
  let keep = rows.length;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    const size = row === undefined ? 0 : Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + size > maxBytes) break;
    bytes += size;
    keep = index;
  }
  return { rows: rows.slice(keep), bytes, cut: keep };
}

const EMPTY_LISTS = { days: [], weeks: [], months: [] } as const;
const ZERO_CUT = { days: 0, weeks: 0, months: 0 } as const;

// Day rows older than the day horizon, and rows dated more than two days after
// today (a clock or zone that moved), are left out.
export const FUTURE_SLACK_DAYS = 2;

export function datesInHorizon(rows: DayRows, zone: Zone, nowMs: number): { today: string; dates: string[] } {
  const today = localDateOf(zone, nowMs);
  const newest = shiftDate(today, FUTURE_SLACK_DAYS);
  const cutoff = cutoffDateOf(zone, nowMs);
  return { today, dates: rows.dates().filter((date) => date >= cutoff && date <= newest) };
}

// Reserve the JSON frame with the largest possible cut count in each list.
export const PERIODS_FRAME_BYTES = Buffer.byteLength(JSON.stringify({
  week_start: "sun", ...EMPTY_LISTS,
  cut: { days: PERIODS_MAX_DAYS, weeks: PERIODS_MAX_WEEKS, months: PERIODS_MAX_MONTHS },
}));

export interface PeriodsInput {
  readonly rows: DayRows;
  readonly zone: Zone;
  readonly nowMs: number;
  readonly weekStart: Weekday;
  // The last collect: when it ended, and whether it read every line.
  readonly collect: { readonly at: number; readonly complete: boolean };
  readonly account: AccountUsage | null;
  // The bytes that the periods may take as JSON text.
  readonly maxBytes: number;
}

export function periodsOf({ rows, zone, nowMs, weekStart, collect, account, maxBytes }: PeriodsInput): PeriodsJson {
  const { today, dates } = datesInHorizon(rows, zone, nowMs);
  const first = dates[0];
  const last = dates[dates.length - 1];
  if (first === undefined || last === undefined) return { week_start: weekStart, ...EMPTY_LISTS, cut: ZERO_CUT };

  const clock: Clock = {
    zone,
    nowMs,
    account: account !== null && isFreshAccount(account.at, nowMs) ? account : null,
    coveredUntilMs: collect.complete ? Math.min(collect.at, nowMs) : Number.NEGATIVE_INFINITY,
    first,
    cutThrough: rows.cutThrough,
    starts: new Map(),
  };
  const weeks = new Map<string, Sum>();
  const months = new Map<string, Sum>();
  const days: { readonly date: string; readonly sum: Sum }[] = [];
  const end = last > today ? last : today;
  // One pass over the days from the first to the last: every day, with its sums
  // added into its week and its month. The bound is the cap on day rows.
  for (let date = first, count = 0; date <= end && count < PERIODS_MAX_DAYS; date = shiftDate(date, 1), count += 1) {
    const stored = rows.get(date);
    const counted = stored === undefined ? undefined : oneGrokCount(stored);
    const addDate = (into: Sum): void => {
      if (counted !== undefined) {
        addLeftOut(into, counted.leftOut);
        addDay(into, counted.day);
      }
      addDevinPrompts(into, rows.promptsOn(date));
    };
    const sum = newSum();
    addDate(sum);
    days.push({ date, sum });
    for (const [map, key] of [
      [weeks, weekStartDate(date, weekStart)],
      [months, monthStartDate(date)],
    ] as const) {
      const into = map.get(key) ?? newSum();
      addDate(into);
      map.set(key, into);
    }
  }

  const dayRows = days.map(({ date, sum }) => rowOf(clock, date, shiftDate(date, 1), sum, DAYS_MAX_MODELS));
  const weekRows = [...weeks].map(([start, sum]) =>
    rowOf(clock, start, shiftDate(start, 7), sum, PERIODS_LONG_ROW_MODELS),
  );
  const monthRows = [...months].map(([start, sum]) =>
    rowOf(clock, start, nextMonthStartDate(start), sum, PERIODS_LONG_ROW_MODELS),
  );
  const room = Math.max(0, maxBytes - PERIODS_FRAME_BYTES);
  // Keep the newest day visible when the fixed status fields leave less room.
  const dayRoom = newestWithin(dayRows.slice(-1), room).bytes;
  const fitMonths = newestWithin(monthRows.slice(-PERIODS_MAX_MONTHS), room - dayRoom);
  const fitWeeks = newestWithin(weekRows.slice(-PERIODS_MAX_WEEKS), room - dayRoom - fitMonths.bytes);
  const fitDays = newestWithin(dayRows.slice(-PERIODS_MAX_DAYS), room - fitMonths.bytes - fitWeeks.bytes);
  return {
    week_start: weekStart, days: fitDays.rows, weeks: fitWeeks.rows, months: fitMonths.rows,
    cut: { days: fitDays.cut, weeks: fitWeeks.cut, months: fitMonths.cut },
  };
}
