import "./isolate.ts";

// Tests for the periods of the status output: the day rows added into days,
// weeks and months. The zone is injected, so no test changes the TZ of the test
// process.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  DAYS_HORIZON_DAYS,
  DAYS_MAX_MODELS,
  FEATURE_NAME_MAX,
  MODEL_NAME_MAX,
  PERIODS_LONG_ROW_MODELS,
  PERIODS_MAX_MONTHS,
  PERIODS_MAX_WEEKS,
  ROUTES,
  type Result,
  SNAPSHOT_MAX_MODELS,
  STATUS_OUTPUT_MAX_BYTES,
  SYNC_MAX_OPEN_ITEMS,
  asRow,
  parseJson,
  PROMPT_MODELS_MAX,
} from "../src/core.ts";
import { analyze } from "../src/analysis.ts";
import { ACCOUNT_DAY_TOKENS_MAX, ACCOUNT_KEEP_DAYS, ACCOUNT_MAX_AGE_MS, ACCOUNT_USAGE_FILE, ACCOUNT_USAGE_VERSION, type AccountFile, type AccountUsage } from "../src/account-usage.ts";
import { type CliIo, runCli } from "../src/cli.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { DAYS_FILE, DayRows, cutoffDateOf, shiftDate } from "../src/days.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { type Zone, zoneNamed } from "../src/periods.ts";
import { tokensFromColumns } from "../src/prices.ts";
import { rollingOf } from "../src/rolling.ts";
import { DEVIN_NOTE, GROK_LEFT_OUT_NOTE, type PeriodRowJson, type PeriodsInput, type PeriodsJson, type Weekday, firstWeekdayOf, periodsOf } from "../src/rollup.ts";
import { GUIDE_SIZE } from "../src/estimator.ts";
import type { ProviderEstimate } from "../src/provider-estimates.ts";
import { STATUS_FILE, type EstimateJson, type ModelJson, readSnapshot, writeSnapshot } from "../src/status.ts";
import { FILE_CAPS, slotOf } from "../src/store.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const HOUR_MS = 3_600_000;
const KIB = 1024;

function must<T, E>(result: Result<T, E>): T {
  if (!result.ok) assert.fail(`expected an ok result, got ${JSON.stringify(result.error)}`);
  return result.value;
}

const NEW_YORK: Zone = must(zoneNamed("America/New_York"));
const HAVANA: Zone = must(zoneNamed("America/Havana"));
const UTC: Zone = { offsetMs: () => 0 };

// Wednesday 2026-11-11 12:00 in New York. New York left summer time on Nov 1,
// so the week of Sunday Nov 1 has 169 hours.
const NOW = Date.parse("2026-11-11T17:00:00Z");

type Entry = readonly [date: string, route: string, model: string, columns: readonly number[]];

function rowsOf(entries: readonly Entry[], cutThrough: string | null = null): DayRows {
  const rows = new DayRows(true, cutThrough);
  for (const [date, route, model, columns] of entries) rows.add(date, route, model, columns, 1);
  return rows;
}

// A collect that ended at `nowMs` and read everything, and room for the whole output.
function inputOf(rows: DayRows, patch: Partial<PeriodsInput> = {}): PeriodsInput {
  const nowMs = patch.nowMs ?? NOW;
  return {
    rows,
    zone: NEW_YORK,
    nowMs,
    weekStart: "sun",
    collect: { at: nowMs, complete: true },
    account: null,
    maxBytes: STATUS_OUTPUT_MAX_BYTES,
    ...patch,
  };
}

// One claude entry a day, with `output` set so that every sum tells its days.
const BASE: readonly Entry[] = [
  ["2026-10-31", "claude", "m-a", [1, 0, 0, 0, 10]],
  ["2026-11-01", "claude", "m-a", [2, 0, 0, 0, 20]],
  ["2026-11-01", "codex", "m-c", [4, 3, 0, 2, 1]],
  ["2026-11-02", "claude", "m-a", [0, 0, 0, 0, 40]],
  ["2026-11-08", "claude", "m-a", [0, 0, 0, 0, 80]],
  ["2026-11-09", "claude", "m-a", [0, 0, 0, 0, 160]],
  ["2026-11-11", "claude", "m-b", [0, 0, 0, 0, 320]],
];

function periods(weekStart: Weekday, entries: readonly Entry[] = BASE, zone: Zone = NEW_YORK, nowMs: number = NOW): PeriodsJson {
  return periodsOf(inputOf(rowsOf(entries), { weekStart, zone, nowMs }));
}

function starts(rows: readonly PeriodRowJson[]): string[] {
  return rows.map((row) => row.start);
}

function claudeOut(rows: readonly PeriodRowJson[]): number[] {
  return rows.map((row) => row.subs.claude.out);
}

// Every list is in order and has no hole: a row ends where the next one starts.
function assertContiguous(rows: readonly PeriodRowJson[]): void {
  rows.forEach((row, index) => {
    const next = rows[index + 1];
    if (next !== undefined) assert.equal(row.end_ms, next.start_ms, `${row.start} ends where ${next.start} starts`);
  });
}

// A week or month holds the totals of the days inside it.
function assertSumsOfDays(days: readonly PeriodRowJson[], group: readonly PeriodRowJson[]): void {
  for (const row of group) {
    const inside = days.filter((day) => day.start_ms >= row.start_ms && day.start_ms < row.end_ms);
    for (const sub of ["claude", "codex", "total"] as const) {
      const add = (pick: (day: PeriodRowJson) => number): number => inside.reduce((sum, day) => sum + pick(day), 0);
      assert.equal(row.subs[sub].in, add((day) => day.subs[sub].in), `${row.start} ${sub} in`);
      assert.equal(row.subs[sub].out, add((day) => day.subs[sub].out), `${row.start} ${sub} out`);
      assert.equal(row.subs[sub].raw.weighted, add((day) => day.subs[sub].raw.weighted), `${row.start} ${sub} weighted`);
    }
  }
}

test("TP-22: week and month totals keep day rows at a UTC month start", () => {
  const entries: readonly Entry[] = [
    ["2026-10-30", "claude", "m-a", [1, 0, 0, 0, 7]],
    ["2026-11-30", "claude", "m-a", [1, 0, 0, 0, 11]],
  ];
  const before = periods("mon", entries, UTC, Date.parse("2026-11-30T23:59:50Z"));
  const after = periods("mon", entries, UTC, Date.parse("2026-12-01T00:01:00Z"));
  const sums = (rows: readonly PeriodRowJson[]) => rows.map(({ start, subs, models }) => ({ start, subs, models }));

  assert.deepEqual(claudeOut(before.months), [7, 11]);
  assert.deepEqual(sums(after.months.slice(0, -1)), sums(before.months));
  assert.deepEqual(sums(after.weeks), sums(before.weeks));
});

