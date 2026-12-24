import "./isolate.ts";

// Tests for the Devin records of Subswitch: what one record gives, and the times
// that the store keeps in the Devin mark. All records are made up.

import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type CollectInput, DEFAULT_BUDGET, collect, devinRootStateOf } from "../src/collect.ts";
import { JOURNAL_FILE } from "../src/commit.ts";
import { MODEL_NAME_MAX, ROUTE_MAX_MODELS_PER_MONTH, type Result, TOKEN_BUCKETS, TOKEN_MAX } from "../src/core.ts";
import { DAYS_FILE, NO_ROUTE_TIMES, type RouteTimes } from "../src/days.ts";
import { type FsDeps, defaultDeps } from "../src/fsafe.ts";
import { type Row, readRows } from "../src/lines.ts";
import { zoneNamed } from "../src/periods.ts";
import { type DevinEntry, UNKNOWN_FOLDER, parseDevinRow } from "../src/sources.ts";
import { LEDGER_FILE, Store, fileKeyOf, loadDayRows, slotOf } from "../src/store.ts";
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

function bytesOf(dataDir: string): Readonly<Record<string, string>> {
  return Object.fromEntries(readdirSync(dataDir).sort().map((name) => [name, readFileSync(join(dataDir, name), "utf8")]));
}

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
    bytes: () => bytesOf(dataDir),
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
  const tryPass = (patch: Partial<CollectInput> = {}) => collect({
    dataDir, zone: ZONE, roots: { claude: null, codex: null, devin }, budget: DEFAULT_BUDGET, ...patch,
  }, DEPS);
  return {
    dataDir, devin,
    log: (port: string, lines: readonly Row[], name = "devin-usage.jsonl") => {
      mkdirSync(join(devin, port), { recursive: true, mode: 0o700 });
      const file = join(devin, port, name);
      writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
      fs.utimesSync(file, NOW / 1000, NOW / 1000);
      return file;
    },
    tryPass,
    pass: (patch: Partial<CollectInput> = {}) => must(tryPass(patch)),
    json: (name: string) => JSON.parse(readFileSync(join(dataDir, name), "utf8")),
    bytes: () => bytesOf(dataDir),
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

function line(id: number, patch: Row = {}, at = AT): Row {
  const ts = new Date(at).toISOString();
  return { ...BASE, ts, day: ts.slice(0, 10), runId: `run-${id}`, ...patch };
}

const OLD_AT = Date.parse("2026-09-10T08:01:00.000Z");
const USE = [11, 0, 0, 0, 7];
const REPORTED = { outcome: "quota", limitBasis: "reported", retryAfterSeconds: 60 };
const REPORTED_LIMIT = { at: AT, retryAt: AT + 60_000 };

test("TP-2: a pass skips unsafe Devin files and folders, a changed file and a line that is too long", (t) => {
  const w = devinRun(t);
  mkdirSync(w.devin, { mode: 0o700 });
  w.pass();
  w.log("1234", [line(1), line(2, { model: "m".repeat(5 * 1024) })]);
  fs.chmodSync(w.log("2001", [line(3)]), 0o640);
  fs.linkSync(w.log("2002", [line(4)]), join(w.dataDir, "..", "second-name"));
  const target = w.log("2003", [line(5)]);
  fs.renameSync(target, join(w.dataDir, "..", "target"));
  fs.symlinkSync(join(w.dataDir, "..", "target"), target);
  w.log("2004", [line(6)]);
  fs.chmodSync(join(w.devin, "2004"), 0o770);
  fs.truncateSync(w.log("2005", [line(7)]), 4 * 1024 * 1024 + 1);
  const changed = w.log("2006", [line(8)]);
  const spare = join(w.dataDir, "..", "spare");
  writeFileSync(spare, `${JSON.stringify(line(9))}\n`, { mode: 0o600 });

  const open = fs.openSync;
  let swapped = false;
  const mock = t.mock.method(fs, "openSync", (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    // The scan opens the file after the listing. Another file has its name then.
    if (path === changed && !swapped) {
      swapped = true;
      fs.renameSync(spare, changed);
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  let report;
  try {
    report = w.pass();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(swapped, true);
  assert.deepEqual(w.days().get("2026-11-03")?.models.get("devin|swe-test"), USE);
  assert.deepEqual([report.rows.counted, report.rows.skippedLong], [1, 1]);
  assert.ok(report.unreadable >= 5, String(report.unreadable));

  const { uid } = fs.statSync(w.devin);
  assert.equal(devinRootStateOf(w.devin, uid), "scanned");
  assert.equal(devinRootStateOf(w.devin, uid + 1), "unsafe");
});

test("TP-3: each source has its own 64 ports, and an invalid port is skipped", (t) => {
  const w = devinRun(t);
  for (let port = 1; port <= 66; port += 1) w.log(String(port), [line(port)]);
  w.log("70000", [line(99)]);
  const cursor = join(w.dataDir, "..", "cursor-usage");
  for (let port = 1; port <= 64; port += 1) {
    mkdirSync(join(cursor, String(port)), { recursive: true, mode: 0o700 });
    const file = join(cursor, String(port), "cursor-usage.jsonl");
    writeFileSync(file, `${JSON.stringify(line(port, { source: "result", cacheReadTokens: 0, cacheWriteTokens: 0 }))}\n`, { mode: 0o600 });
    fs.utimesSync(file, NOW / 1000, NOW / 1000);
  }
  const report = w.pass({ roots: { claude: null, codex: null, cursor, devin: w.devin } });
  assert.deepEqual([report.files, report.rows.counted, report.cursorPortsCapped], [128, 128, 0]);
  assert.deepEqual([report.rows.skipped["devin_ports_capped"], report.rows.skipped["devin_port"]], [2, 1]);
  assert.equal(report.rows.skipped["cursor_port"], undefined);
  for (const route of ["cursor", "devin"]) {
    assert.deepEqual(w.days().get("2026-11-03")?.routes.get(route), USE.map((count) => 64 * count), route);
  }
});

test("TP-3: a port folder that goes missing after the listing keeps its saved positions", (t) => {
  const w = devinRun(t);
  const file = w.log("1234", [line(1)]);
  w.pass();
  const lstat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", ((path: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (path === join(w.devin, "1234")) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return lstat(path, options);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  try {
    const report = w.pass();
    assert.deepEqual([report.files, report.unreadable], [0, 1]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(fileKeyOf(file) in w.json(LEDGER_FILE).files);
  assert.equal(w.pass().filesRead, 0);
});

test("TP-4, TP-9: eight files keep their positions through a rotation, and a lost ledger adds nothing", (t) => {
  const w = devinRun(t);
  const name = (index: number) => index === 0 ? "devin-usage.jsonl" : `devin-usage.${index}.jsonl`;
  const path = (index: number) => join(w.devin, "1234", name(index));
  for (let index = 0; index < 8; index += 1) w.log("1234", [line(index)], name(index));
  assert.equal(w.pass().rows.counted, 8);

  fs.renameSync(path(7), join(w.dataDir, "..", "removed"));
  for (let index = 6; index >= 0; index -= 1) fs.renameSync(path(index), path(index + 1));
  w.log("1234", [line(8)]);
  const rotated = w.pass().rows;
  assert.deepEqual([rotated.counted, rotated.repeats], [1, 0]);

  fs.unlinkSync(join(w.dataDir, LEDGER_FILE));
  const replayed = w.pass().rows;
  assert.deepEqual([replayed.counted, replayed.repeats], [0, 8]);
  assert.deepEqual(w.days().get("2026-11-03")?.routes.get("devin"), USE.map((count) => 9 * count));
});

test("TP-4: a reused inode starts at zero, and a Cursor position with the same inode is not used", (t) => {
  const w = devinRun(t);
  const file = w.log("1234", [line(1)]);
  const { size, dev, ino, birthtimeMs } = fs.statSync(file);
  const setup = { zone: ZONE, nowMs: NOW, backfillKeys: 10, readCursor: true, readDevin: true };
  const store = must(Store.open(w.dataDir, setup, DEPS));
  const position = { dev, ino, size, offset: size, codex: null };
  store.ledgerSet(fileKeyOf(file), { ...position, provider: "devin", mtimeMs: 1 });
  store.ledgerSet(fileKeyOf("/cursor/1234/cursor-usage.jsonl"), { ...position, provider: "cursor", offset: 5, mtimeMs: NOW });
  must(store.flush());
  const mtime = Math.max(NOW, Math.ceil(birthtimeMs) + 1000) / 1000;
  fs.utimesSync(file, mtime, mtime);

  assert.equal(w.pass().rows.counted, 1);
  assert.equal(w.pass().filesRead, 0);
  const saved = must(Store.open(w.dataDir, setup, DEPS));
  assert.equal(saved.ledgerGetSubswitch("devin", dev, ino)?.offset, size);
  assert.equal(saved.ledgerGetSubswitch("cursor", dev, ino)?.offset, 5);
});

test("TP-8: refused counts add no sum and stop no pass", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1, { cacheReadTokens: 12, totalTokens: 18 }), line(2, { inputTokens: TOKEN_MAX + 1 }), line(3)]);
  const first = w.pass();
  assert.deepEqual([first.rows.counted, first.rows.skipped["bad_token"]], [1, 2]);
  w.log("4321", [line(4)]);
  assert.equal(w.pass().rows.counted, 1);
  assert.deepEqual(w.days().get("2026-11-03")?.routes.get("devin"), USE.map((count) => 2 * count));
});

test("TP-12: an estimate past the month cap of names stays an estimate", (t) => {
  const w = devinRun(t);
  const names = Array.from({ length: ROUTE_MAX_MODELS_PER_MONTH }, (_, index) => line(index, { model: `swe-${index}` }));
  w.log("1234", [...names, line(100, { model: "late", source: "estimate" }), line(101, { model: "late" })]);
  assert.equal(w.pass().rows.counted, ROUTE_MAX_MODELS_PER_MONTH + 2);
  const models = w.days().get("2026-11-03")?.models;
  assert.deepEqual(models?.get("devin|other:estimate"), USE);
  assert.deepEqual(models?.get("devin|other"), USE);
  assert.equal([...models?.keys() ?? []].some((key) => key.includes("late")), false);
});

test("TP-14: a reported limit stays with refused counts and from before the horizon", (t) => {
  const refused = devinRun(t);
  refused.log("1234", [line(1, { ...REPORTED, inputTokens: -1 })]);
  assert.equal(refused.pass().rows.counted, 0);
  assert.deepEqual(refused.days().timesOf("devin", NOW), { uncountedAt: AT, limit: REPORTED_LIMIT });

  const old = devinRun(t);
  const limit = { at: OLD_AT, retryAt: OLD_AT + 60_000 };
  old.log("1234", [line(1, REPORTED, OLD_AT)]);
  old.pass();
  assert.deepEqual(old.days().timesOf("devin", NOW), { uncountedAt: null, limit });
  // The mark is there now, so only the live scan reads this record.
  const later = { at: OLD_AT + 1000, retryAt: OLD_AT + 61_000 };
  old.log("4321", [line(2, REPORTED, OLD_AT + 1000)]);
  assert.equal(old.pass().rows.beforeHorizon, 1);
  assert.deepEqual(old.days().timesOf("devin", NOW), { uncountedAt: null, limit: later });
});

test("TP-14: a full day adds no sum, and it keeps the limit and the sign", (t) => {
  const w = devinRun(t);
  const store = must(Store.open(w.dataDir, { zone: ZONE, nowMs: NOW, backfillKeys: 10, readDevin: true }, DEPS));
  const tokens = must(parseDevinRow(BASE, NOW)).tokens;
  assert.ok(tokens !== null);
  for (let index = 0; index < 100_000; index += 1) {
    const added = store.applyDevin(1234, Buffer.alloc(0), { at: AT, model: "swe-test", runId: `full-${index}`, tokens });
    assert.ok(added.ok && added.value === "added");
  }
  must(store.finishBackfill(false));
  must(store.flush());
  const before = w.days().get("2026-11-03")?.routes.get("devin");
  w.log("1234", [line(1, REPORTED)]);

  const { rows } = w.pass();
  assert.deepEqual([rows.counted, rows.skipped["devin_day_full"]], [0, 1]);
  assert.deepEqual(w.days().get("2026-11-03")?.routes.get("devin"), before);
  assert.deepEqual(w.days().timesOf("devin", NOW), { uncountedAt: AT, limit: REPORTED_LIMIT });
});

test("TP-19: a damaged Devin dedupe day stops the pass before a write", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1)]);
  w.pass();
  const name = "devin-dedupe-2026-11-03.json";
  writeFileSync(join(w.dataDir, name), JSON.stringify({ version: 2, entries: { invalid: [] } }), { mode: 0o600 });
  w.log("4321", [line(2, REPORTED)]);
  const before = w.bytes();
  assert.deepEqual(w.tryPass(), { ok: false, error: { code: "store_corrupt", file: name } });
  assert.deepEqual(w.bytes(), before);
});

