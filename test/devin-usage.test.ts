import "./isolate.ts";

// Tests for the Devin records of Subswitch: what one record gives, and the times
// that the store keeps in the Devin mark. All records are made up.

import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { type CollectInput, DEFAULT_BUDGET, collect, devinRootStateOf } from "../src/collect.ts";
import { JOURNAL_FILE } from "../src/commit.ts";
import { MODEL_NAME_MAX, PROMPT_MODELS_MAX, ROUTE_MAX_MODELS_PER_MONTH, type Result, TOKEN_BUCKETS, TOKEN_MAX } from "../src/core.ts";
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
    seen.push([model, columnsOf(result.value), skip, uncounted, limit]);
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
    ["swe-test:estimate", null, "devin_error", true, { at: AT, retryAt: AT + 1000 }],
    ["swe-test", use, null, false, { at: AT, retryAt: AT + 86_400_000 }],
    ["swe-test:estimate", null, null, false, null],
    ["swe-test:estimate", null, null, false, null],
    ["swe-test", null, "bad_token", true, { at: AT, retryAt: null }],
    ["swe-test", null, null, false, null],
    ["swe-test", null, "bad_field", true, null],
    ["swe-test", null, "bad_field", true, null],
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
    assert.equal(must(parseDevinRow(Object.assign(Object.create({ [field]: value }), own), NOW)).skip, "bad_field", field);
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
    ["no cache", { thoughtTokens: 7 }, [11, 0, 0, 0, 7], false],
    ["more thought tokens than output", { thoughtTokens: 90 }, [11, 0, 0, 0, 7], true],
    ["no cache and a total of the sum", { totalTokens: 18 }, [11, 0, 0, 0, 7], false],
    ["no cache and a total above the sum", { totalTokens: 108 }, [11, 0, 0, 0, 7], true],
    ["a cache above the input and a total that fits no case", { cacheReadTokens: 12, totalTokens: 99 }, [11, 0, 0, 12, 7], true],
    ["the total holds the cache in the input", { cacheReadTokens: 5, cacheWriteTokens: 3, totalTokens: 18, thoughtTokens: 7 }, [3, 3, 0, 5, 7], false],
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

test("a record gives the cache share only with a valid cache read count and a full sum", () => {
  for (const [patch, unknown] of [
    [{}, true], [{ cacheReadTokens: 0 }, false], [{ cacheReadTokens: 5, totalTokens: 18 }, false],
    [{ cacheReadTokens: 5 }, true], [{ cacheReadTokens: null }, true], [{ inputTokens: 0, outputTokens: 0 }, false],
  ] as const) {
    assert.equal(parsed(patch).cacheUnknown, unknown, JSON.stringify(patch));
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
    [{ resolvedModel: "work/project" }, "swe-test"],
    [{ resolvedModel: "name@example.invalid", model: "work/project" }, "other"],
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
  return { ...NO_ROUTE_TIMES, limit: { at, retryAt } };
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
    cutThrough: "2026-10-25", later_field: 7, last_uncounted_at: AT, cache_unknown_at: null, limit_at: null, limit_retry_at: null,
  });

  const again = w.open();
  again.noteTimes("devin", { uncountedAt: AT - 1000, limit: null });
  again.noteTimes("devin", NO_ROUTE_TIMES);
  assert.equal(must(again.flush()).written, 0);
  assert.deepEqual(w.times(), { ...NO_ROUTE_TIMES, uncountedAt: AT });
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

const CLAUDE_REPLY: Row = {
  type: "assistant", timestamp: AT_ISO, cwd: "/work/alpha", requestId: "req_a",
  message: { id: "msg_a", model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 5 } },
};
// The use that `addOthers` adds to 2026-11-03: the reply, and the four Codex counts.
const OTHER_ROWS = 5;
const OTHER_USE = { claude: [10, 0, 0, 0, 5], codex: [1300, 0, 0, 850, 255] };

const LATER = Date.parse("2027-01-02T12:00:00Z");
const LATER_HORIZON = Date.parse("2026-12-25T00:00:00Z");