test("account sums use date names for days, weeks and months, even across the DST change", () => {
  const account: AccountUsage = { at: NOW, rows: [["2026-11-01", 13], ["2026-11-08", 37]] };
  const input = inputOf(rowsOf(BASE));
  const baseline = periodsOf(input);
  const result = periodsOf({ ...input, account });
  const expect = (rows: readonly PeriodRowJson[], sums: readonly (number | null)[]) => rows.map((row, index) => ({
    ...row, subs: { ...row.subs, codex: { ...row.subs.codex, account: sums[index] ?? null } },
  }));
  assert.deepEqual(result, {
    ...baseline,
    days: expect(baseline.days, [null, 13, 0, 0, 0, 0, 0, 0, 37]),
    weeks: expect(baseline.weeks, [null, 13, 37]),
    months: expect(baseline.months, [null, 50]),
  });
});

test("absent or stale account data leaves account null on every row", () => {
  const stale: AccountUsage = { at: NOW - ACCOUNT_MAX_AGE_MS, rows: [["2026-11-01", 13]] };
  for (const account of [null, stale]) {
    const { days, weeks, months } = periodsOf(inputOf(rowsOf(BASE), { account }));
    for (const row of [...days, ...weeks, ...months]) assert.equal(row.subs.codex.account, null, row.start);
  }
});

// ---------------------------------------------------------------------------
// Days
// ---------------------------------------------------------------------------

test("days run from the first day with data to today with no hole, and a day with no tokens is a row of zeros", () => {
  const { days } = periods("sun");
  assert.equal(days.length, 12);
  assert.equal(days[0]?.start, "2026-10-31");
  assert.equal(days[11]?.start, "2026-11-11");
  assertContiguous(days);
  const quiet = days.find((day) => day.start === "2026-11-04");
  assert.ok(quiet !== undefined);
  assert.deepEqual(quiet.subs.claude, { raw: { input: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0, output: 0, weighted: 0 }, in: 0, out: 0 });
  assert.deepEqual(quiet.models, {});
  assert.equal(quiet.full, true);
});

test("a day is from one local midnight to the next: the clock change day has 25 hours", () => {
  const { days } = periods("sun");
  const change = days.find((day) => day.start === "2026-11-01");
  assert.equal(change?.start_ms, Date.parse("2026-11-01T04:00:00Z"));
  assert.equal(change?.end_ms, Date.parse("2026-11-02T05:00:00Z"));
  assert.equal((change?.end_ms ?? 0) - (change?.start_ms ?? 0), 25 * HOUR_MS);
});

test("a day with the midnight skipped by a clock change starts at the jump", () => {
  // Havana moves its clocks from 00:00 to 01:00 on 2026-03-08.
  const entries: readonly Entry[] = [
    ["2026-03-07", "claude", "m", [0, 0, 0, 0, 1]],
    ["2026-03-08", "claude", "m", [0, 0, 0, 0, 2]],
    ["2026-03-09", "claude", "m", [0, 0, 0, 0, 3]],
  ];
  const { days } = periods("sun", entries, HAVANA, Date.parse("2026-03-10T17:00:00Z"));
  const jump = days.find((day) => day.start === "2026-03-08");
  assert.equal(jump?.start_ms, Date.parse("2026-03-08T05:00:00Z"));
  assert.equal(jump?.end_ms, Date.parse("2026-03-09T04:00:00Z"));
  assertContiguous(days);
});

test("the first day with data is not full, today is not full and current, every day between is full", () => {
  const { days } = periods("sun");
  assert.deepEqual(days.map((day) => day.full), [false, ...Array<boolean>(10).fill(true), false]);
  assert.deepEqual(days.map((day) => day.current), [...Array<boolean>(11).fill(false), true]);
});

test("in is input and every cache column, out is output, raw keeps the form of the period tokens", () => {
  const day = periods("sun").days.find((row) => row.start === "2026-11-01");
  assert.ok(day !== undefined);
  assert.deepEqual(day.subs.claude, { raw: { input: 2, cache_write: 0, cache_write_1h: 0, cache_read: 0, output: 20, weighted: 102 }, in: 2, out: 20 });
  assert.deepEqual(day.subs.codex, {
    raw: { input: 4, cache_write: 3, cache_write_1h: 0, cache_read: 2, output: 1, weighted: 12.1 },
    in: 9, out: 1, account: null,
  });
  assert.equal(day.subs.total.in, 11);
  assert.equal(day.subs.total.out, 21);
  assert.deepEqual(Object.keys(day.subs), ["claude", "codex", "total"]);
  assert.deepEqual(Object.keys(day.subs.total.raw), ["input", "cache_write", "cache_write_1h", "cache_read", "output", "weighted"]);
});

test("TP-17 / TP-29: raw model variants share one family in every period", () => {
  const date = "2026-11-10";
  const entries: readonly Entry[] = [
    [date, "claude", "vendor/Shared-20261110", [1, 0, 0, 0, 1]],
    [date, "codex", "shared", [2, 5, 0, 0, 0]],
    [date, "proxy", "shared", [0, 0, 0, 0, 10]],
    [date, "cursor", "shared-high", [1, 0, 0, 0, 1]],
    [date, "codex", "only-codex", [0, 0, 0, 0, 100]],
    [date, "proxy", "constructor", [0, 0, 0, 0, 1]],
  ];
  const { days, weeks, months } = periods("sun", entries);
  for (const row of [days[0], weeks[0], months[0]]) {
    assert.deepEqual(Object.keys(row?.models ?? {}), ["only-codex", "shared", "constructor"]);
    assert.deepEqual(row?.models["shared"], {
      raw: { input: 4, cache_write: 5, cache_write_1h: 0, cache_read: 0, output: 12, weighted: 69 },
      in: 9, out: 12, route: "proxy", routes: { claude: [1, 1], codex: [7, 0], proxy: [0, 10], cursor: [1, 1] },
    });
    assert.deepEqual(row?.models["only-codex"], {
      raw: { input: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0, output: 100, weighted: 500 },
      in: 0, out: 100, route: "codex", routes: { codex: [0, 100] },
    });
  }
});

