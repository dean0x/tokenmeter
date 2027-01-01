// The per-day totals (days.json), kept next to the 15 minute rows.
//
//   days.json   { version, marks: { route: { cutThrough } }, days: { date: { routes, models } } }
//
// A mark ends the one-time backfill for a route. `cutThrough` is null when the
// backfill read all rows, or the last day that a limit may have left incomplete.
// A mark can also hold the times of its route (see RouteTimes). Older releases keep
// them, because they keep each field of a mark that they do not know. The Devin mark
// also holds `prompts`, the prompts of each day by model (see PromptCount). A rebuilt
// one has `logs_unread_before`: an older release then reads its logs from before then.
// The Grok mark holds `taken_before` when its backfill took old turns: all from
// before that time. The Devin mark also holds `native`, the state of the reads of
// Devin's own database (devin-pass.ts checks it).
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
  DAYS_HORIZON_DAYS, DAYS_MAX_MODELS, PROMPT_MODELS_MAX, STORE_VERSION, SUBSCRIPTIONS, TOKEN_BUCKETS,
  asRow, compareText, familyOf, isLogGrok, isPlainModel, sanitizeEpochMs, scanIds,
} from "./core.ts";
import type { Zone } from "./periods.ts";
import { costOfFamily } from "./prices.ts";

export const DAYS_FILE = "days.json";
export const TRANSCRIPT_READ_ROUTES = [...SUBSCRIPTIONS, "proxy"] as const;
const baseReadRoutes: ReadonlySet<string> = new Set(TRANSCRIPT_READ_ROUTES);
const additionalScanRoutes = scanIds.filter((id) => !baseReadRoutes.has(id));
export const READ_ROUTES = [...TRANSCRIPT_READ_ROUTES, ...additionalScanRoutes] as const;
// The routes that get new use. Devin is apart: the backfill never reads it.
export const WRITTEN_ROUTES = [...READ_ROUTES, "devin"] as const;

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

function modelWeight(key: string, columns: readonly number[]): number {
  const separator = key.indexOf("|");
  const route = key.slice(0, separator);
  return costOfFamily(route, familyOf(route, key.slice(separator + 1)), columns);
}

// The `limit` entries with the most weighted tokens, the larger first. Equal
// entries go in text order of their key, so the cut is the same on every run.
export function topModels<T>(
  entries: Iterable<readonly [string, T]>,
  weightOf: (key: string, value: T) => number,
  limit: number,
): (readonly [string, T])[] {
  return [...entries]
    .map((entry) => ({ entry, weight: weightOf(...entry) }))
    .sort((a, b) => b.weight - a.weight || compareText(a.entry[0], b.entry[0]))
    .slice(0, limit)
    .map(({ entry }) => entry);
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
// `last_uncounted_at` and `cache_unknown_at`, in epoch milliseconds or null.
export interface RouteTimes {
  // The last time for which the use is possibly not in full in the sums.
  readonly uncountedAt: number | null;
  // The last prompt in the sums whose record does not give its cache reads for sure.
  readonly cacheUnknownAt: number | null;
}

export const NO_ROUTE_TIMES: RouteTimes = { uncountedAt: null, cacheUnknownAt: null };

// Each time stands alone: one that is not valid reads as absent.
function checkedTime(value: unknown, nowMs: number): number | null {
  const time = sanitizeEpochMs(value, nowMs);
  return time.ok ? time.value : null;
}

// The prompts of one Devin model. The file has them as [prompts, withoutCount], by
// date and model, because a prompt can have no tokens that a day row can hold.
export interface PromptCount {
  readonly prompts: number;
  // The prompts with no count from Devin in the sums: none at all, or an estimate.
  readonly withoutCount: number;
}

export type PromptCounts = Map<string, PromptCount>;

const PROMPT_ROUTE = "devin";
const LOGS_UNREAD = "logs_unread_before";
const TAKEN_BEFORE = "taken_before";
const NO_PROMPTS: ReadonlyMap<string, PromptCount> = new Map();

export function addPrompts(target: PromptCounts, model: string, { prompts, withoutCount }: PromptCount): void {
  const saved = target.get(model);
  target.set(model, { prompts: (saved?.prompts ?? 0) + prompts, withoutCount: (saved?.withoutCount ?? 0) + withoutCount });
}

// A saved day keeps its first names. The last name of a full day is "other".
function addDayPrompts(day: PromptCounts, model: string, count: PromptCount): void {
  addPrompts(day, day.has(model) || day.size < PROMPT_MODELS_MAX - 1 ? model : "other", count);
}

// The names with the most prompts first. Past the cap, the names with the fewest go into "other".
export function topPrompts(counts: PromptCounts): (readonly [string, PromptCount])[] {
  const ranked = (from: PromptCounts) => [...from].sort(([a, x], [b, y]) => y.prompts - x.prompts || compareText(a, b));
  if (counts.size <= PROMPT_MODELS_MAX) return ranked(counts);
  const named = ranked(counts).filter(([model]) => model !== "other");
  const kept: PromptCounts = new Map(named.slice(0, PROMPT_MODELS_MAX - 1));
  for (const [, count] of [...named.slice(PROMPT_MODELS_MAX - 1), ["other", counts.get("other") ?? { prompts: 0, withoutCount: 0 }] as const]) {
    addPrompts(kept, "other", count);
  }
  return ranked(kept);
}

function checkedPrompts(value: unknown): PromptCount | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [prompts, withoutCount] = value as unknown[];
  if (!Number.isSafeInteger(prompts) || !Number.isSafeInteger(withoutCount)) return null;
  const count = { prompts: Number(prompts), withoutCount: Number(withoutCount) };
  return count.prompts > 0 && count.withoutCount >= 0 && count.withoutCount <= count.prompts ? count : null;
}

