import "./isolate.ts";

// Tests for the Devin records of Subswitch: what one record gives, and the times
// that the store keeps in the Devin mark. All records are made up.

import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_BUDGET, collect } from "../src/collect.ts";
import { JOURNAL_FILE } from "../src/commit.ts";
import { MODEL_NAME_MAX, type Result, TOKEN_BUCKETS, TOKEN_MAX } from "../src/core.ts";
import { DAYS_FILE, NO_ROUTE_TIMES, type RouteTimes } from "../src/days.ts";
import { type FsDeps, defaultDeps } from "../src/fsafe.ts";
import { type Row, readRows } from "../src/lines.ts";
import { zoneNamed } from "../src/periods.ts";
import { type DevinEntry, parseDevinRow } from "../src/sources.ts";
import { LEDGER_FILE, Store, fileKeyOf, loadDayRows } from "../src/store.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-03T12:00:00Z");
const AT_ISO = "2026-11-03T08:01:00.000Z";
const AT = Date.parse(AT_ISO);
const DEPS: FsDeps = { ...defaultDeps(), nowMs: () => NOW };

function must<T>(result: Result<T, unknown>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

const ZONE = must(zoneNamed("America/New_York"));

const BASE: Row = {
  v: 1, ts: AT_ISO, day: "2026-11-03", runId: "00000000-0000-4000-8000-000000000001", model: "swe-test",
  inputTokens: 11, outputTokens: 7, source: "acp", countScope: "prompt", outcome: "end_turn",
};

function parsed(patch: Row = {}): DevinEntry {
  return must(parseDevinRow({ ...BASE, ...patch }, NOW));
}

function columnsOf(entry: DevinEntry): number[] | null {
  const { tokens } = entry;
  return tokens === null ? null : TOKEN_BUCKETS.map((bucket) => tokens[bucket]);
}

// ---------------------------------------------------------------------------
// One record
// ---------------------------------------------------------------------------

test("TP-5: each fixture line gives its row of the record table", () => {
  const seen: unknown[] = [];
  must(readRows(join(import.meta.dirname, "fixtures", "devin-usage.jsonl"), { offset: 0 }, (row) => {
    const result = parseDevinRow(row, NOW);
    if (!result.ok) {
      seen.push(result.error);
      return;
    }
    const { model, skip, uncounted, limit } = result.value;
    seen.push([model, columnsOf(result.value), skip, uncounted, limit === null ? null : limit.retryAt]);
    if (limit !== null) assert.equal(limit.at, AT);
  }));

  const use = [11, 0, 0, 0, 7];
  assert.deepEqual(seen, [
    ["swe-test-resolved", [3, 3, 0, 5, 7], null, false, null],
    ["swe-test", null, "devin_no_scope", true, null],
    ["swe-test", null, "devin_no_scope", true, null],
    ["swe-test:estimate", use, null, false, null],
    ["swe-test:estimate", use, null, false, null],
    ["swe-test:estimate", use, null, false, null],
    ["swe-test:estimate", null, "devin_error", true, null],
    ["swe-test", use, null, false, null],
    ["swe-test:estimate", null, "devin_error", true, AT + 1000],
    ["swe-test", use, null, false, AT + 86_400_000],
    ["swe-test:estimate", null, null, false, null],
    ["swe-test:estimate", null, null, false, null],
    ["swe-test", null, "bad_token", true, null],
    ["swe-test", null, null, false, null],
    "bad_field",
    "bad_field",
    ["other", use, null, false, null],
    "bad_field",
  ]);
});

test("TP-5, TP-15: an inherited field reads as absent", () => {
  const inherit = (field: string, value: string, patch: Row = {}): DevinEntry => {
    const { [field]: _removed, ...own } = { ...BASE, ...patch };
    return must(parseDevinRow(Object.assign(Object.create({ [field]: value }), own), NOW));
  };
  assert.equal(inherit("countScope", "prompt").skip, "devin_no_scope");
  assert.equal(inherit("limitBasis", "reported", { outcome: "quota" }).limit, null);
  for (const field of ["source", "outcome"]) {
    const { [field]: value, ...own } = BASE;
    assert.deepEqual(parseDevinRow(Object.assign(Object.create({ [field]: value }), own), NOW), { ok: false, error: "bad_field" }, field);
  }
});

test("TP-5: a record with a bad envelope gives no entry", () => {
  for (const [patch, error] of [
    [{ v: 2 }, "bad_version"],
    [{ ts: "2026-11-03T08:01:00.000+00:00" }, "bad_time"],
    [{ day: "2026-11-04" }, "bad_time"],
    [{ ts: "2026-11-03T12:02:00.000Z" }, "bad_time"],
  ] as const) {
    assert.deepEqual(parseDevinRow({ ...BASE, ...patch }, NOW), { ok: false, error });
  }
});

test("TP-7: each case of the cache rule gives its columns, and thought tokens are never added", () => {
  for (const [name, patch, columns, uncounted] of [
    ["no cache", { thoughtTokens: 90 }, [11, 0, 0, 0, 7], false],
    ["the total holds the cache in the input", { cacheReadTokens: 5, cacheWriteTokens: 3, totalTokens: 18, thoughtTokens: 90 }, [3, 3, 0, 5, 7], false],
    ["the total adds the cache", { cacheReadTokens: 5, cacheWriteTokens: 3, totalTokens: 26 }, [11, 3, 0, 5, 7], false],
    ["no total and a cache above the input", { cacheReadTokens: 12 }, [11, 0, 0, 12, 7], false],
    ["no total and a cache in the input", { cacheReadTokens: 11 }, [0, 0, 0, 11, 7], true],
    ["a total that fits no case", { cacheReadTokens: 5, totalTokens: 99 }, [6, 0, 0, 5, 7], true],
    ["an invalid cache count", { cacheReadTokens: -5, cacheWriteTokens: 3, totalTokens: 18 }, [8, 3, 0, 0, 7], true],
    ["a cache count that is null", { cacheWriteTokens: null }, [11, 0, 0, 0, 7], true],
  ] as const) {
    const entry = parsed(patch);
    assert.deepEqual([columnsOf(entry), entry.uncounted, entry.skip], [columns, uncounted, null], name);
  }
});

test("TP-8: a count below zero or above the token limit gives no sum", () => {
  for (const patch of [
    { cacheReadTokens: 12, totalTokens: 18 },
    { inputTokens: -1 },
    { inputTokens: TOKEN_MAX + 1 },
    { outputTokens: 1.5 },
    { outputTokens: "7" },
    { inputTokens: undefined },
  ]) {
    const entry = parsed(patch);
    assert.deepEqual([entry.tokens, entry.skip, entry.uncounted], [null, "bad_token", true], JSON.stringify(patch));
  }
});

test("TP-10: a resolved name that cannot be used falls back to the requested name, then to other", () => {
  const long = "m".repeat(MODEL_NAME_MAX - ":estimate".length);
  const estimate = { source: "estimate" };
  for (const [patch, model] of [
    [{ resolvedModel: "m".repeat(MODEL_NAME_MAX) }, "m".repeat(MODEL_NAME_MAX)],
    [{ resolvedModel: "m".repeat(MODEL_NAME_MAX + 1) }, "swe-test"],
    [{ resolvedModel: "swe:estimate" }, "swe-test"],
    [{ resolvedModel: "swe test" }, "swe-test"],
    [{ resolvedModel: 7, model: "swe\n" }, "other"],
    [{ ...estimate, resolvedModel: long }, `${long}:estimate`],
    [{ ...estimate, resolvedModel: `${long}m` }, "swe-test:estimate"],
    [{ ...estimate, resolvedModel: `${long}m`, model: `${long}m` }, "other:estimate"],
  ] as const) {
    const entry = parsed(patch);
    assert.equal(entry.model, model);
    assert.ok(entry.model.length <= MODEL_NAME_MAX);
  }
  assert.equal(parsed({ resolvedModel: "swe-other" }).requestedModel, "swe-test");
});

test("TP-15, TP-16: only a reported limit sets a limit, and a bad retry value drops only the retry time", () => {
  const quota = { outcome: "quota", limitBasis: "reported" };
  for (const patch of [{ outcome: "quota" }, { ...quota, limitBasis: "empty_reply" }, { ...quota, outcome: "error" }]) {
    assert.equal(parsed(patch).limit, null, JSON.stringify(patch));
  }
  for (const seconds of [1, 86_400]) {
    assert.deepEqual(parsed({ ...quota, retryAfterSeconds: seconds }).limit, { at: AT, retryAt: AT + seconds * 1000 });
  }
  for (const seconds of [0, -1, 1.5, 86_401, "60", null, undefined]) {
    assert.deepEqual(parsed({ ...quota, retryAfterSeconds: seconds }).limit, { at: AT, retryAt: null }, String(seconds));
  }
});

// ---------------------------------------------------------------------------
// The times in the mark
// ---------------------------------------------------------------------------

const MARKS = {
  claude: { cutThrough: null }, codex: { cutThrough: null }, proxy: { cutThrough: null }, kimi: { cutThrough: null },
};

function markWorld(t: TestContext, devin: Readonly<Record<string, unknown>> | null = { cutThrough: null }) {
  const { dataDir } = makeSandbox(t);
  mkdirSync(dataDir, { mode: 0o700 });
  const file = join(dataDir, DAYS_FILE);
  const marks = devin === null ? MARKS : { ...MARKS, devin };
  writeFileSync(file, JSON.stringify({ version: 2, marks, days: {} }), { mode: 0o600 });
  return {
    dataDir,
    open: (deps: FsDeps = DEPS) => must(Store.open(dataDir, { zone: ZONE, nowMs: NOW, backfillKeys: 10 }, deps)),
    times: () => must(loadDayRows(dataDir, DEPS)).timesOf("devin", NOW),
    mark: () => JSON.parse(readFileSync(file, "utf8")).marks.devin,
    bytes: () => Object.fromEntries(readdirSync(dataDir).sort().map((name) => [name, readFileSync(join(dataDir, name), "utf8")])),
  };
}

function limitAt(at: number, retryAt: number | null = null): RouteTimes {
  return { uncountedAt: null, limit: { at, retryAt } };
}

const POSITION = { provider: "kimi", dev: 1, ino: 2, size: 3, offset: 3, mtimeMs: AT, codex: null } as const;

test("TP-16: the newest limit wins with its own retry time, in any read order", (t) => {
  const older = limitAt(AT, AT + 60_000);
  const newer = limitAt(AT + 1000);
  const later = limitAt(AT + 1000, AT + 61_000);
  for (const [order, expected] of [
    [[older, newer], newer], [[newer, older], newer], [[newer, later], later], [[later, newer], later],
  ] as const) {
    for (const flushEach of [false, true]) {
      const w = markWorld(t);
      let store = w.open();
      for (const times of order) {
        store.noteTimes("devin", times);
        if (!flushEach) continue;
        must(store.flush());
        store = w.open();
      }
      must(store.flush());
      assert.deepEqual(w.times(), expected);
    }
  }
});

test("the mark keeps its other fields, and only a changed time writes the days file", (t) => {
  const w = markWorld(t, { cutThrough: "2026-10-25", later_field: 7 });
  const first = w.open();
  first.noteTimes("devin", { uncountedAt: AT, limit: null });
  must(first.flush());
  assert.deepEqual(w.mark(), {
    cutThrough: "2026-10-25", later_field: 7, last_uncounted_at: AT, limit_at: null, limit_retry_at: null,
  });

  const again = w.open();
  again.noteTimes("devin", { uncountedAt: AT - 1000, limit: null });
  again.noteTimes("devin", NO_ROUTE_TIMES);
  assert.equal(must(again.flush()).written, 0);
  assert.deepEqual(w.times(), { uncountedAt: AT, limit: null });
});

test("TP-18: the times and the offsets change at the same commit point", (t) => {
  for (const stopBeforeCommit of [true, false]) {
    const w = markWorld(t);
    must(w.open().flush());
    const before = w.bytes();
    const key = fileKeyOf("/devin/1234/devin-usage.jsonl");
    const run = () => {
      const store = w.open();
      store.ledgerSet(key, POSITION);
      store.noteTimes("devin", limitAt(AT, AT + 1000));
      return store.flush();
    };
    const target = join(w.dataDir, stopBeforeCommit ? JOURNAL_FILE : DAYS_FILE);
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === target) throw Object.assign(new Error("commit stopped"), { code: "EACCES" });
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(run().ok, false);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    if (stopBeforeCommit) {
      assert.deepEqual(w.bytes(), before);
      must(run());
    } else {
      w.open();
    }
    assert.deepEqual(w.times(), limitAt(AT, AT + 1000));
    assert.equal(JSON.parse(w.bytes()[LEDGER_FILE] ?? "{}").files[key].offset, 3);
  }
});