test("one day uses the same model prices in rolling, periods and subscriptions", () => {
  const date = "2026-11-11";
  const entries: readonly Entry[] = [
    [date, "claude", "vendor/Claude-Haiku-5-5-20261111", [80, 0, 0, 0, 0]],
    [date, "claude", "claude-fable-5-2", [0, 0, 0, 0, 2]],
    [date, "proxy", "claude-haiku-5-5", [10, 0, 0, 0, 0]],
    [date, "codex", "gpt-6.3-astra", [1, 1, 0, 0, 1]],
    [date, "codex", "gpt-6-luna", [40, 0, 0, 0, 0]],
  ];
  const rows = rowsOf(entries);
  const window = rollingOf({ rows, zone: NEW_YORK, nowMs: NOW, collect: { state: "ok" } }).d1;
  const result = analyze({ nowMs: NOW, zone: NEW_YORK, samples: [], observations: [], collectState: "ok",
    rows: entries.map(([, provider, model, columns]) => ({
      slot: slotOf(NOW - HOUR_MS), provider, model, folderKey: "test", tokens: tokensFromColumns(columns),
    })),
  });
  assert.deepEqual(result.subscriptions.map((sub) => sub.tokens.today.weighted), [22, 30]);
  assert.deepEqual(window.providers.slice(0, 2).map((row) => row.raw?.weighted), [22, 30]);
  assert.equal(window.total.raw.weighted, 62);
  const want = [["gpt-6.3-astra", 28], ["claude-fable-5-2", 20], ["claude-haiku-5-5", 12], ["gpt-6-luna", 2]];
  assert.deepEqual(window.models.map((model) => [model.model, model.raw.weighted]), want);
  const { days, weeks, months } = periodsOf(inputOf(rows));
  for (const row of [days[0], weeks[0], months[0]]) {
    assert.ok(row !== undefined);
    assert.deepEqual([row.subs.claude.raw.weighted, row.subs.codex.raw.weighted, row.subs.total.raw.weighted], [22, 30, 62]);
    assert.deepEqual(Object.entries(row.models).map(([name, model]) => [name, model.raw.weighted]), want);
    assert.equal(row.models["claude-haiku-5-5"]?.route, "proxy");
  }
});

test("a capped day uses the reference price for use left out of its model list", () => {
  const date = "2026-11-11";
  const rows = rowsOf(Array.from({ length: DAYS_MAX_MODELS - 1 }, (_, index): Entry =>
    [date, "claude", `model-${index}`, [1, 0, 0, 0, 0]]));
  rows.add(date, "claude", "claude-haiku-5-5", [20, 0, 0, 0, 0], 1);
  rows.add(date, "claude", "claude-fable-5-2", [1, 0, 0, 0, 0], 1);
  const saved = rows.toJson() as { days: Record<string, { routes: Record<string, number[]>; models: Record<string, number[]> }> };
  const day = saved.days[date];
  assert.ok(day !== undefined);
  const read = new DayRows();
  read.load(date, { routes: new Map(Object.entries(day.routes)), models: new Map(Object.entries(day.models)) });
  const window = rollingOf({ rows: read, zone: NEW_YORK, nowMs: NOW, collect: { state: "ok" } }).d1;
  const { days } = periodsOf(inputOf(read));
  assert.equal(window.total.raw.weighted, 61);
  assert.equal(days[0]?.subs.total.raw.weighted, 61);
  assert.equal(days[0]?.subs.claude.raw.input, 60);
});

test("periods check a price split for each day and column before adding the days", () => {
  const rows = new DayRows();
  rows.load("2026-11-10", {
    routes: new Map([["claude", [4, 0, 0, 0, 2]]]),
    models: new Map([["claude|claude-fable-5-2", [6, 0, 0, 0, 2]], ["codex|gpt-6.3-astra", [1, 0, 0, 0, 0]]]),
  });
  rows.add("2026-11-11", "claude", "claude-fable-5-2", [6, 0, 0, 0, 0], 1);
  const { days, weeks, months } = periodsOf(inputOf(rows));
  assert.deepEqual(days.map((row) => row.subs.claude.raw.weighted), [24, 12]);
  for (const row of [weeks[0], months[0]]) {
    assert.equal(row?.subs.claude.raw.weighted, 36);
    assert.equal(row?.subs.codex.raw.weighted, 0);
    assert.equal(row?.subs.total.raw.weighted, 36);
  }
});

test("TP-17: a family weight tie uses route registry order", () => {
  const entries: readonly Entry[] = [
    ["2026-11-10", "cursor", "shared", [2, 0, 0, 0, 0]],
    ["2026-11-10", "proxy", "shared", [2, 0, 0, 0, 0]],
  ];
  assert.equal(periods("sun", entries).days[0]?.models["shared"]?.route, "proxy");
});

test("TP-18: route sums include all routes and do not count the Codex account overlay", () => {
  const date = "2026-11-10";
  const rows = rowsOf([
    [date, "claude", "c", [1, 0, 0, 0, 2]],
    [date, "codex", "x", [2, 4, 8, 0, 4]],
    [date, "proxy", "p", [3, 0, 0, 0, 8]],
    [date, "cursor", "r", [4, 0, 0, 0, 16]],
    [date, "constructor", "future", [5, 0, 0, 0, 32]],
    [date, "total", "future", [6, 0, 0, 0, 64]],
  ]);
  const { days, weeks, months } = periodsOf(inputOf(rows, { account: { at: NOW, rows: [[date, 999]] } }));
  for (const row of [days[0], weeks[0], months[0]]) {
    assert.ok(row !== undefined);
    const { claude, codex, total, ...other } = row.subs;
    assert.equal(codex.account, 999);
    const routeIO = Object.fromEntries(Object.entries({ claude, codex, ...other }).map(([id, value]) => [id, [value?.in, value?.out]]));
    assert.deepEqual(routeIO, { claude: [1, 2], codex: [14, 4], proxy: [3, 8], cursor: [4, 16], constructor: [5, 32], "route:total": [6, 64] });
    assert.deepEqual(total, {
      raw: { input: 21, cache_write: 4, cache_write_1h: 8, cache_read: 0, output: 126, weighted: 663 },
      in: 33, out: 126,
    });
  }
});