function devinRun(t: TestContext) {
  const { dataDir, path } = makeSandbox(t);
  mkdirSync(dataDir, { mode: 0o700 });
  const devin = path("devin-usage");
  let others: Pick<CollectInput["roots"], "claude" | "codex"> = { claude: null, codex: null };
  const tryPass = (patch: Partial<CollectInput> = {}) => collect({
    dataDir, zone: ZONE, roots: { ...others, devin }, budget: DEFAULT_BUDGET, ...patch,
  }, DEPS);
  const putOther = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    fs.utimesSync(file, NOW / 1000, NOW / 1000);
  };
  return {
    dataDir, devin,
    // One Claude reply and one Codex session. The passes after this call read them too.
    addOthers: () => {
      others = { claude: path("src-claude"), codex: path("src-codex") };
      putOther(join(path("src-claude"), "-work-proj", "sess-a.jsonl"), `${JSON.stringify(CLAUDE_REPLY)}\n`);
      putOther(join(path("src-codex"), "2026", "11", "03", "rollout-a.jsonl"),
        readFileSync(join(import.meta.dirname, "fixtures", "codex-basic.jsonl"), "utf8"));
    },
    log: (port: string, lines: readonly Row[], name = "devin-usage.jsonl") => {
      mkdirSync(join(devin, port), { recursive: true, mode: 0o700 });
      const file = join(devin, port, name);
      writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
      fs.utimesSync(file, NOW / 1000, NOW / 1000);
      return file;
    },
    tryPass,
    // A pass at a time when the records of 2026-11-03 are before the horizon.
    laterPass: () => must(collect({ dataDir, zone: ZONE, roots: { ...others, devin }, budget: DEFAULT_BUDGET }, { ...DEPS, nowMs: () => LATER })),
    laterSign: () => must(loadDayRows(dataDir, DEPS)).timesOf("devin", LATER).uncountedAt,
    pass: (patch: Partial<CollectInput> = {}) => must(tryPass(patch)),
    json: (name: string) => JSON.parse(readFileSync(join(dataDir, name), "utf8")),
    bytes: () => bytesOf(dataDir),
    days: () => must(loadDayRows(dataDir, DEPS)),
    signs: () => {
      const { uncountedAt, limit } = must(loadDayRows(dataDir, DEPS)).timesOf("devin", NOW);
      return { uncountedAt, limit };
    },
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
  assert.deepEqual(w.signs(), { uncountedAt: AT, limit: null });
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

test("TP-2: a pass skips unsafe Devin files and folders, a changed file and a line that is too long, and counts the other providers", (t) => {
  const w = devinRun(t);
  mkdirSync(w.devin, { mode: 0o700 });
  w.pass();
  w.addOthers();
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
  assert.partialDeepStrictEqual(Object.fromEntries(w.days().get("2026-11-03")?.routes ?? []), OTHER_USE);
  assert.deepEqual([report.rows.counted, report.rows.skippedLong], [1 + OTHER_ROWS, 1]);
  assert.ok(report.unreadable >= 5, String(report.unreadable));
  assert.deepEqual([report.rows.skipped["devin_unread"], w.signs().uncountedAt], [1, NOW]);

  const { uid } = fs.statSync(w.devin);
  assert.equal(devinRootStateOf(w.devin, uid), "scanned");
  assert.equal(devinRootStateOf(w.devin, uid + 1), "unsafe");
});

test("a file or folder that a pass cannot read sets a code until it is repaired", (t) => {
  const outside = (w: ReturnType<typeof devinRun>) => join(w.dataDir, "..", "outside");
  const moveAndLink = (path: string, to: string) => {
    fs.renameSync(path, to);
    fs.symlinkSync(to, path);
    return () => {
      fs.unlinkSync(path);
      fs.renameSync(to, path);
    };
  };
  const cases: Readonly<Record<string, (w: ReturnType<typeof devinRun>, file: string, port: string) => () => void>> = {
    "file mode": (_w, file) => (fs.chmodSync(file, 0o640), () => fs.chmodSync(file, 0o600)),
    "second name": (w, file) => (fs.linkSync(file, outside(w)), () => fs.unlinkSync(outside(w))),
    "linked file": (w, file) => moveAndLink(file, outside(w)),
    "large file": (_w, file) => {
      const { size } = fs.statSync(file);
      fs.truncateSync(file, 4 * 1024 * 1024 + 1);
      return () => fs.truncateSync(file, size);
    },
    "folder mode": (_w, _file, port) => (fs.chmodSync(port, 0o770), () => fs.chmodSync(port, 0o700)),
    "linked folder": (w, _file, port) => moveAndLink(port, outside(w)),
    "too many ports": (w) => {
      const extra = Array.from({ length: 64 }, (_, index) => join(w.devin, String(3000 + index)));
      for (const path of extra) mkdirSync(path, { mode: 0o700 });
      return () => extra.forEach((path) => fs.rmdirSync(path));
    },
  };
  for (const [name, breakIt] of Object.entries(cases)) {
    const w = devinRun(t);
    w.log("1234", [line(1)]);
    w.pass();
    const file = w.log("2001", [line(2)]);
    const repair = breakIt(w, file, join(w.devin, "2001"));
    assert.equal(w.pass().rows.skipped["devin_unread"], 1, name);
    assert.equal(w.signs().uncountedAt, null, name);
    repair();
    assert.equal(w.pass().rows.skipped["devin_unread"], undefined, name);
    assert.deepEqual(w.days().get("2026-11-03")?.routes.get("devin"), USE.map((count) => 2 * count), name);
  }
});

test("a pass that stops at its byte limit sets the code until a later pass reads the rest", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1), line(2)]);
  assert.equal(w.pass({ budget: { ...DEFAULT_BUDGET, bytes: JSON.stringify(line(1)).length + 1 } }).rows.skipped["devin_unread"], 1);
  assert.equal(w.pass().rows.skipped["devin_unread"], undefined);
  assert.equal(w.signs().uncountedAt, null);
});