test("TP-19: new times with no mark stop the flush before a write", (t) => {
  const w = markWorld(t, null);
  must(w.open().flush());
  const before = w.bytes();
  const store = w.open();
  store.ledgerSet(fileKeyOf("/devin/1234/devin-usage.jsonl"), POSITION);
  store.noteTimes("devin", { uncountedAt: AT, limit: null });
  assert.deepEqual(store.flush(), { ok: false, error: { code: "internal_error", file: DAYS_FILE } });
  assert.deepEqual(w.bytes(), before);
});

// ---------------------------------------------------------------------------
// A collect pass
// ---------------------------------------------------------------------------

function devinRun(t: TestContext) {
  const { dataDir, path } = makeSandbox(t);
  mkdirSync(dataDir, { mode: 0o700 });
  const devin = path("devin-usage");
  return {
    dataDir, devin,
    log: (port: string, lines: readonly Row[]) => {
      mkdirSync(join(devin, port), { recursive: true, mode: 0o700 });
      const file = join(devin, port, "devin-usage.jsonl");
      writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
      fs.utimesSync(file, NOW / 1000, NOW / 1000);
    },
    pass: () => must(collect({
      dataDir, zone: ZONE, roots: { claude: null, codex: null, devin }, budget: DEFAULT_BUDGET,
    }, DEPS)),
    days: () => must(loadDayRows(dataDir, DEPS)),
  };
}