test("TP-11: a period says that its Devin use is an estimate only if it holds one or can hold one", () => {
  const rows = rowsOf([
    ["2026-10-26", "devin", "swe", [1, 0, 0, 0, 2]],
    ["2026-10-26", "proxy", "swe", [4, 0, 0, 0, 8]],
    ["2026-11-02", "devin", "swe:estimate", [2, 0, 0, 0, 4]],
    ["2026-11-10", "devin", "swe", [3, 0, 0, 0, 6]],
  ]);
  const { weeks, months } = periodsOf(inputOf(rows));
  assert.deepEqual(weeks.map(({ start, subs }) => [start, subs.devin?.in, subs.devin?.estimated]), [
    ["2026-10-25", 1, false], ["2026-11-01", 2, true], ["2026-11-08", 3, false],
  ]);
  assert.deepEqual(months.map(({ subs }) => subs.devin?.estimated), [false, true]);
  assert.deepEqual(weeks[0]?.models["swe"]?.routes, { devin: [1, 2], proxy: [4, 8] });
  assert.deepEqual(weeks[1]?.models["swe:estimate"]?.routes, { devin: [2, 4] });
  assert.equal("estimated" in (weeks[0]?.subs["proxy"] ?? {}), false);

  // The day row lost a name at its cap.
  const lost = rowsOf([]);
  lost.load("2026-11-10", { routes: new Map([["devin", [3, 0, 0, 0, 0]]]), models: new Map([["devin|swe", [2, 0, 0, 0, 0]]]) });
  assert.equal(periodsOf(inputOf(lost)).days[0]?.subs.devin?.estimated, true);
});

test("a period names the Devin models with the most prompts, and the rest go into other", () => {
  const rows = rowsOf([]);
  for (let index = 0; index < PROMPT_MODELS_MAX; index += 1) rows.addPrompt("2026-11-02", `m${index}`, false);
  for (let count = 0; count < 100; count += 1) rows.addPrompt("2026-11-04", "swe-heavy", false);
  const devin = periodsOf(inputOf(rows)).months[0]?.subs.devin;
  const names = Object.entries(devin?.prompts_by_model ?? {});
  assert.equal(devin?.prompts, 100 + PROMPT_MODELS_MAX);
  assert.equal(devin?.prompts_without_count, 100 + PROMPT_MODELS_MAX);
  assert.equal(names.length, PROMPT_MODELS_MAX);
  assert.deepEqual(names.slice(0, 2), [["swe-heavy", 100], ["other", 2]]);
});

test("a period counts the Devin prompts of its days by family, also on a day with no tokens", () => {
  const rows = rowsOf([["2026-11-02", "devin", "swe", [1, 0, 0, 0, 2]]]);
  rows.addPrompt("2026-11-01", "swe", false);
  rows.addPrompt("2026-11-02", "swe", true);
  rows.addPrompt("2026-11-10", "glm", false);
  rows.addPrompt("2026-11-10", "glm", false);
  const { days, weeks, months } = periodsOf(inputOf(rows));
  const devinOf = (list: typeof days) => list.map(({ start, subs: { devin } }) =>
    [start, devin === undefined ? null : [devin.in, devin.out, devin.prompts_by_model, devin.prompts_without_count, devin.note]] as const);
  assert.deepEqual(devinOf(days).filter(([, devin]) => devin !== null), [
    ["2026-11-01", [null, null, { swe: 1 }, 1, DEVIN_NOTE]],
    ["2026-11-02", [1, 2, { swe: 1 }, 0, null]],
    ["2026-11-10", [null, null, { glm: 2 }, 2, DEVIN_NOTE]],
  ]);
  assert.deepEqual(devinOf(weeks), [
    ["2026-11-01", [1, 2, { swe: 2 }, 1, DEVIN_NOTE]], ["2026-11-08", [null, null, { glm: 2 }, 2, DEVIN_NOTE]],
  ]);
  assert.deepEqual(devinOf(months), [["2026-11-01", [1, 2, { swe: 2, glm: 2 }, 3, DEVIN_NOTE]]]);
});

test("TP-19: all routes start a new week at the configured local midnight", () => {
  const entries: readonly Entry[] = ROUTES.flatMap((route): Entry[] => [
    ["2026-11-01", route, "shared", [1, 0, 0, 0, 0]],
    ["2026-11-02", route, "shared", [2, 0, 0, 0, 0]],
    ["2026-11-11", route, "shared", [4, 0, 0, 0, 0]],
  ]);
  const { weeks } = periods("mon", entries);
  assert.deepEqual(weeks.map((row) => row.start_ms), [
    Date.parse("2026-10-26T04:00:00Z"), Date.parse("2026-11-02T05:00:00Z"), Date.parse("2026-11-09T05:00:00Z"),
  ]);
  for (const route of ROUTES) assert.deepEqual(weeks.map((row) => row.subs[route]?.in), [1, 2, 4]);
});

test("day, week and month rows cap their family lists but retain all route totals", () => {
  const entries: Entry[] = [];
  for (let index = 0; index < 45; index += 1) entries.push(["2026-11-10", "claude", `m${String(index).padStart(2, "0")}`, [0, 0, 0, 0, index + 1]]);
  const { days, weeks, months, cut } = periods("sun", entries);
  const day = days[0];
  assert.equal(Object.keys(day?.models ?? {}).length, DAYS_MAX_MODELS);
  assert.equal(day?.models["m04"], undefined);
  assert.equal(day?.models["m05"]?.out, 6);
  assert.equal(day?.models["m44"]?.out, 45);
  assert.equal(day?.subs.claude.out, (45 * 46) / 2);
  const firstKept = 45 - PERIODS_LONG_ROW_MODELS;
  for (const row of [weeks[0], months[0]]) {
    assert.equal(Object.keys(row?.models ?? {}).length, PERIODS_LONG_ROW_MODELS);
    assert.equal(row?.models[`m${firstKept - 1}`], undefined);
    assert.equal(row?.models[`m${firstKept}`]?.out, firstKept + 1);
    assert.equal(row?.subs.claude.out, (45 * 46) / 2);
  }
  assert.deepEqual(cut, { days: 0, weeks: 0, months: 0 });
});

// ---------------------------------------------------------------------------
// Weeks
// ---------------------------------------------------------------------------

test("weeks that start on Sunday: the Saturday before is the week before, and each week sums its days", () => {
  const { weeks, days } = periods("sun");
  assert.deepEqual(starts(weeks), ["2026-10-25", "2026-11-01", "2026-11-08"]);
  assert.deepEqual(claudeOut(weeks), [10, 60, 560]);
  assertContiguous(weeks);
  assertSumsOfDays(days, weeks);
  // The week of Nov 1 holds the clock change: 7 days and one hour.
  assert.equal(weeks[1]?.start_ms, Date.parse("2026-11-01T04:00:00Z"));
  assert.equal(weeks[1]?.end_ms, Date.parse("2026-11-08T05:00:00Z"));
  assert.equal((weeks[1]?.end_ms ?? 0) - (weeks[1]?.start_ms ?? 0), 169 * HOUR_MS);
});