test("a line that gives no use sets the sign at the file time, or at its own time if that is known", (t) => {
  const mtimeMs = NOW - 3 * 86_400_000;
  const at = mtimeMs - 1000;
  const good = JSON.stringify(line(1, {}, at));
  const { outcome: _outcome, ...noOutcome } = line(2, {}, at);
  for (const [name, text, expected] of [
    ["good line", good, null],
    ["line too long", JSON.stringify(line(2, { model: "m".repeat(5 * 1024) }, at)), mtimeMs],
    ["broken line", `${good.slice(0, -5)}`, mtimeMs],
    ["no object", '["outcome"]', mtimeMs],
    ["no outcome", JSON.stringify(noOutcome), mtimeMs],
    ["later version", JSON.stringify(line(2, { v: 2 }, at)), mtimeMs],
    ["bad time", JSON.stringify(line(2, { ts: "soon" }, at)), mtimeMs],
    ["unknown outcome", JSON.stringify(line(2, { outcome: "timeout" }, at)), at],
  ] as const) {
    const w = devinRun(t);
    const file = w.log("1234", []);
    writeFileSync(file, `${good}\n${text}\n`);
    fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    w.pass();
    assert.equal(w.signs().uncountedAt, expected, name);
  }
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

test("TP-8: refused counts add no sum and stop no pass of any provider", (t) => {
  const w = devinRun(t);
  w.addOthers();
  w.log("1234", [line(1, { cacheReadTokens: 12, totalTokens: 18 }), line(2, { inputTokens: TOKEN_MAX + 1 }), line(3)]);
  const first = w.pass();
  assert.deepEqual([first.rows.counted, first.rows.skipped["bad_token"]], [1 + OTHER_ROWS, 2]);
  w.log("4321", [line(4)]);
  assert.equal(w.pass().rows.counted, 1);
  assert.deepEqual(Object.fromEntries(w.days().get("2026-11-03")?.routes ?? []), {
    ...OTHER_USE, devin: USE.map((count) => 2 * count),
  });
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
  assert.deepEqual(refused.signs(), { uncountedAt: AT, limit: REPORTED_LIMIT });

  const old = devinRun(t);
  const limit = { at: OLD_AT, retryAt: OLD_AT + 60_000 };
  old.log("1234", [line(1, REPORTED, OLD_AT)]);
  old.pass();
  assert.deepEqual(old.signs(), { uncountedAt: null, limit });
  // The mark is there now, so only the live scan reads this record, and no pass can count it.
  const later = { at: OLD_AT + 1000, retryAt: OLD_AT + 61_000 };
  old.log("4321", [line(2, REPORTED, OLD_AT + 1000)]);
  assert.equal(old.pass().rows.beforeHorizon, 1);
  assert.deepEqual(old.signs(), { uncountedAt: OLD_AT + 1000, limit: later });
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
  assert.deepEqual(w.signs(), { uncountedAt: AT, limit: REPORTED_LIMIT });
});

test("TP-19: a damaged Devin dedupe day stops the pass for all providers before a write", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1)]);
  w.pass();
  const name = "devin-dedupe-2026-11-03.json";
  writeFileSync(join(w.dataDir, name), JSON.stringify({ version: 2, entries: { invalid: [] } }), { mode: 0o600 });
  w.log("4321", [line(2, REPORTED)]);
  w.addOthers();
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
  assert.deepEqual(w.signs(), { uncountedAt: AT, limit: REPORTED_LIMIT });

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
  assert.equal(w.signs().uncountedAt, OLD_AT + 1000);
});