test("TP-20: a deleted days file gets its times from the logs and its estimates from the buckets", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1, { source: "estimate" }), line(2, { ...REPORTED, source: "estimate" })]);
  w.pass();
  const saved = { days: w.days().get("2026-11-03"), times: w.days().timesOf("devin", NOW) };
  assert.deepEqual(saved.days?.models.get("devin|swe-test:estimate"), USE);
  assert.deepEqual(saved.times, { uncountedAt: AT, limit: REPORTED_LIMIT });

  fs.unlinkSync(join(w.dataDir, DAYS_FILE));
  assert.equal(w.pass().rows.counted, 0);
  assert.deepEqual({ days: w.days().get("2026-11-03"), times: w.days().timesOf("devin", NOW) }, saved);
});

test("TP-20: a backfill that stops at its limit still sets the mark with its times", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1, {}, OLD_AT), line(2, REPORTED, OLD_AT + 1000)]);
  assert.deepEqual(w.pass({ maxBackfillKeys: 1 }).backfill, { ran: true, files: 1, rows: 1, cut: true });
  assert.equal(w.days().hasMark("devin"), true);
  assert.notEqual(w.days().cutThrough, null);
  assert.deepEqual(w.days().timesOf("devin", NOW).limit, { at: OLD_AT + 1000, retryAt: OLD_AT + 61_000 });
});