test("weeks that start on Monday: the same days fall in other weeks", () => {
  const { weeks, days, week_start: weekStart } = periods("mon");
  assert.equal(weekStart, "mon");
  assert.deepEqual(starts(weeks), ["2026-10-26", "2026-11-02", "2026-11-09"]);
  assert.deepEqual(claudeOut(weeks), [30, 120, 480]);
  assertContiguous(weeks);
  assertSumsOfDays(days, weeks);
});

test("any week start is read from the day of the week of a date, in every zone", () => {
  for (const [weekStart, first] of [["fri", "2026-10-30"], ["sat", "2026-10-31"], ["tue", "2026-10-27"]] as const) {
    assert.equal(periods(weekStart).weeks[0]?.start, first, weekStart);
    assert.equal(periods(weekStart, BASE, UTC).weeks[0]?.start, first, `${weekStart} in UTC`);
  }
});

test("a week is full when the store covers all its days and it has ended; the first week and the current week are not", () => {
  const sunday = periods("sun").weeks;
  assert.deepEqual(sunday.map((week) => week.full), [false, true, false]);
  assert.deepEqual(sunday.map((week) => week.current), [false, false, true]);
  const monday = periods("mon").weeks;
  assert.deepEqual(monday.map((week) => week.full), [false, true, false]);
  assert.deepEqual(monday.map((week) => week.current), [false, false, true]);
});

test("a week that starts on the first day with data is not full", () => {
  const { weeks } = periods("sun", [["2026-11-01", "claude", "m", [0, 0, 0, 0, 1]]]);
  assert.deepEqual(weeks.map((week) => [week.start, week.full]), [["2026-11-01", false], ["2026-11-08", false]]);
});

// ---------------------------------------------------------------------------
// Months
// ---------------------------------------------------------------------------

test("months are from the first local day to the first of the next month, and each sums its days", () => {
  const { months, days } = periods("sun");
  assert.deepEqual(starts(months), ["2026-10-01", "2026-11-01"]);
  assert.deepEqual(claudeOut(months), [10, 620]);
  assert.equal(months[0]?.start_ms, Date.parse("2026-10-01T04:00:00Z"));
  assert.equal(months[0]?.end_ms, Date.parse("2026-11-01T04:00:00Z"));
  assert.equal(months[1]?.end_ms, Date.parse("2026-12-01T05:00:00Z"));
  assertContiguous(months);
  assertSumsOfDays(days, months);
});

test("a month is full when it has ended and the first day with data is before it", () => {
  const entries: readonly Entry[] = [
    ["2026-09-30", "claude", "m", [0, 0, 0, 0, 1]],
    ["2026-10-15", "claude", "m", [0, 0, 0, 0, 2]],
    ["2026-11-02", "claude", "m", [0, 0, 0, 0, 4]],
  ];
  const { months } = periods("sun", entries);
  assert.deepEqual(months.map((month) => [month.start, month.full, month.current]), [
    ["2026-09-01", false, false],
    ["2026-10-01", true, false],
    ["2026-11-01", false, true],
  ]);
});