test("a backfill that does not read a whole file sets the sign up to the horizon or the file time", (t) => {
  const horizonMs = Date.parse("2026-10-25T00:00:00Z");
  for (const [mtimeMs, expected] of [[NOW, horizonMs - 1], [OLD_AT + 5000, OLD_AT + 5000]] as const) {
    const w = devinRun(t);
    const file = w.log("1234", [line(1, {}, OLD_AT)]);
    fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    assert.equal(w.pass({ maxBackfillBytes: 1 }).backfill.cut, true);
    assert.equal(w.signs().uncountedAt, expected);
  }

  const refused = devinRun(t);
  const file = refused.log("1234", [line(1)]);
  fs.chmodSync(file, 0o640);
  refused.pass();
  assert.equal(refused.signs().uncountedAt, horizonMs - 1);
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
  assert.deepEqual(w.signs(), { uncountedAt: AT, limit: REPORTED_LIMIT });
  assert.equal(w.bytes()[replies], before);

  const signs = w.signs();
  fs.unlinkSync(join(w.dataDir, DAYS_FILE));
  assert.equal(w.pass().rows.counted, 0);
  assert.deepEqual(w.signs(), signs);
  assert.deepEqual([...w.days().get("2026-11-02")?.models ?? []], [["devin|swe-test", USE]]);
});

// The 0.14.0 source made this folder from one counted record and a stored reply of the same day.
test("a return from 0.14.0 keeps the counted use one time and adds no new record of that day", (t) => {
  const w = devinRun(t);
  const saved: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "devin-0.14.0-data.json"), "utf8"));
  assert.ok(typeof saved === "object" && saved !== null);
  for (const [name, body] of Object.entries(saved)) writeFileSync(join(w.dataDir, name), JSON.stringify(body), { mode: 0o600 });
  const assertUse = (): void => {
    assert.deepEqual([...w.days().get("2026-11-03")?.routes ?? []], [["devin", USE], ["proxy", USE]]);
    assert.equal(w.signs().uncountedAt, AT + 1000);
  };

  w.log("1234", [line(1), line(2, {}, AT + 1000)]);
  for (const lost of [null, LEDGER_FILE, DAYS_FILE]) {
    if (lost !== null) fs.unlinkSync(join(w.dataDir, lost));
    const { rows } = w.pass();
    assert.deepEqual([rows.counted, rows.repeats, rows.skipped["devin_stored_reply"]], [0, 1, 1], String(lost));
    assertUse();
  }

  // The records are before the horizon now, so only the backfill reads them.
  fs.unlinkSync(join(w.dataDir, DAYS_FILE));
  w.laterPass();
  assert.deepEqual([...w.days().get("2026-11-03")?.routes ?? []], [["devin", USE], ["proxy", USE]]);
  assert.equal(w.laterSign(), LATER_HORIZON - 1);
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
  assert.deepEqual(w.signs(), { uncountedAt: OLD_AT, limit: null });
});

