// The per-day totals (days.json), kept next to the 15 minute rows.
//
//   days.json   { version, marks: { route: { cutThrough } }, days: { date: { routes, models } } }
//
// A mark ends the one-time backfill for a route. `cutThrough` is null when the
// backfill read all rows, or the last day that a limit may have left incomplete.
// A mark can also hold the times of its route (see RouteTimes). Older releases keep
// them, because they keep each field of a mark that they do not know.
//
// A day is a local calendar day in the zone of the collect process. A bucket
// belongs to the day that holds the start of its slot. `routes` holds the five
// raw columns per route. `models` holds the same columns per "route|model".
// A day with no tokens has no row. A row lives
// DAYS_HORIZON_DAYS days, then it is pruned.
//
// Inside the horizon of the 15 minute rows, a day row is the sum of its 15 minute
// rows: the store adds and removes the same columns in both. Older days come from
// the backfill (see Store.finishBackfill) and never change again.
//
// This module holds the data and its text form only. It imports nothing from the
// store (the store imports it) and nothing at run time from periods.ts.

import {
  DAYS_HORIZON_DAYS, DAYS_MAX_MODELS, type ReportedLimit, type RouteId, STORE_VERSION, SUBSCRIPTIONS, type ScanFlags, TOKEN_BUCKETS,
  compareText, isLimitRetry, sanitizeEpochMs, scanEnabled, scanIds, weighted,
} from "./core.ts";
import type { Zone } from "./periods.ts";

export const DAYS_FILE = "days.json";
export const TRANSCRIPT_READ_ROUTES = [...SUBSCRIPTIONS, "proxy"] as const;
const baseReadRoutes: ReadonlySet<RouteId> = new Set(TRANSCRIPT_READ_ROUTES);
const additionalScanRoutes = scanIds.filter((id) => !baseReadRoutes.has(id));
export const READ_ROUTES = [...TRANSCRIPT_READ_ROUTES, ...additionalScanRoutes] as const;

export function readRoutesFor(flags: ScanFlags): readonly (typeof READ_ROUTES)[number][] {
  return [...TRANSCRIPT_READ_ROUTES, ...additionalScanRoutes.filter((id) => scanEnabled(id, flags))];
}

const DAY_MS = 86_400_000;
const DATE_NAME = /^(\d{4})-(\d{2})-(\d{2})$/;
const BUCKET_COUNT = TOKEN_BUCKETS.length;

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

// "YYYY-MM-DD" of the local calendar day that holds the instant `ms`.
export function localDateOf(zone: Zone, ms: number): string {
  return new Date(ms + zone.offsetMs(ms)).toISOString().slice(0, 10);
}

// A date name that is a real calendar day. Calendar arithmetic is in UTC on
// purpose: a date name has no zone, so a day always has one successor.
export function isDateName(text: string): boolean {
  const match = DATE_NAME.exec(text);
  if (match === null) return false;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(ms).toISOString().slice(0, 10) === text;
}

export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function monthStartDate(date: string): string {
  return `${date.slice(0, 8)}01`;
}

// A month has 28 to 31 days, so 31 days after its first day is in the next month.
export function nextMonthStartDate(date: string): string {
  return monthStartDate(shiftDate(monthStartDate(date), 31));
}