test("TP-22: a day with stored Devin replies of an older version gets no Devin sum, and other days count", (t) => {
  const w = devinRun(t);
  const older = must(Store.open(w.dataDir, { zone: ZONE, nowMs: NOW, backfillKeys: 10 }, DEPS));
  assert.equal(must(older.applyClaude("msg_devin_reply|proxy", [slotOf(AT), "swe-test", UNKNOWN_FOLDER, 11, 0, 0, 0, 7])), "added");
  must(older.finishBackfill(false));
  must(older.flush());
  const replies = "dedupe-2026-11-03.json";
  const before = w.bytes()[replies];
  assert.ok(before?.includes("msg_devin_reply"));

  const dayBefore = AT - 86_400_000;
  w.log("1234", [line(1), line(2, REPORTED), line(3, {}, dayBefore)]);
  const { rows } = w.pass();
  assert.deepEqual([rows.counted, rows.skipped["devin_stored_reply"]], [1, 2]);
  const days = w.days();
  assert.deepEqual([...days.get("2026-11-03")?.models ?? []], [["proxy|swe-test", USE]]);
  assert.deepEqual([...days.get("2026-11-02")?.models ?? []], [["devin|swe-test", USE]]);
  assert.deepEqual(days.timesOf("devin", NOW), { uncountedAt: AT, limit: REPORTED_LIMIT });
  assert.equal(w.bytes()[replies], before);
});

test("TP-23: before the horizon, proxy use of the requested model on a date keeps Devin out of that date", (t) => {
  const w = devinRun(t);
  const proxyDay = { routes: { proxy: USE }, models: { "proxy|swe-test": USE } };
  writeFileSync(join(w.dataDir, DAYS_FILE), JSON.stringify({ version: 2, marks: MARKS, days: { "2026-09-10": proxyDay } }), { mode: 0o600 });
  const nextDay = OLD_AT + 86_400_000;
  w.log("1234", [
    line(1, { resolvedModel: "swe-other" }, OLD_AT), line(2, { source: "estimate" }, OLD_AT),
    line(3, { model: "swe-new" }, OLD_AT), line(4, { resolvedModel: "swe-other" }, nextDay),
  ]);
  w.pass();
  assert.deepEqual([...w.days().get("2026-09-10")?.models ?? []], [["devin|swe-new", USE], ["proxy|swe-test", USE]]);
  assert.deepEqual([...w.days().get("2026-09-11")?.models ?? []], [["devin|swe-other", USE]]);
  assert.deepEqual(w.days().timesOf("devin", NOW), { uncountedAt: OLD_AT, limit: null });
});