// ---------------------------------------------------------------------------
// The prompts
// ---------------------------------------------------------------------------

function promptsOf(w: ReturnType<typeof devinRun>, date = "2026-11-03"): Readonly<Record<string, readonly number[]>> {
  return Object.fromEntries([...w.days().promptsOn(date)].map(([model, count]) => [model, [count.prompts, count.withoutCount]]));
}

test("each prompt counts one time by model and local day, also when its record adds no tokens", (t) => {
  const w = devinRun(t);
  const records = [
    line(1), line(2, { countScope: undefined }), line(3, { source: "estimate" }), line(4, { source: "estimate", outcome: "error" }),
    line(5, REPORTED), line(6, { inputTokens: -1 }), line(7, { model: "glm", countScope: "session" }),
    line(8, { outcome: "later_outcome" }), line(9, { source: "later_source" }),
  ];
  w.log("1234", records);
  // 03:00 UTC is still the day before in New York.
  const night = Date.parse("2026-11-03T03:00:00Z");
  w.log("4321", [...records, line(10, { countScope: undefined }, night), line(11, { countScope: undefined }, OLD_AT)]);

  const check = (step: string): void => {
    assert.deepEqual(promptsOf(w), { "swe-test": [6, 4], glm: [1, 1] }, step);
    assert.deepEqual(promptsOf(w, "2026-11-02"), { "swe-test": [1, 1] }, step);
    assert.deepEqual(promptsOf(w, "2026-09-10"), { "swe-test": [1, 1] }, step);
    assert.deepEqual(w.days().get("2026-11-03")?.routes.get("devin"), USE.map((count) => 3 * count), step);
    assert.equal(w.days().get("2026-11-02"), undefined, step);
  };
  w.pass();
  check("first");
  assert.equal(w.pass().filesWritten, 0);
  for (const lost of [LEDGER_FILE, DAYS_FILE]) {
    fs.unlinkSync(join(w.dataDir, lost));
    w.pass();
    check(lost);
  }
  // With no log, only the dedupe days can give the prompts back.
  for (const port of ["1234", "4321"]) fs.unlinkSync(join(w.devin, port, "devin-usage.jsonl"));
  fs.unlinkSync(join(w.dataDir, DAYS_FILE));
  w.pass();
  assert.deepEqual(promptsOf(w), { "swe-test": [6, 4], glm: [1, 1] });
});

test("a limit that stops the start is no prompt, and it still sets the limit", (t) => {
  const start = { ...REPORTED, source: "estimate", countScope: undefined, inputTokens: 0, outputTokens: 0 };
  const w = devinRun(t);
  w.log("1234", [line(1, start), line(2, { ...start, limitBasis: "empty_reply" }), line(3, start, OLD_AT)]);
  w.pass();
  assert.deepEqual(promptsOf(w), {});
  assert.deepEqual(promptsOf(w, "2026-09-10"), {});
  assert.deepEqual(w.signs(), { uncountedAt: null, limit: REPORTED_LIMIT });
  // The live scan reads this record from before the horizon. It hides no prompt.
  w.log("4321", [line(4, start, OLD_AT + 1000)]);
  w.pass();
  assert.deepEqual(w.signs(), { uncountedAt: null, limit: REPORTED_LIMIT });

  // These prompts were sent: a limit after the text, a count from Devin, and an end with no limit.
  const sent = devinRun(t);
  sent.log("1234", [
    line(1, { ...start, inputTokens: 1 }), line(2, { ...start, source: "acp", countScope: "prompt" }),
    line(3, { ...start, outcome: "error", limitBasis: undefined }), line(4, { ...start, totalTokens: 5 }),
  ]);
  sent.pass();
  assert.deepEqual(promptsOf(sent), { "swe-test": [4, 4] });
});