// The oldest day that a day row may have at `nowMs`: the horizon holds
// DAYS_HORIZON_DAYS days, today included.
export function cutoffDateOf(zone: Zone, nowMs: number): string {
  return shiftDate(localDateOf(zone, nowMs), 1 - DAYS_HORIZON_DAYS);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export function zeroColumns(): number[] {
  return new Array<number>(BUCKET_COUNT).fill(0);
}

function isZeroColumns(columns: readonly number[]): boolean {
  return columns.every((value) => value === 0);
}

// A column stops at 0 when a removal is larger than what is there.
function addColumns(target: number[], tokens: readonly number[], sign: 1 | -1): void {
  for (let index = 0; index < BUCKET_COUNT; index += 1) {
    target[index] = Math.max(0, (target[index] ?? 0) + sign * (tokens[index] ?? 0));
  }
}

function weightedColumns(columns: readonly number[]): number {
  return weighted({
    input: columns[0] ?? 0,
    cacheWrite5m: columns[1] ?? 0,
    cacheWrite1h: columns[2] ?? 0,
    cacheRead: columns[3] ?? 0,
    output: columns[4] ?? 0,
  });
}

// The `limit` entries with the most weighted tokens, the larger first. Equal
// entries go in text order of their key, so the cut is the same on every run.
export function topModels<T extends readonly number[]>(
  entries: Iterable<readonly [string, T]>,
  limit: number = DAYS_MAX_MODELS,
): (readonly [string, T])[] {
  return [...entries]
    .sort((a, b) => weightedColumns(b[1]) - weightedColumns(a[1]) || compareText(a[0], b[0]))
    .slice(0, limit);
}

export interface DayTotals {
  readonly routes: Map<string, number[]>;
  // Key "route|model".
  readonly models: Map<string, number[]>;
}

export interface DayMark extends Readonly<Record<string, unknown>> {
  readonly cutThrough: string | null;
}

// What a mark can say about its route, apart from the counts. The file has them as
// `last_uncounted_at`, `cache_unknown_at`, `limit_at` and `limit_retry_at`, in epoch
// milliseconds or null.
export interface RouteTimes {
  // The last time for which the use is possibly not in full in the sums.
  readonly uncountedAt: number | null;
  // The last prompt in the sums whose record does not give its cache reads for sure.
  readonly cacheUnknownAt: number | null;
  readonly limit: ReportedLimit | null;
}

export const NO_ROUTE_TIMES: RouteTimes = { uncountedAt: null, cacheUnknownAt: null, limit: null };

function checkedTime(value: unknown, nowMs: number): number | null {
  const time = sanitizeEpochMs(value, nowMs);
  return time.ok ? time.value : null;
}

// Each time stands alone: one that is not valid reads as absent.
function checkedTimes(
  { uncountedAt, cacheUnknownAt, limitAt, retryAt }: Readonly<Record<"uncountedAt" | "cacheUnknownAt" | "limitAt" | "retryAt", unknown>>,
  nowMs: number,
): RouteTimes {
  const at = checkedTime(limitAt, nowMs);
  return {
    uncountedAt: checkedTime(uncountedAt, nowMs),
    cacheUnknownAt: checkedTime(cacheUnknownAt, nowMs),
    limit: at === null ? null : { at, retryAt: isLimitRetry(at, retryAt) ? retryAt : null },
  };
}

// The newer limit brings its own retry time. For equal limits, the later retry time wins.
function newerLimit(a: ReportedLimit | null, b: ReportedLimit | null): ReportedLimit | null {
  if (a === null || b === null) return a ?? b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return (a.retryAt ?? 0) >= (b.retryAt ?? 0) ? a : b;
}

function laterTime(a: number | null, b: number | null): number | null {
  return a === null || b === null ? a ?? b : Math.max(a, b);
}

export function mergeTimes(a: RouteTimes, b: RouteTimes): RouteTimes {
  return {
    uncountedAt: laterTime(a.uncountedAt, b.uncountedAt),
    cacheUnknownAt: laterTime(a.cacheUnknownAt, b.cacheUnknownAt),
    limit: newerLimit(a.limit, b.limit),
  };
}

export class DayRows {
  readonly #days = new Map<string, DayTotals>();
  readonly #fromFile = new WeakSet<DayTotals>();
  readonly #marks: Map<string, DayMark>;
  #dirty = false;

  // A v1 backfill mark covers both subscription routes.
  constructor(marks: ReadonlyMap<string, DayMark> | boolean = false, cutThrough: string | null = null) {
    this.#marks = new Map(typeof marks === "boolean" ? undefined : marks);
    if (marks === true) {
      for (const route of SUBSCRIPTIONS) this.#marks.set(route, { cutThrough });
    }
  }

  // The last date that any backfill may have left incomplete.
  get cutThrough(): string | null {
    let latest: string | null = null;
    for (const { cutThrough } of this.#marks.values()) {
      if (cutThrough !== null && (latest === null || cutThrough > latest)) latest = cutThrough;
    }
    return latest;
  }

  get dirty(): boolean {
    return this.#dirty;
  }

  hasMark(route: string): boolean {
    return this.#marks.has(route);
  }

  markBackfilled(route: (typeof READ_ROUTES)[number], cutThrough: string | null): void {
    if (this.hasMark(route)) return;
    this.#marks.set(route, { cutThrough });
    this.#dirty = true;
  }

  timesOf(route: string, nowMs: number): RouteTimes {
    const mark = this.#marks.get(route);
    if (mark === undefined) return NO_ROUTE_TIMES;
    const own = (field: string): unknown => (Object.hasOwn(mark, field) ? mark[field] : undefined);
    return checkedTimes({
      uncountedAt: own("last_uncounted_at"), cacheUnknownAt: own("cache_unknown_at"),
      limitAt: own("limit_at"), retryAt: own("limit_retry_at"),
    }, nowMs);
  }

  // Adds new times to the mark of a route. False when the route has no mark to hold them.
  addTimes(route: string, times: RouteTimes, nowMs: number): boolean {
    const mark = this.#marks.get(route);
    if (mark === undefined) return false;
    const saved = this.timesOf(route, nowMs);
    const added = checkedTimes({ ...times, limitAt: times.limit?.at, retryAt: times.limit?.retryAt }, nowMs);
    const { uncountedAt, cacheUnknownAt, limit } = mergeTimes(saved, added);
    if (uncountedAt === saved.uncountedAt && cacheUnknownAt === saved.cacheUnknownAt &&
        limit?.at === saved.limit?.at && limit?.retryAt === saved.limit?.retryAt) return true;
    this.#marks.set(route, {
      ...mark, last_uncounted_at: uncountedAt, cache_unknown_at: cacheUnknownAt,
      limit_at: limit?.at ?? null, limit_retry_at: limit?.retryAt ?? null,
    });
    this.#dirty = true;
    return true;
  }

  // The dates with a row, the oldest first.
  dates(): string[] {
    return [...this.#days.keys()].sort(compareText);
  }

  get(date: string): DayTotals | undefined {
    return this.#days.get(date);
  }

  // Puts a row read from the file. It does not mark the rows as changed.
  load(date: string, row: DayTotals): void {
    this.#fromFile.add(row);
    this.#days.set(date, row);
  }

  // Adds (+1) or removes (-1) five columns of one model on one day.
  add(date: string, route: string, model: string, tokens: readonly number[], sign: 1 | -1): void {
    let day = this.#days.get(date);
    if (day === undefined) {
      if (sign < 0) return;
      day = { routes: new Map(), models: new Map() };
      this.#days.set(date, day);
    }
    const total = day.routes.get(route) ?? zeroColumns();
    addColumns(total, tokens, sign);
    if (isZeroColumns(total)) {
      day.routes.delete(route);
      for (const name of READ_ROUTES) {
        const columns = day.routes.get(name);
        if (columns !== undefined && isZeroColumns(columns)) day.routes.delete(name);
      }
    } else {
      day.routes.set(route, total);
    }
    const key = `${route}|${model}`;
    let row = day.models.get(key);
    if (row === undefined && sign > 0) {
      row = zeroColumns();
      day.models.set(key, row);
    }
    if (row !== undefined) {
      addColumns(row, tokens, sign);
      if (isZeroColumns(row)) day.models.delete(key);
    }
    if (day.routes.size === 0 && day.models.size === 0) this.#days.delete(date);
    this.#dirty = true;
  }

  // Drops the days before `cutoffDate`.
  prune(cutoffDate: string): void {
    for (const date of [...this.#days.keys()]) {
      if (date < cutoffDate) {
        this.#days.delete(date);
        this.#dirty = true;
      }
    }
  }

  // The file body. A day keeps at most DAYS_MAX_MODELS models. Dates and model
  // keys are in text order.
  toJson(readRoutes: readonly string[] = TRANSCRIPT_READ_ROUTES): unknown {
    const days: Record<string, unknown> = {};
    for (const date of this.dates()) {
      const day = this.#days.get(date);
      if (day === undefined) continue;
      const read: [string, number[]][] = [];
      const unread: [string, number[]][] = [];
      for (const entry of day.models) {
        const route = entry[0].slice(0, entry[0].indexOf("|"));
        // Keep unread names from a saved day. A rebuilt day ranks all its bucket names together.
        if (this.#fromFile.has(day) && !readRoutes.includes(route)) unread.push(entry);
        else read.push(entry);
      }
      const kept = [...unread, ...topModels(read, DAYS_MAX_MODELS - unread.length)];
      const models = Object.fromEntries(kept.sort((a, b) => compareText(a[0], b[0])));
      days[date] = { routes: Object.fromEntries(day.routes), models };
    }
    return { version: STORE_VERSION, marks: Object.fromEntries(this.#marks), days };
  }
}