// As for the times, each count stands alone: one that is not valid reads as absent.
function promptsOfMark(mark: DayMark | undefined): Map<string, PromptCounts> {
  const out = new Map<string, PromptCounts>();
  const dates = mark !== undefined && Object.hasOwn(mark, "prompts") ? asRow(mark["prompts"]) : null;
  for (const [date, value] of Object.entries(dates ?? {})) {
    if (!isDateName(date)) continue;
    const counts: PromptCounts = new Map();
    for (const [model, saved] of Object.entries(asRow(value) ?? {})) {
      const count = isPlainModel(model) ? checkedPrompts(saved) : null;
      if (count !== null) addDayPrompts(counts, model, count);
    }
    if (counts.size > 0) out.set(date, counts);
  }
  return out;
}

// The Grok tokens that the sums of a day leave out.
export interface LeftOut {
  readonly in: number;
  readonly out: number;
}

export interface OneGrok {
  // The day with one Grok count, on the route "grok".
  readonly day: DayTotals;
  // The count of the Claude log is the larger one.
  readonly logWins: boolean;
  readonly leftOut: LeftOut;
}

const NOTHING_LEFT_OUT: LeftOut = { in: 0, out: 0 };

function inOutOf([input = 0, cacheWrite5m = 0, cacheWrite1h = 0, cacheRead = 0, output = 0]: readonly number[]): LeftOut {
  return { in: input + cacheWrite5m + cacheWrite1h + cacheRead, out: output };
}

// Grok Build saves its own use, and the Claude log can hold the same runs through a
// proxy. The two share no ID, so the larger count of the day is the Grok count and
// the other one is in no sum. A tie keeps the own count. The stored day does not change.
export function oneGrokCount(day: DayTotals): OneGrok {
  const logged = [...day.models].flatMap(([key, columns]) => {
    const route = key.slice(0, key.indexOf("|"));
    const model = key.slice(route.length + 1);
    return isLogGrok(route, model) ? [{ key, route, model, columns }] : [];
  });
  if (logged.length === 0) return { day, logWins: false, leftOut: NOTHING_LEFT_OUT };
  const log = zeroColumns();
  for (const { columns } of logged) log.forEach((value, index) => { log[index] = value + (columns[index] ?? 0); });
  const own = inOutOf(day.routes.get("grok") ?? []);
  const used = inOutOf(log);
  const logWins = used.in + used.out > own.in + own.out;
  const routes = new Map(day.routes);
  const models = new Map(day.models);
  for (const { key, route, columns } of logged) {
    models.delete(key);
    const rest = (routes.get(route) ?? zeroColumns()).map((value, index) => Math.max(0, value - (columns[index] ?? 0)));
    if (rest.every((value) => value === 0)) routes.delete(route);
    else routes.set(route, rest);
  }
  if (logWins) {
    for (const key of models.keys()) if (key.startsWith("grok|")) models.delete(key);
    for (const { model, columns } of logged) {
      const held = models.get(`grok|${model}`) ?? zeroColumns();
      models.set(`grok|${model}`, held.map((value, index) => value + (columns[index] ?? 0)));
    }
    routes.set("grok", log);
  }
  return { day: { routes, models }, logWins, leftOut: logWins ? own : used };
}

export class DayRows {
  readonly #days = new Map<string, DayTotals>();
  readonly #prompts: Map<string, PromptCounts>;
  readonly #fromFile = new WeakSet<DayTotals>();
  readonly #marks: Map<string, DayMark>;
  #dirty = false;