test("a prompt before the horizon counts from its log after the days file is lost, and its bucket use stays the same", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1), line(2, { countScope: undefined })]);
  w.pass();
  fs.unlinkSync(join(w.dataDir, DAYS_FILE));
  w.laterPass();
  assert.deepEqual(promptsOf(w), { "swe-test": [2, 1] });
  assert.deepEqual(w.days().get("2026-11-03")?.routes.get("devin"), USE);
});

test("a lost days file sets the sign up to the horizon, because a rotated log cannot give its prompts back", (t) => {
  for (const record of [line(1, { source: "estimate" }), line(1, { countScope: undefined })]) {
    const w = devinRun(t);
    w.log("1234", [record]);
    w.pass();
    w.log("1234", []);
    w.laterPass();
    assert.deepEqual(promptsOf(w), { "swe-test": [1, 1] });
    fs.unlinkSync(join(w.dataDir, DAYS_FILE));
    w.laterPass();
    assert.deepEqual(promptsOf(w), {});
    assert.equal(w.laterSign(), LATER_HORIZON - 1);
    assert.equal(w.laterPass().filesWritten, 0);
  }

  const fresh = devinRun(t);
  fresh.log("1234", [line(1)]);
  fresh.pass();
  assert.equal(fresh.signs().uncountedAt, null);
});

test("with no Devin folder, a lost days file gets its prompts from the dedupe days, and a store with no Devin use gets no mark", (t) => {
  const w = devinRun(t);
  w.addOthers();
  w.log("1234", [line(1, { source: "estimate" }), line(2, { countScope: undefined })]);
  w.pass();
  const use = w.days().get("2026-11-03");
  fs.renameSync(w.devin, `${w.devin}-away`);
  fs.unlinkSync(join(w.dataDir, DAYS_FILE));
  w.pass();
  assert.deepEqual(promptsOf(w), { "swe-test": [2, 2] });
  assert.deepEqual(w.days().get("2026-11-03"), use);
  assert.notEqual(w.signs().uncountedAt, null);
  assert.equal(w.pass().filesWritten, 0);
  fs.renameSync(`${w.devin}-away`, w.devin);
  w.pass();
  assert.deepEqual(promptsOf(w), { "swe-test": [2, 2] });

  const plain = devinRun(t);
  plain.addOthers();
  plain.pass();
  fs.unlinkSync(join(plain.dataDir, DAYS_FILE));
  plain.pass();
  assert.equal(plain.days().hasMark("devin"), false);
});

test("a rebuild that cannot read the Devin folder leaves its old logs to the first pass that can, and counts each prompt once", (t) => {
  const away = {
    missing: (dir: string) => { fs.renameSync(dir, `${dir}-away`); return () => fs.renameSync(`${dir}-away`, dir); },
    unsafe: (dir: string) => { fs.chmodSync(dir, 0o777); return () => fs.chmodSync(dir, 0o700); },
  };
  for (const hide of Object.values(away)) {
    for (const late of [false, true]) {
      const w = devinRun(t);
      w.addOthers();
      w.log("1234", [line(1, {}, OLD_AT), line(2, { source: "estimate" }, OLD_AT), line(3), line(4, { countScope: undefined })]);
      w.pass();
      const stateOf = () => w.days().dates().map((date) => [date, w.days().get(date), w.days().promptsOn(date)]);
      const saved = stateOf();
      const show = hide(w.devin);
      fs.unlinkSync(join(w.dataDir, DAYS_FILE));
      w.pass();
      assert.deepEqual(promptsOf(w), { "swe-test": [2, 1] });
      assert.notEqual(w.signs().uncountedAt, null);
      assert.equal(w.pass().filesWritten, 0);
      show();
      const pass = late ? w.laterPass : w.pass;
      pass();
      assert.deepEqual(stateOf(), saved);
      assert.notEqual(w.laterSign(), null);
      assert.equal(pass().filesWritten, 0);
    }
  }
});