test("TP-9, TP-24: records from two ports add by model and local day one time, and a second pass writes nothing", (t) => {
  const w = devinRun(t);
  const old = { ...BASE, ts: "2026-09-10T08:01:00.000Z", day: "2026-09-10", runId: "old-1" };
  w.log("1234", [BASE, { ...BASE, runId: "run-2" }, old]);
  w.log("4321", [BASE, { ...BASE, runId: "run-3", countScope: undefined }]);

  const report = w.pass();
  assert.equal(report.roots.devin, "scanned");
  assert.deepEqual([report.rows.counted, report.rows.repeats, report.rows.skipped["devin_no_scope"]], [2, 1, 1]);
  assert.deepEqual(w.days().get("2026-11-03")?.models.get("devin|swe-test"), [22, 0, 0, 0, 14]);
  assert.deepEqual(w.days().get("2026-09-10")?.models.get("devin|swe-test"), [11, 0, 0, 0, 7]);
  assert.deepEqual(w.days().timesOf("devin", NOW), { uncountedAt: AT, limit: null });
  assert.equal(w.pass().filesWritten, 0);
});

test("TP-24: an unsafe folder is not read and sets no mark until it is repaired, and no folder leaves no trace", (t) => {
  const w = devinRun(t);
  assert.equal("devin" in w.pass().roots, false);
  w.log("1234", [BASE]);
  fs.chmodSync(w.devin, 0o777);
  assert.equal(w.pass().roots.devin, "unsafe");
  assert.equal(w.days().hasMark("devin"), false);
  fs.chmodSync(w.devin, 0o700);
  assert.equal(w.pass().rows.counted, 1);
  assert.equal(w.days().hasMark("devin"), true);
});