  // A v1 backfill mark covers both subscription routes.
  constructor(marks: ReadonlyMap<string, DayMark> | boolean = false, cutThrough: string | null = null) {
    this.#marks = new Map(typeof marks === "boolean" ? undefined : marks);
    if (marks === true) {
      for (const route of SUBSCRIPTIONS) this.#marks.set(route, { cutThrough });
    }
    this.#prompts = promptsOfMark(this.#marks.get(PROMPT_ROUTE));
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

  // A saved mark does not change. `logsUnreadBefore` is for a rebuilt Devin mark,
  // and `takenBefore` for the Grok mark.
  markBackfilled(
    route: (typeof READ_ROUTES)[number] | typeof PROMPT_ROUTE, cutThrough: string | null,
    logsUnreadBefore: number | null = null, takenBefore: number | null = null,
  ): void {
    if (this.#marks.has(route)) return;
    this.#marks.set(route, {
      cutThrough,
      ...(logsUnreadBefore === null ? {} : { [LOGS_UNREAD]: logsUnreadBefore }),
      ...(takenBefore === null ? {} : { [TAKEN_BEFORE]: takenBefore }),
    });
    this.#dirty = true;
  }

  // The time before which the backfill of a route took its use, or null.
  takenBeforeOf(route: string, nowMs: number): number | null {
    const mark = this.#marks.get(route);
    return mark !== undefined && Object.hasOwn(mark, TAKEN_BEFORE) ? checkedTime(mark[TAKEN_BEFORE], nowMs) : null;
  }

  timesOf(route: string, nowMs: number): RouteTimes {
    const mark = this.#marks.get(route);
    if (mark === undefined) return NO_ROUTE_TIMES;
    const own = (field: string): number | null => (Object.hasOwn(mark, field) ? checkedTime(mark[field], nowMs) : null);
    return { uncountedAt: own("last_uncounted_at"), cacheUnknownAt: own("cache_unknown_at") };
  }

  // Moves the sign of a route up to `at`. A route with no mark has no use to sign.
  noteUncounted(route: string, at: number, nowMs: number): void {
    const mark = this.#marks.get(route);
    const time = checkedTime(at, nowMs);
    const saved = this.timesOf(route, nowMs).uncountedAt;
    if (mark === undefined || time === null || (saved !== null && saved >= time)) return;
    this.#marks.set(route, { ...mark, last_uncounted_at: time });
    this.#dirty = true;
  }

  // A field of a mark that its owner checks when it reads it.
  field(route: string, name: string): unknown {
    const mark = this.#marks.get(route);
    return mark !== undefined && Object.hasOwn(mark, name) ? mark[name] : undefined;
  }

  // A route with no mark keeps no field. The same value again changes nothing.
  setField(route: string, name: string, value: unknown): void {
    const mark = this.#marks.get(route);
    if (mark === undefined || JSON.stringify(this.field(route, name)) === JSON.stringify(value)) return;
    this.#marks.set(route, { ...mark, [name]: value });
    this.#dirty = true;
  }

  // The use of a route up to `date` can be incomplete. A later date stays.
  raiseCutThrough(route: string, date: string): void {
    const mark = this.#marks.get(route);
    if (mark === undefined || (mark.cutThrough !== null && mark.cutThrough >= date)) return;
    this.#marks.set(route, { ...mark, cutThrough: date });
    this.#dirty = true;
  }

  // The Devin prompts of a day by model.
  promptsOn(date: string): ReadonlyMap<string, PromptCount> {
    return this.#prompts.get(date) ?? NO_PROMPTS;
  }

  addPrompt(date: string, model: string, counted: boolean): void {
    const counts = this.#prompts.get(date) ?? new Map<string, PromptCount>();
    addDayPrompts(counts, model, { prompts: 1, withoutCount: counted ? 0 : 1 });
    this.#prompts.set(date, counts);
    this.#dirty = true;
  }

  // The dates with a row or a prompt, the oldest first.
  dates(): string[] {
    return [...new Set([...this.#days.keys(), ...this.#prompts.keys()])].sort(compareText);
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
    for (const date of this.dates()) {
      if (date < cutoffDate) {
        this.#days.delete(date);
        this.#prompts.delete(date);
        this.#dirty = true;
      }
    }
  }

  #marksJson(): Readonly<Record<string, DayMark>> {
    const marks = Object.fromEntries(this.#marks);
    const mark = this.#marks.get(PROMPT_ROUTE);
    if (mark === undefined || (this.#prompts.size === 0 && !Object.hasOwn(mark, "prompts"))) return marks;
    const prompts = Object.fromEntries([...this.#prompts].sort(([a], [b]) => compareText(a, b)).map(([date, counts]) =>
      [date, Object.fromEntries([...counts].map(([model, count]) => [model, [count.prompts, count.withoutCount]]))]));
    return { ...marks, [PROMPT_ROUTE]: { ...mark, prompts } };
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
      const kept = [...unread, ...topModels(read, modelWeight, DAYS_MAX_MODELS - unread.length)];
      const models = Object.fromEntries(kept.sort((a, b) => compareText(a[0], b[0])));
      days[date] = { routes: Object.fromEntries(day.routes), models };
    }
    return { version: STORE_VERSION, marks: this.#marksJson(), days };
  }
}