test("stored Devin use with no mark sets the sign, also when an earlier version built the days file again", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1, { countScope: undefined }, OLD_AT), line(2)]);
  w.pass();
  w.log("1234", [line(2)]);
  const { marks: { devin: _devin, ...marks }, ...file } = w.json(DAYS_FILE);
  fs.writeFileSync(join(w.dataDir, DAYS_FILE), JSON.stringify({ ...file, marks }), { mode: 0o600 });
  w.pass();
  assert.deepEqual(promptsOf(w), { "swe-test": [1, 0] });
  assert.notEqual(w.signs().uncountedAt, null);
});

test("a prompt with a stored reply of an older version counts, and its record is not in the sum", (t) => {
  const w = devinRun(t);
  const older = must(Store.open(w.dataDir, { zone: ZONE, nowMs: NOW, backfillKeys: 10 }, DEPS));
  must(older.applyClaude("msg_devin_reply|proxy", [slotOf(AT), "swe-test", UNKNOWN_FOLDER, 11, 0, 0, 0, 7]));
  must(older.finishBackfill(false));
  must(older.flush());
  w.log("1234", [line(1)]);
  for (const lost of [null, LEDGER_FILE, DAYS_FILE]) {
    if (lost !== null) fs.unlinkSync(join(w.dataDir, lost));
    assert.equal(w.pass().rows.skipped["devin_stored_reply"], 1);
    assert.deepEqual(promptsOf(w), { "swe-test": [1, 1] }, String(lost));
    assert.equal(w.days().get("2026-11-03")?.routes.has("devin"), false);
  }
});

test("a second record of a prompt adds no tokens, and it sets the sign if the first record had none", (t) => {
  const w = devinRun(t);
  w.log("1234", [line(1, { inputTokens: 0, outputTokens: 0 })]);
  w.pass();
  assert.equal(w.signs().uncountedAt, null);
  w.log("4321", [line(1)]);
  w.pass();
  assert.deepEqual(promptsOf(w), { "swe-test": [1, 1] });
  assert.equal(w.signs().uncountedAt, AT);
});

test("a day keeps the prompts of names past the cap as other", (t) => {
  const w = devinRun(t);
  w.log("1234", Array.from({ length: PROMPT_MODELS_MAX + 4 }, (_, index) => line(index, { model: `swe-${index}`, countScope: undefined })));
  w.pass();
  const prompts = promptsOf(w);
  assert.equal(Object.keys(prompts).length, PROMPT_MODELS_MAX);
  assert.deepEqual(prompts["other"], [5, 5]);
});

test("a damaged prompt count reads as absent, and the other counts stay", (t) => {
  const prompts = {
    "2026-11-03": { "swe-test": [3, 1], zero: [0, 0], more: [1, 2], text: ["1", "0"], part: [1.5, 0], "a/path": [1, 0], short: [1] },
    "2026-11-02": 7, "2026-02-31": { "swe-test": [1, 0] },
  };
  for (const [saved, expected] of [[prompts, { "swe-test": [3, 1] }], [7, {}], [null, {}]] as const) {
    const w = devinRun(t);
    const marks = { ...MARKS, devin: { cutThrough: null, prompts: saved } };
    writeFileSync(join(w.dataDir, DAYS_FILE), JSON.stringify({ version: 2, marks, days: {} }), { mode: 0o600 });
    assert.deepEqual(promptsOf(w), expected);
    assert.deepEqual(w.days().dates(), saved === prompts ? ["2026-11-03"] : []);
    w.log("1234", [line(1)]);
    w.pass();
    assert.equal(promptsOf(w)["swe-test"]?.[0], saved === prompts ? 4 : 1);
  }
});