test("a month over a year end and a short month are found by calendar date", () => {
  const entries: readonly Entry[] = [
    ["2025-12-31", "claude", "m", [0, 0, 0, 0, 1]],
    ["2026-01-01", "claude", "m", [0, 0, 0, 0, 2]],
    ["2026-02-28", "claude", "m", [0, 0, 0, 0, 4]],
    ["2026-03-01", "claude", "m", [0, 0, 0, 0, 8]],
  ];
  const { months } = periods("sun", entries, UTC, Date.parse("2026-03-05T12:00:00Z"));
  assert.deepEqual(starts(months), ["2025-12-01", "2026-01-01", "2026-02-01", "2026-03-01"]);
  assert.deepEqual(claudeOut(months), [1, 2, 4, 8]);
  assertContiguous(months);
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

test("no day row gives empty lists and the week start", () => {
  assert.deepEqual(periodsOf(inputOf(new DayRows(true), { weekStart: "mon" })), { week_start: "mon", days: [], weeks: [], months: [], cut: { days: 0, weeks: 0, months: 0 } });
});

test("a day row past the day horizon, or days after today, is left out", () => {
  const cutoff = cutoffDateOf(NEW_YORK, NOW);
  const entries: readonly Entry[] = [
    [shiftDate(cutoff, -1), "claude", "m", [0, 0, 0, 0, 1]],
    [cutoff, "claude", "m", [0, 0, 0, 0, 2]],
    ["2026-11-14", "claude", "m", [0, 0, 0, 0, 4]],
  ];
  const { days } = periods("sun", entries);
  assert.equal(days.length, DAYS_HORIZON_DAYS);
  assert.equal(days[0]?.start, cutoff);
  assert.equal(days[DAYS_HORIZON_DAYS - 1]?.start, "2026-11-11");
  assert.equal(days.reduce((sum, day) => sum + day.subs.claude.out, 0), 2);
});

// Every day of the horizon, with long names and large token counts.
function fullHorizon(modelsPerDay: number): DayRows {
  const rows = new DayRows(true);
  const first = cutoffDateOf(NEW_YORK, NOW);
  for (let offset = 0; offset < DAYS_HORIZON_DAYS; offset += 1) {
    for (let model = 0; model < modelsPerDay; model += 1) {
      const name = `model-number-${model}`.padEnd(MODEL_NAME_MAX, "x");
      rows.add(shiftDate(first, offset), "claude", name, [1_000_000 + model, 20_000, 3_000, 400_000_000, 5_000 + offset], 1);
      rows.add(shiftDate(first, offset), "codex", name, [2_000_000 + model, 0, 0, 300_000_000, 7_000 + offset], 1);
    }
  }
  return rows;
}

const FOUR_ROUTES = ["claude", "codex", "proxy", "cursor"] as const;

// Each day has 40 route-model pairs. Alternate pairs so that every full week
// and month has 20 families with a split of four routes each.
function fourRouteHorizon(): DayRows {
  const rows = new DayRows(true);
  const first = cutoffDateOf(NEW_YORK, NOW);
  const perModel = Math.floor(Number.MAX_SAFE_INTEGER / (DAYS_MAX_MODELS / FOUR_ROUTES.length));
  const columns = [perModel, perModel, perModel, perModel, perModel];
  for (let offset = 0; offset < DAYS_HORIZON_DAYS; offset += 1) {
    const date = shiftDate(first, offset);
    for (let model = 0; model < DAYS_MAX_MODELS / 2; model += 1) {
      const name = `model-number-${model}`.padEnd(MODEL_NAME_MAX, "x");
      const pair = 2 * ((offset + model) % 2);
      for (const route of FOUR_ROUTES.slice(pair, pair + 2)) rows.add(date, route, name, columns, 1);
    }
  }
  return rows;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

test("400 days give 400 day rows, and the weeks and the months stay under their caps", () => {
  const { days, weeks, months } = periodsOf(inputOf(fullHorizon(2)));
  assert.equal(days.length, DAYS_HORIZON_DAYS);
  assert.ok(weeks.length >= 57 && weeks.length <= PERIODS_MAX_WEEKS, `${weeks.length} weeks`);
  assert.ok(months.length >= 13 && months.length <= PERIODS_MAX_MONTHS, `${months.length} months`);
  assertSumsOfDays(days, weeks);
  assertSumsOfDays(days, months);
  assert.equal(days[0]?.full, false);
  assert.equal(weeks[0]?.full, false);
});

test("TP-24: worst-case usage output fits its cap and counts omitted weeks", async (t) => {
  const rows = fourRouteHorizon();
  const account: AccountUsage = {
    at: NOW,
    rows: Array.from({ length: ACCOUNT_KEEP_DAYS }, (_, index) => [
      shiftDate("2026-11-11", index + 1 - ACCOUNT_KEEP_DAYS), ACCOUNT_DAY_TOKENS_MAX,
    ]),
  };
  const whole = periodsOf(inputOf(rows, { account, maxBytes: Number.MAX_SAFE_INTEGER }));
  assert.equal(whole.months.at(-2)?.subs.codex.account, 31 * ACCOUNT_DAY_TOKENS_MAX);
  const largestMonth = whole.months.at(-2);
  assert.ok(largestMonth !== undefined);
  assert.equal(Object.keys(largestMonth.models).length, PERIODS_LONG_ROW_MODELS);
  for (const model of Object.values(largestMonth.models)) assert.equal(Object.keys(model.routes ?? {}).length, FOUR_ROUTES.length);

  const { dataDir, io, output } = await wideUsageSnapshot(t);
  writeFileSync(join(dataDir, DAYS_FILE), JSON.stringify(rows.toJson()));
  writeFileSync(join(dataDir, ACCOUNT_USAGE_FILE), JSON.stringify({
    version: ACCOUNT_USAGE_VERSION, fetched_at: account.at, attempt_at: account.at,
    attempt: "ok", bin_key: null, rows: account.rows,
  } satisfies AccountFile), { mode: 0o600 });

  assert.equal(await runCli(["usage", "--week-start", "sun"], io), 0, output.join("").slice(0, 200));
  const text = output.join("");
  const parsed = must(parseJson(text));
  const data = asRow(asRow(parsed)?.["data"]);
  const periods = asRow(data?.["periods"]);
  const cut = asRow(periods?.["cut"]);
  const weeks = periods?.["weeks"];
  assert.ok(Array.isArray(weeks));
  const bytes = Buffer.byteLength(text);
  t.diagnostic(`usage: ${bytes} bytes; weeks kept: ${weeks.length}; cut: ${JSON.stringify(cut)}`);
  assert.ok(bytes <= STATUS_OUTPUT_MAX_BYTES, `${bytes} bytes exceed the output cap`);
  assert.ok(weeks.length > 0 && weeks.length < whole.weeks.length, "the budget must cut some weeks");
  const omitted = whole.weeks.length - weeks.length;
  assert.equal(cut?.["weeks"], omitted);
  assert.deepEqual(weeks.map((row: unknown) => asRow(row)?.["start"]), starts(whole.weeks.slice(omitted)));
});

test("the snapshot and usage keep all estimates and guides at the combined row limits", async (t) => {
  const { dataDir, io, output, snapshot } = await usageWorld(t);
  const fields = fullEstimateFields();

  assert.deepEqual(writeSnapshot(dataDir, { ...snapshot, data: { ...snapshot.data, ...fields } }, io.deps), { ok: true, value: null });
  assert.ok(statSync(join(dataDir, STATUS_FILE)).size <= FILE_CAPS.status);
  const saved = must(readSnapshot(dataDir, io.deps));
  assert.ok(saved?.data);
  assertRankedPrefix(saved.data.models, fields.models);
  assert.ok(saved.data.models.length < fields.models.length);
  assert.deepEqual(saved.data.estimates, fields.estimates);
  assert.deepEqual(saved.data.provider_estimates, fields.provider_estimates);

  await assertSizedUsage(io, output, fields, saved.data.models);
});

test("usage fits models from a snapshot that fits on disk but not in the reply", async (t) => {
  const { dataDir, io, output, snapshot } = await usageWorld(t);
  const fields = fullEstimateFields(1_234_567);
  must(writeSnapshot(dataDir, { ...snapshot, data: { ...snapshot.data, ...fields } }, io.deps));
  const saved = must(readSnapshot(dataDir, io.deps));
  assert.equal(saved?.data?.models.length, SNAPSHOT_MAX_MODELS);

  await assertSizedUsage(io, output, fields, fields.models);
});

function assertRankedPrefix(kept: readonly unknown[], ranked: readonly ModelJson[]): void {
  assert.ok(kept.length > 0);
  assert.deepEqual(kept, ranked.slice(0, kept.length));
}

async function assertSizedUsage(io: CliIo, output: string[], fields: ReturnType<typeof fullEstimateFields>, ranked: readonly ModelJson[]) {
  assert.equal(await runCli(["usage", "--week-start", "sun"], io), 0, output.join("").slice(0, 200));
  const text = output.join("");
  const bytes = Buffer.byteLength(text);
  assert.ok(bytes <= STATUS_OUTPUT_MAX_BYTES, `usage: ${bytes} bytes`);
  const data = asRow(asRow(must(parseJson(text)))?.["data"]);
  const models: unknown = data?.["models"];
  assert.ok(Array.isArray(models) && models.length < ranked.length);
  assertRankedPrefix(models, ranked);
  assert.deepEqual(data?.["estimates"], fields.estimates);
  assert.deepEqual(data?.["provider_estimates"], fields.provider_estimates);
}

// Use the full model list and the full set of long project estimates together.
async function wideUsageSnapshot(t: TestContext) {
  const { dataDir, io, output, snapshot } = await usageWorld(t);
  must(writeSnapshot(dataDir, { ...snapshot, data: { ...snapshot.data, ...wideUsageFields() } }, io.deps));
  return { dataDir, io, output };
}

async function usageWorld(t: TestContext) {
  const sb = makeSandbox(t);
  const claude = sb.path("src-claude");
  const codex = sb.path("src-codex");
  mkdirSync(claude);
  mkdirSync(codex);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const output: string[] = [];
  const io: CliIo = {
    stdin: Readable.from([]), stdout: { write: (text) => output.push(text) }, stderr: { write: assert.fail },
    env: sb.env, platform: "linux", homeDir: sb.home, deps, zone: NEW_YORK, budget: DEFAULT_BUDGET,
  };
  const collected = await runCli(["collect", "--claude-root", claude, "--codex-root", codex], io);
  assert.equal(collected, 0, output.join("").slice(0, 200));
  output.length = 0;
  const snapshot = must(readSnapshot(sb.dataDir, deps));
  assert.ok(snapshot?.data);
  return { dataDir: sb.dataDir, io, output, snapshot: { ...snapshot, data: snapshot.data } };
}

function wideUsageFields(max = Number.MAX_SAFE_INTEGER) {
  const columns = {
    input: max, cache_write: max, cache_write_1h: max, cache_read: max, output: max, weighted: 9_349_999_962.6,
  };
  const routeRaw = { today: max, week: max, month: max };
  const models: ModelJson[] = Array.from({ length: SNAPSHOT_MAX_MODELS }, (_, i) => ({
    name: `family-${i}`.padEnd(MODEL_NAME_MAX, "x"), subscription: "claude", route: "claude",
    today: columns, week: columns, month: columns,
    routes: Object.fromEntries(ROUTES.map((id) => [id, routeRaw])),
  }));
  const estimates = Array.from({ length: SYNC_MAX_OPEN_ITEMS }, (_, i) => ({
    key: `estimate-${i}`.padEnd(64, "x"), subscription: "claude", basis: "similar",
    basis_name: "feature".padEnd(FEATURE_NAME_MAX, "x"),
    basis_project: "project".padEnd(64, "x"), count: 5,
    low_pct: 0.123_456_789_012_345_67, typical_pct: 0.234_567_890_123_456_7,
    budget_pct: 0.345_678_901_234_567_8, guide_pct: null, high_pct: 0.456_789_012_345_678_9,
    raw_low: 123_456_789, raw_high: 456_789_012,
  } satisfies EstimateJson));
  return { models, estimates };
}

function fullEstimateFields(modelTokens?: number) {
  const { models, estimates } = wideUsageFields(modelTokens);
  const cost = 1.0000000000000002e-6;
  const guide = Array.from({ length: GUIDE_SIZE }, () => cost);
  const raw = 1_234_567_890_123_456;
  const tokens = { main: false, basis: "tokens", unit: "weighted_tokens", reason: null,
    low: raw, typical: raw, high: raw, spent: null, n: 18 } as const;
  return {
    models,
    estimates: estimates.map((row) => ({
      ...row, basis: "wide" as const, basis_name: "all", count: 18, low_pct: cost, high_pct: cost,
      raw_low: raw, raw_high: raw, typical_pct: cost, budget_pct: cost, guide_pct: guide,
    })),
    provider_estimates: estimates.flatMap(({ key }): ProviderEstimate[] => [
      { ...tokens, key, subscription: "claude", main: true },
      { ...tokens, key, subscription: "codex" },
      // Five rows for each key, the most that a reader takes.
      ...(["gemini", "kimi", "together"] as const).map((subscription): ProviderEstimate => ({
        key, subscription, main: false, basis: "none", unit: subscription === "kimi" ? "weighted_tokens" : "pct",
        reason: "no_limits", low: null, typical: null, high: null, spent: null, n: 0,
      })),
    ]),
  };
}

test("the newest day stays if it fits, and older days drop first, then weeks, then months", () => {
  const rows = fullHorizon(DAYS_MAX_MODELS);
  const whole = periodsOf(inputOf(rows, { maxBytes: Number.MAX_SAFE_INTEGER }));
  assert.equal(whole.days.length, DAYS_HORIZON_DAYS, "with no limit nothing is dropped");
  assert.deepEqual(whole.cut, { days: 0, weeks: 0, months: 0 });
  const monthsBytes = jsonBytes(whole.months);
  const weeksBytes = jsonBytes(whole.weeks);

  // Room for the months and the weeks and a little more: the days are cut.
  const days = periodsOf(inputOf(rows, { maxBytes: monthsBytes + weeksBytes + 100 * KIB }));
  assert.deepEqual([days.months.length, days.weeks.length], [whole.months.length, whole.weeks.length]);
  assert.ok(days.days.length > 0 && days.days.length < DAYS_HORIZON_DAYS, `${days.days.length} days`);
  assert.equal(days.days[days.days.length - 1]?.start, "2026-11-11", "the newest day stays");

  // The newest day and all months stay. Omit the oldest weeks.
  const weeks = periodsOf(inputOf(rows, { maxBytes: monthsBytes + weeksBytes / 2 }));
  assert.deepEqual(starts(weeks.days), starts(whole.days.slice(-1)));
  assert.equal(weeks.months.length, whole.months.length);
  assert.ok(weeks.weeks.length > 0 && weeks.weeks.length < whole.weeks.length, `${weeks.weeks.length} weeks`);
  assert.equal(weeks.weeks[weeks.weeks.length - 1]?.start, whole.weeks[whole.weeks.length - 1]?.start);

  // The newest day and the newest months stay. No week fits.
  const months = periodsOf(inputOf(rows, { maxBytes: monthsBytes / 2 }));
  assert.deepEqual(starts(months.days), starts(whole.days.slice(-1)));
  assert.ok(months.months.length > 0 && months.months.length < whole.months.length, `${months.months.length} months`);
  assert.equal(months.months[months.months.length - 1]?.start, whole.months[whole.months.length - 1]?.start);

  for (const fit of [days, weeks, months]) {
    assert.deepEqual(fit.cut, {
      days: whole.days.length - fit.days.length,
      weeks: whole.weeks.length - fit.weeks.length,
      months: whole.months.length - fit.months.length,
    });
  }

  // No room at all.
  assert.deepEqual(periodsOf(inputOf(rows, { maxBytes: 0 })), {
    week_start: "sun", days: [], weeks: [], months: [],
    cut: { days: whole.days.length, weeks: whole.weeks.length, months: whole.months.length },
  });
});

test("the worst store and the largest other fields still give an output under the reader cap of 1 MiB", () => {
  const rows = fullHorizon(DAYS_MAX_MODELS);
  const others = 600 * KIB;
  const result = periodsOf(inputOf(rows, { maxBytes: STATUS_OUTPUT_MAX_BYTES - others }));
  assert.ok(others + jsonBytes(result) <= STATUS_OUTPUT_MAX_BYTES);
  assert.ok(STATUS_OUTPUT_MAX_BYTES < 1024 * KIB);
});

// ---------------------------------------------------------------------------
// What the store covers
// ---------------------------------------------------------------------------

test("a row is full only if it ended before the last collect", () => {
  // The collect ended on 2026-11-09 at 22:00 in New York. The day of Nov 9 ended after it.
  const at = Date.parse("2026-11-10T03:00:00Z");
  const { days, weeks } = periodsOf(inputOf(rowsOf(BASE), { collect: { at, complete: true } }));
  assert.deepEqual(
    days.map((day) => [day.start, day.full]),
    [
      ["2026-10-31", false],
      ...["01", "02", "03", "04", "05", "06", "07", "08"].map((day): [string, boolean] => [`2026-11-${day}`, true]),
      ["2026-11-09", false],
      ["2026-11-10", false],
      ["2026-11-11", false],
    ],
  );
  assert.deepEqual(weeks.map((week) => week.full), [false, true, false]);
});

test("a row is full when the last collect ended after the row", () => {
  // Nov 11 ended at 00:00 on Nov 12 in New York, which is 05:00Z; the collect ended at 06:00Z.
  const late = Date.parse("2026-11-12T06:00:00Z");
  const { days } = periodsOf(inputOf(rowsOf(BASE), { nowMs: late, collect: { at: late, complete: true } }));
  assert.equal(days.find((day) => day.start === "2026-11-11")?.full, true);
  assert.equal(days.find((day) => day.start === "2026-11-12")?.current, true);
});

test("no row is full while the last collect left a backlog", () => {
  const { days, weeks, months } = periodsOf(inputOf(rowsOf(BASE), { collect: { at: NOW, complete: false } }));
  assert.equal([...days, ...weeks, ...months].some((row) => row.full), false);
  assert.equal(days.length, 12, "the rows are still there");
});

test("a cut backfill leaves the days up to its mark, and the weeks and months that hold them, not full", () => {
  const { days, weeks } = periodsOf(inputOf(rowsOf(BASE, "2026-11-05")));
  assert.deepEqual(
    days.filter((day) => day.start <= "2026-11-07").map((day) => [day.start, day.full]),
    [
      ["2026-10-31", false],
      ["2026-11-01", false],
      ["2026-11-02", false],
      ["2026-11-03", false],
      ["2026-11-04", false],
      ["2026-11-05", false],
      ["2026-11-06", true],
      ["2026-11-07", true],
    ],
  );
  // Without the mark the week of Nov 1 is full.
  assert.deepEqual(weeks.map((week) => week.full), [false, false, false]);
  assert.equal(periodsOf(inputOf(rowsOf(BASE))).weeks[1]?.full, true);
});

// ---------------------------------------------------------------------------
// The first day of the week
// ---------------------------------------------------------------------------

test("the first day of the week comes from the locale; a locale that is not valid gives Sunday", () => {
  assert.equal(firstWeekdayOf("en-US"), "sun");
  assert.equal(firstWeekdayOf("de-DE"), "mon");
  assert.equal(firstWeekdayOf("en-GB"), "mon");
  assert.equal(firstWeekdayOf("not a locale!"), "sun");
});

test("days, weeks and months add the larger Grok count of each day, back to the oldest month", () => {
  const rows = rowsOf([
    ["2025-10-31", "grok", "grok-4", [50, 0, 0, 0, 5]], ["2025-10-31", "claude", "grok-4", [20, 0, 0, 0, 2]],
    ["2026-11-09", "grok", "grok-4", [100, 0, 0, 0, 10]], ["2026-11-09", "proxy", "x-ai/grok-4", [30, 0, 0, 0, 3]],
    ["2026-11-10", "grok", "grok-4", [10, 0, 0, 0, 1]], ["2026-11-10", "claude", "grok-4", [200, 0, 0, 0, 20]],
    ["2026-11-10", "claude", "opus", [7, 0, 0, 0, 1]],
    ["2026-11-11", "proxy", "grok-4", [8, 0, 0, 0, 2]],
  ]);
  const before = JSON.stringify(rows.toJson());

  const out = periodsOf(inputOf(rows));

  const grok = (row: PeriodRowJson | undefined) => {
    const entry = row?.subs["grok"];
    return entry !== undefined && "left_out" in entry ? [entry.in, entry.out, entry.left_out, entry.note] : undefined;
  };
  const left = (input: number, output: number) => ({ in: input, out: output });
  const at = (list: readonly PeriodRowJson[], start: string) => list.find((row) => row.start === start);
  assert.deepEqual(grok(at(out.days, "2026-11-09")), [100, 10, left(30, 3), GROK_LEFT_OUT_NOTE]);
  assert.deepEqual(grok(at(out.days, "2026-11-10")), [200, 20, left(10, 1), GROK_LEFT_OUT_NOTE]);
  assert.deepEqual(grok(at(out.days, "2026-11-11")), [8, 2, left(0, 0), null]);
  assert.equal(at(out.days, "2026-11-08")?.subs["grok"], undefined);
  assert.deepEqual(grok(at(out.weeks, "2026-11-08")), [308, 32, left(40, 4), GROK_LEFT_OUT_NOTE]);
  assert.deepEqual(grok(at(out.months, "2026-11-01")), [308, 32, left(40, 4), GROK_LEFT_OUT_NOTE]);
  assert.deepEqual(grok(at(out.months, "2025-10-01")), [50, 5, left(20, 2), GROK_LEFT_OUT_NOTE]);
  const day = at(out.days, "2026-11-10");
  assert.deepEqual([day?.subs.total.in, day?.subs.claude.in, day?.models["grok-4"]?.in], [207, 7, 200]);
  assert.deepEqual(day?.models["grok-4"]?.routes, { grok: [200, 20] });
  assert.equal(JSON.stringify(rows.toJson()), before);
});
