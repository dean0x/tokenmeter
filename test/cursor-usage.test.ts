import "./isolate.ts";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { analyze, loadBucketRows, NO_PERIOD_SLOTS } from "../src/analysis.ts";
import { collect, cursorRootStateOf, DEFAULT_BUDGET, type CollectInput } from "../src/collect.ts";
import { CHUNK_BYTES, MODEL_NAME_MAX, ROUTE_MAX_MODELS_PER_MONTH, TOKEN_MAX, rawTokens, type Result } from "../src/core.ts";
import { DAYS_FILE } from "../src/days.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { readLines, readRows } from "../src/lines.ts";
import { zoneNamed } from "../src/periods.ts";
import { UNKNOWN_FOLDER, type CursorEntry } from "../src/sources.ts";
import { DAY_MS, FILE_CAPS, LEDGER_FILE, SLOTS_PER_DAY, Store, bucketKey, bucketsFileName, dedupeFileName, fileKeyOf, horizonStartMs, loadBucketMonth, loadDayRows, slotOf } from "../src/store.ts";
import { attribute } from "../src/tasks.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-30T12:00:00Z");
const LIVE = Date.parse("2026-11-01T00:01:00Z");
const MODEL = "cursor-test";
const COLUMNS = [11, 3, 0, 5, 7];
const ENTRY: CursorEntry = {
  at: LIVE,
  model: MODEL,
  runId: "00000000-0000-4000-8000-000000000001",
  basis: "result",
  outcome: "end_turn",
  tokens: { input: 11, cacheWrite5m: 3, cacheWrite1h: 0, cacheRead: 5, output: 7 },
};
const RAW = Buffer.from('{"outcome":"end_turn"}');
const STRICT = { offset: 0, strict: true, lineCap: 4 * 1024 };
const DAY_CAP = 100_000;

function must<T>(result: Result<T, unknown>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

const ZONE = must(zoneNamed("America/New_York"));

function world(t: TestContext) {
  const sandbox = makeSandbox(t);
  mkdirSync(sandbox.dataDir, { mode: 0o700 });
  return {
    ...sandbox,
    open: (nowMs = NOW, backfillKeys = 500_000) => must(Store.open(sandbox.dataDir, { zone: ZONE, nowMs, backfillKeys, readCursor: true })),
  };
}

function put(path: string, body: string, mode = 0o600): string {
  writeFileSync(path, body, { mode });
  return path;
}

function cursorRun(t: TestContext) {
  const w = world(t);
  const cursor = w.path("cursor");
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const roots = { cursor, claude: null, codex: null };
  return {
    ...w, cursor,
    pass: (patch: Partial<CollectInput> = {}, fsDeps = deps) =>
      must(collect({ dataDir: w.dataDir, zone: ZONE, roots, budget: DEFAULT_BUDGET, ...patch }, fsDeps)),
    log: (port: string, body: string, name = "cursor-usage.jsonl", mtime = NOW) => {
      mkdirSync(w.path("cursor", port), { recursive: true, mode: 0o700 });
      const path = put(w.path("cursor", port, name), body);
      utimesSync(path, mtime / 1000, mtime / 1000);
      return path;
    },
  };
}

function usageLine(id: number, patch: Readonly<Record<string, unknown>> = {}, at = LIVE): string {
  const ts = new Date(at).toISOString();
  return JSON.stringify({
    v: 1, ts, day: ts.slice(0, 10), runId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    model: MODEL, inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3,
    source: "result", outcome: "end_turn", ...patch,
  }) + "\n";
}

test("TP-36: collect sums measured and estimated usage from two ports by model and local day", (t) => {
  const w = cursorRun(t);
  w.log("1234", usageLine(1) + usageLine(2, { source: "estimate", outcome: "error" }) + "not-json\n");
  w.log("4321", usageLine(3, { source: "estimate" }) + usageLine(4, { outcome: "error" }) +
    usageLine(5, { outcome: "error", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }));

  const report = w.pass();
  const total = COLUMNS.map((n) => 3 * n);
  assert.deepEqual([...must(loadBucketMonth(w.dataDir, "2026-11"))], [[bucketKey(slotOf(LIVE), "cursor", MODEL, UNKNOWN_FOLDER), total]]);
  assert.deepEqual(must(loadDayRows(w.dataDir)).get("2026-10-31")?.routes.get("cursor"), total);
  assert.deepEqual([report.rows.counted, report.rows.cursorEstimates, report.rows.skipped.cursor_error, report.rows.badJson], [3, 1, 2, 0]);
});

test("a Cursor model name with the shape of an address or a path is stored as other", (t) => {
  const w = cursorRun(t);
  w.log("1234", usageLine(1, { model: "name@example.invalid" }) + usageLine(2, { model: "work/project" }));
  assert.equal(w.pass().rows.counted, 2);
  assert.deepEqual([...must(loadBucketMonth(w.dataDir, "2026-11")).keys()], [bucketKey(slotOf(LIVE), "cursor", "other", UNKNOWN_FOLDER)]);
});

test("TP-37: the same run counts once in totals and the family view", (t) => {
  const w = cursorRun(t);
  const [transcript, usage] = readFileSync(join(import.meta.dirname, "fixtures", "cursor-same-run.jsonl"), "utf8").split("\n");
  assert.ok(transcript && usage);
  const claude = w.path("claude");
  mkdirSync(join(claude, "-work-quartz"), { recursive: true });
  const file = put(join(claude, "-work-quartz", "session.jsonl"), `${transcript}\n`);
  utimesSync(file, NOW / 1000, NOW / 1000);
  w.log("1234", `${usage}\n`);

  const report = w.pass({ roots: { claude, codex: null, cursor: w.cursor } });
  const rows = must(loadBucketRows(w.dataDir, NOW));
  const analysis = analyze({ nowMs: NOW, zone: ZONE, rows, samples: [], observations: [], collectState: "ok" });

  assert.deepEqual([report.rows.counted, report.rows.skipped.cursor_route], [1, 1]);
  assert.deepEqual([...must(loadDayRows(w.dataDir)).get("2026-11-03")?.routes ?? []], [["cursor", COLUMNS]]);
  assert.deepEqual(analysis.models.map(({ name, route, tokens }) => [name, route, rawTokens(tokens.month)]), [["quartz-test", "cursor", 26]]);
  assert.equal(JSON.stringify({ report, rows }).includes("CANARY-7f3e"), false);
});

test("TP-37: Cursor tokens do not affect tasks even when the folder and slot match", () => {
  const folderKey = "-work-quartz";
  const windows = ["Quartz", "Quartz review"].map((label) => ({
    label, start: LIVE, end: null, folderKeys: [folderKey], tags: {}, features: {},
  }));
  const row = { provider: "cursor", folderKey, slot: slotOf(LIVE), model: MODEL, tokens: ENTRY.tokens };
  // The overlapping windows expose a wrongly accepted row through the shared flag.
  const slots = { ...NO_PERIOD_SLOTS, cursor: NO_PERIOD_SLOTS.proxy };

  assert.deepEqual(attribute(windows, [row], slots), attribute(windows, [], slots));
});

test("TP-38: collect skips unsafe ports and files, invalid ports, and an oversize line", (t) => {
  const w = cursorRun(t);
  w.log("1234", usageLine(1) + usageLine(2, { model: "a".repeat(5 * 1024) }));
  w.log("65535", usageLine(3));
  chmodSync(w.log("2345", usageLine(4)), 0o640);
  mkdirSync(w.path("cursor", "3456"), { mode: 0o700 });
  linkSync(put(w.path("original"), usageLine(5)), w.path("cursor", "3456", "cursor-usage.jsonl"));
  w.log("4567", usageLine(6));
  chmodSync(w.path("cursor", "4567"), 0o770);
  symlinkSync(w.path("cursor", "1234"), w.path("cursor", "5678"));
  for (const port of ["0", "01234", "70000"]) w.log(port, usageLine(7));
  w.log("1234", usageLine(8), "cursor-usage.8.jsonl");

  const report = w.pass();
  assert.equal(report.roots.cursor, "scanned");
  assert.deepEqual([report.rows.counted, report.rows.skippedLong, report.skippedLinks, report.rows.skipped.cursor_port], [2, 1, 1, 3]);
  assert.ok(report.unreadable >= 3);
});

test("TP-39: collect treats a missing Cursor root as quiet and refuses an unsafe parent or root", (t) => {
  const w = cursorRun(t);
  const absent = w.pass();
  assert.deepEqual([absent.roots.cursor, absent.files, absent.unreadable], ["missing", 0, 0]);
  w.log("1234", usageLine(1));
  const direct = (cursor: string) => w.pass({ roots: { claude: null, codex: null, cursor } });
  symlinkSync(w.cursor, w.path("root-link"));
  symlinkSync(w.root, w.path("parent-link"));
  for (const path of [w.path("root-link"), w.path("parent-link", "cursor")]) {
    assert.equal(direct(path).roots.cursor, "unsafe");
  }
  chmodSync(w.root, 0o770);
  assert.equal(w.pass().roots.cursor, "unsafe");
});

test("TP-39: a safe Cursor root requires the folder owner's uid", (t) => {
  const w = cursorRun(t);
  mkdirSync(w.cursor, { mode: 0o700 });
  const { uid } = statSync(w.cursor);

  assert.equal(cursorRootStateOf(w.cursor, uid), "scanned");
  assert.equal(cursorRootStateOf(w.cursor, uid + 1), "unsafe");
});

test("TP-40: collect follows all eight inodes across rotation and dedupes after ledger loss", (t) => {
  const w = cursorRun(t);
  const name = (i: number) => i === 0 ? "cursor-usage.jsonl" : `cursor-usage.${i}.jsonl`;
  const path = (i: number) => w.path("cursor", "1234", name(i));
  for (let i = 0; i < 8; i += 1) w.log("1234", usageLine(i + 1), name(i));
  assert.equal(w.pass().rows.counted, 8);
  renameSync(path(7), w.path("removed"));
  for (let i = 6; i >= 0; i -= 1) renameSync(path(i), path(i + 1));
  w.log("1234", usageLine(9));
  appendFileSync(path(1), usageLine(10));
  utimesSync(path(1), NOW / 1000, NOW / 1000);

  const rotated = w.pass().rows;
  assert.deepEqual([rotated.counted, rotated.repeats], [2, 0]);
  unlinkSync(w.path("data", LEDGER_FILE));
  const replayed = w.pass().rows;
  assert.deepEqual([replayed.counted, replayed.repeats], [0, 9]);
  assert.deepEqual([...must(loadBucketMonth(w.dataDir, "2026-11")).values()], [COLUMNS.map((n) => 10 * n)]);
});

test("TP-40: a newer mtime resumes a Cursor append when birth time is known", (t) => {
  const w = cursorRun(t);
  const file = w.log("1234", usageLine(1));
  const { birthtimeMs } = statSync(file);
  const mtime = Math.max(NOW, Math.ceil(birthtimeMs) + 1000) / 1000;
  utimesSync(file, mtime, mtime);
  assert.equal(w.pass().rows.counted, 1);

  appendFileSync(file, usageLine(2));
  utimesSync(file, mtime + 60, mtime + 60);
  assert.equal(statSync(file).birthtimeMs, birthtimeMs);
  const { counted, repeats } = w.pass().rows;

  assert.equal(counted, 1);
  // Without a birth time, the pass reads the old line again and dedupes it.
  assert.equal(repeats, birthtimeMs === 0 ? 1 : 0);
});

test("TP-40: a new Cursor file with a recycled inode starts at byte zero", (t) => {
  const w = cursorRun(t);
  const file = w.log("1234", usageLine(1));
  const { size, dev, ino, birthtimeMs } = statSync(file);
  // A previous generation of this inode had the same length and a complete offset.
  const store = w.open();
  store.ledgerSet(fileKeyOf(file), { provider: "cursor", dev, ino, size, offset: size, mtimeMs: 1, codex: null });
  must(store.flush());
  const mtime = Math.max(NOW, Math.ceil(birthtimeMs) + 1000);
  utimesSync(file, mtime / 1000, mtime / 1000);

  assert.equal(w.pass().rows.counted, 1);
  assert.equal(w.pass().filesRead, 0);
});

test("TP-42: Cursor backfill scans old rotations before the live mtime filter and sets its mark once", (t) => {
  const w = cursorRun(t);
  const old = horizonStartMs(NOW) - DAY_MS;
  w.log("1234", usageLine(1, {}, old), "cursor-usage.7.jsonl", old);
  w.log("1234", usageLine(2));

  const first = w.pass();
  assert.deepEqual(first.backfill, { ran: true, files: 2, rows: 1, cut: false });
  assert.deepEqual([first.files, first.rows.counted], [1, 1]);
  assert.equal(w.pass().backfill.ran, false);
  const days = must(loadDayRows(w.dataDir));
  assert.deepEqual(days.dates(), ["2026-10-23", "2026-10-31"]);
  for (const date of days.dates()) assert.deepEqual(days.get(date)?.routes.get("cursor"), COLUMNS);
  assert.equal(must(loadBucketMonth(w.dataDir, "2026-10")).size, 0);
});

test("TP-36: backfill reports new estimates and failures without a second count in the live scan", (t) => {
  const w = cursorRun(t);
  const old = horizonStartMs(NOW) - DAY_MS;
  const estimate = usageLine(1, { source: "estimate" }, old);
  const invalid = usageLine(2, { outcome: "unknown" }, old);
  w.log("1234", estimate + invalid + '{"outcome":\n["outcome"]\n', "cursor-usage.1.jsonl", old);
  w.log("4321", estimate + usageLine(3, { source: "estimate" }, old) + invalid + usageLine(4, { source: "estimate" }));

  const first = w.pass();
  assert.equal(first.backfill.rows, 2);
  assert.deepEqual([first.rows.cursorEstimates, first.rows.skipped.bad_field, first.rows.badJson, first.rows.notObject], [3, 2, 1, 1]);
  assert.equal(w.pass().rows.cursorEstimates, 0);
});

test("TP-42: an oversize rotation does not spend the byte budget for valid history", (t) => {
  const w = cursorRun(t);
  const old = horizonStartMs(NOW) - DAY_MS;
  const line = usageLine(1, {}, old);
  w.log("1234", line, "cursor-usage.7.jsonl", old);
  const large = w.log("1234", "", "cursor-usage.6.jsonl");
  truncateSync(large, 4 * 1024 * 1024 + 1);
  utimesSync(large, old / 1000 + 1, old / 1000 + 1);

  const report = w.pass({ maxBackfillBytes: Buffer.byteLength(line) });
  assert.deepEqual(report.backfill, { ran: true, files: 1, rows: 1, cut: true });
  assert.equal(report.unreadable, 1);
});

test("TP-42: Cursor backfill spends its shared byte budget on old rotations first", (t) => {
  const w = cursorRun(t);
  const old = horizonStartMs(NOW) - DAY_MS;
  const line = usageLine(1, {}, old);
  w.log("1234", usageLine(2));
  w.log("1234", line, "cursor-usage.7.jsonl", old);

  const first = w.pass({ maxBackfillBytes: Buffer.byteLength(line) });
  assert.deepEqual(first.backfill, { ran: true, files: 1, rows: 1, cut: true });
  assert.equal(first.rows.counted, 1);
  assert.equal(w.pass().backfill.ran, false);
});

test("TP-43 and TP-53: a PR 1 store backfills Cursor once without visiting the transcript roots twice", (t) => {
  const w = cursorRun(t);
  const marks = { claude: { cutThrough: null }, codex: { cutThrough: null }, proxy: { cutThrough: null } };
  put(w.path("data", DAYS_FILE), JSON.stringify({ version: 2, marks, days: {} }));
  const claude = w.path("claude");
  const codex = w.path("codex");
  mkdirSync(w.path("claude", "project"), { recursive: true });
  mkdirSync(w.path("codex", "2026", "11", "01"), { recursive: true });
  const a = put(w.path("claude", "project", "transcript.jsonl"), "{}\n");
  const b = put(w.path("codex", "2026", "11", "01", "rollout-test.jsonl"), "{}\n");
  for (const path of [a, b]) utimesSync(path, NOW / 1000, NOW / 1000);
  const old = horizonStartMs(NOW) - DAY_MS;
  const c = w.log("1234", usageLine(1, {}, old), "cursor-usage.1.jsonl", old);
  const open = fs.openSync;
  const opendir = fs.opendirSync;
  const read = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => open(...args));
  const list = t.mock.method(fs, "opendirSync", (...args: Parameters<typeof opendir>) => opendir(...args));
  syncBuiltinESMExports();
  try {
    const roots = { claude, codex, cursor: w.cursor };
    const first = w.pass({ roots });
    assert.deepEqual(first.backfill, { ran: true, files: 1, rows: 1, cut: false });
    assert.deepEqual(list.mock.calls.map(({ arguments: [path] }) => path).filter((p) => p === claude || p === codex), [claude, codex]);
    const files = read.mock.calls.map(({ arguments: [path] }) => path).filter((p) => p === a || p === b || p === c);
    assert.deepEqual([files[0], ...files.slice(1).sort()], [c, a, b]);
    assert.equal(w.pass({ roots }).backfill.ran, false);
  } finally {
    read.mock.restore();
    list.mock.restore();
    syncBuiltinESMExports();
  }
});

test("TP-44: collect scans at most 64 Cursor ports and counts the extras", (t) => {
  const w = cursorRun(t);
  for (let i = 1; i <= 66; i += 1) w.log(String(i), usageLine(i));

  const report = w.pass();
  assert.deepEqual([report.files, report.rows.counted, report.cursorPortsCapped], [64, 64, 2]);
});

function readCode(path: string): string {
  const result = readLines(path, STRICT, () => assert.fail("refused file delivered a line"));
  return result.ok ? "ok" : result.error.code;
}

function dedupeName(at: number): string {
  return dedupeFileName("cursor", Math.floor(at / DAY_MS));
}

test("TP-38: strict reads refuse hard links, group access, symlinks, and nonregular files", (t) => {
  const w = world(t);
  const hard = w.path("hard");
  linkSync(put(w.path("original"), "ok\n"), hard);
  const group = put(w.path("group"), "ok\n");
  chmodSync(group, 0o640);
  symlinkSync(group, w.path("link"));

  assert.deepEqual([hard, group, w.path("link"), w.root].map(readCode), Array(4).fill("unsafe_file"));
  for (const path of [hard, group]) assert.equal(must(readLines(path, { offset: 0 }, () => undefined)).delivered, 1);
  const privateFile = put(w.path("private"), "ok\n");
  const deps = defaultDeps();
  const otherOwner = readLines(privateFile, STRICT, () => assert.fail("wrong owner"), { ...deps, uid: deps.uid + 1 });
  assert.deepEqual(otherOwner, { ok: false, error: { code: "unsafe_file", sys: null } });
});

test("TP-40: the strict reader refuses an offset from a different file", (t) => {
  const w = world(t);
  const first = put(w.path("first"), "a\nb\n");
  const second = put(w.path("second"), "c\nd\n");
  const identity = statSync(first);
  const read = readLines(second, { ...STRICT, offset: 2, identity }, () => assert.fail("wrong file"));
  assert.deepEqual(read, { ok: false, error: { code: "unsafe_file", sys: null } });
});

test("TP-38: strict reads refuse files over 4 MiB, even with a smaller scan budget", (t) => {
  const w = world(t);
  const path = put(w.path("large"), "ok\n");
  truncateSync(path, 4 * 1024 * 1024);
  assert.equal(must(readLines(path, { ...STRICT, maxBytes: 3 }, () => undefined)).offset, 3);

  truncateSync(path, 4 * 1024 * 1024 + 1);
  const result = readLines(path, { ...STRICT, maxBytes: 3 }, () => assert.fail("file exceeds the cap"));
  assert.deepEqual(result, { ok: false, error: { code: "too_large", sys: null } });
});

test("TP-38: the line cap counts across chunks and leaves a partial line for later", (t) => {
  const w = world(t);
  const first = "\n".repeat(CHUNK_BYTES - 2);
  const complete = first + "a".repeat(4 * 1024) + "\n" + "b".repeat(5 * 1024) + "\nend\n";
  const path = put(w.path("lines"), complete + "c".repeat(5 * 1024));
  const seen: string[] = [];

  const pass = must(readLines(path, STRICT, (line) => seen.push(line)));
  assert.deepEqual([pass.offset, pass.skippedLong, ...seen.map((line) => line.length)], [complete.length, 1, 4096, 3]);
  appendFileSync(path, "\n");
  const next = must(readLines(path, { ...STRICT, offset: pass.offset }, () => assert.fail("oversize line")));
  assert.deepEqual([next.offset, next.skippedLong], [statSync(path).size, 1]);
});

test("TP-41: the row callback receives the original bytes, without the newline", (t) => {
  const w = world(t);
  const path = w.path("rows");
  const raw = Buffer.concat([Buffer.from('{"model":"'), Buffer.from([0xff]), Buffer.from('"}\r')]);
  writeFileSync(path, Buffer.concat([raw, Buffer.from("\n")]), { mode: 0o600 });
  const seen: Uint8Array[] = [];

  must(readRows(path, STRICT, (_row, bytes) => seen.push(Buffer.from(bytes))));

  assert.deepEqual(seen, [raw]);
});

const ADDED = { ok: true, value: "added" };
const REPEAT = { ok: true, value: "repeat" };

test("TP-41: a run ID is the sole dedupe key within the UTC day", (t) => {
  const w = world(t);
  const store = w.open();
  assert.deepEqual(store.applyCursor(1234, RAW, ENTRY), ADDED);
  assert.deepEqual(store.applyCursor(4321, Buffer.from("copy"), { ...ENTRY, model: "renamed" }), REPEAT);
  assert.deepEqual(store.applyCursor(1234, RAW, { ...ENTRY, at: LIVE + DAY_MS }), ADDED);
  must(store.flush());

  const id = ENTRY.runId ?? assert.fail("test requires a run ID");
  const key = createHash("sha256").update(id).digest("hex");
  const saved = JSON.parse(readFileSync(w.path("data", dedupeName(LIVE)), "utf8")) as { entries: Record<string, unknown> };
  assert.deepEqual(Object.keys(saved.entries), [key]);
  assert.deepEqual(w.open().applyCursor(1234, RAW, ENTRY), REPEAT);
});

test("a damaged Cursor dedupe day stops collect before it advances the ledger", (t) => {
  const w = cursorRun(t);
  const file = w.log("1234", usageLine(1));
  w.pass();
  const name = dedupeName(LIVE);
  put(w.path("data", name), JSON.stringify({ version: 2, entries: { invalid: [] } }));
  const ledger = w.path("data", LEDGER_FILE);
  const before = readFileSync(ledger);
  appendFileSync(file, usageLine(2));
  utimesSync(file, NOW / 1000, NOW / 1000);
  const result = collect({ dataDir: w.dataDir, zone: ZONE, roots: { claude: null, codex: null, cursor: w.cursor }, budget: DEFAULT_BUDGET },
    { ...defaultDeps(), nowMs: () => NOW });
  assert.deepEqual(result, { ok: false, error: { code: "store_corrupt", file: name } });
  assert.deepEqual(readFileSync(ledger), before);
  assert.deepEqual([...must(loadBucketMonth(w.dataDir, "2026-11")).values()], [COLUMNS]);
});

test("TP-41: fallback keys distinguish port and raw bytes", (t) => {
  const w = world(t);
  const store = w.open();
  const entry = { ...ENTRY, runId: null };
  const raw = Buffer.from([0xff]);

  assert.deepEqual(store.applyCursor(1234, raw, entry), ADDED);
  assert.deepEqual(store.applyCursor(1234, raw, entry), REPEAT);
  assert.deepEqual(store.applyCursor(4321, raw, entry), ADDED);
  assert.deepEqual(store.applyCursor(1234, Buffer.from([0xfe]), entry), ADDED);
});

test("TP-40: ledger lookup follows eight inodes through rotation and ignores other providers", (t) => {
  const w = world(t);
  const store = w.open();
  const name = (i: number) => w.path(i === 0 ? "cursor-usage.jsonl" : `cursor-usage.${i}.jsonl`);
  for (let i = 0; i < 8; i += 1) {
    const { dev, ino, size, mtimeMs } = statSync(put(name(i), "x".repeat(i + 1)));
    store.ledgerSet(fileKeyOf(name(i)), { provider: "cursor", dev, ino, size, mtimeMs, offset: size, codex: null });
  }
  const { dev, ino } = statSync(name(7));
  store.ledgerSet(fileKeyOf(w.path("claude")), { provider: "claude", dev, ino, size: 8, offset: 0, mtimeMs: NOW, rev: 0, codex: null });
  must(store.flush());
  renameSync(name(7), w.path("rotated"));
  for (let i = 6; i >= 0; i -= 1) renameSync(name(i), name(i + 1));
  renameSync(w.path("rotated"), name(0));

  const reopened = w.open();
  const offsets = Array.from({ length: 8 }, (_, i) => {
    const { dev, ino, size, mtimeMs } = statSync(name(i));
    const position = reopened.ledgerGetSubswitch("cursor", dev, ino);
    reopened.ledgerSet(fileKeyOf(name(i)), { provider: "cursor", dev, ino, size, mtimeMs, offset: 0, codex: null });
    return position?.offset;
  });
  assert.deepEqual(offsets, [8, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(reopened.ledgerGetSubswitch("cursor", dev + 1, ino), undefined);
});

test("TP-40: loss of the ledger does not add usage a second time", (t) => {
  const w = world(t);
  const store = w.open();
  store.ledgerSet(fileKeyOf(w.path("active")), { provider: "cursor", dev: 1, ino: 2, size: 3, offset: 3, mtimeMs: NOW, codex: null });
  assert.deepEqual(store.applyCursor(1234, RAW, ENTRY), ADDED);
  must(store.finishBackfill(false));
  must(store.flush());
  unlinkSync(w.path("data", LEDGER_FILE));

  const replay = w.open();
  assert.equal(replay.ledgerGetSubswitch("cursor", 1, 2), undefined);
  assert.deepEqual(replay.applyCursor(1234, RAW, ENTRY), REPEAT);
  must(replay.flush());
  assert.deepEqual([...must(loadBucketMonth(w.dataDir, "2026-11"))], [[bucketKey(slotOf(LIVE), "cursor", MODEL, UNKNOWN_FOLDER), COLUMNS]]);
});

test("TP-42: old rows add once to local days and live rows also add to buckets", (t) => {
  const w = world(t);
  const store = w.open();
  const old = { ...ENTRY, at: horizonStartMs(NOW) - DAY_MS };
  store.backfillCursor(1234, RAW, old);
  store.backfillCursor(4321, RAW, old);
  store.backfillCursor(1234, RAW, ENTRY);
  assert.deepEqual(must(store.finishBackfill(false)), { rows: 1, cut: false });
  assert.deepEqual(store.applyCursor(1234, RAW, ENTRY), ADDED);
  must(store.flush());

  const days = must(loadDayRows(w.dataDir));
  assert.deepEqual(days.dates(), ["2026-10-23", "2026-10-31"]);
  for (const date of days.dates()) assert.deepEqual(days.get(date)?.routes.get("cursor"), COLUMNS);
  assert.equal(must(loadBucketMonth(w.dataDir, "2026-10")).size, 0);
  assert.equal(must(loadBucketMonth(w.dataDir, "2026-11")).size, 1);
});

test("TP-43: a version 2 store with PR 1 marks backfills Cursor once", (t) => {
  const w = world(t);
  const marks = { claude: { cutThrough: null }, codex: { cutThrough: null }, proxy: { cutThrough: null } };
  put(w.path("data", DAYS_FILE), JSON.stringify({ version: 2, marks, days: {} }));

  const store = w.open();
  assert.deepEqual(store.pendingBackfillRoutes, ["cursor", "kimi"]);
  assert.deepEqual(must(store.finishBackfill(false)), { rows: 0, cut: false });
  must(store.flush());
  assert.equal(w.open().needsBackfill, false);
  const days = must(loadDayRows(w.dataDir));
  assert.equal(days.hasMark("cursor"), true);
  assert.equal(days.hasMark("kimi"), true);
});

function fillCursorDay(store: Store): void {
  for (let i = 0; i < DAY_CAP; i += 1) {
    assert.deepEqual(store.applyCursor(1234, RAW, { ...ENTRY, runId: `run-${i}` }), ADDED);
  }
}

test("TP-44: a full UTC day counts and skips new keys, keeps earlier keys, and expires", (t) => {
  const w = world(t);
  const store = w.open();
  fillCursorDay(store);
  assert.deepEqual(store.applyCursor(1234, RAW, ENTRY), { ok: true, value: "day_full" });
  assert.deepEqual(store.applyCursor(1234, RAW, { ...ENTRY, runId: "run-0" }), REPEAT);
  assert.equal(store.cursorDayFull, 1);
  must(store.finishBackfill(false));
  must(store.flush());

  const path = w.path("data", dedupeName(LIVE));
  assert.ok(statSync(path).size < FILE_CAPS.dedupe);
  assert.deepEqual(w.open().applyCursor(1234, RAW, ENTRY), { ok: true, value: "day_full" });
  const later = w.open(Date.parse("2027-01-30T12:00:00Z"));
  assert.equal(must(later.flush()).pruned, 1);
  assert.equal(existsSync(path), false);
});

test("TP-44: collect reports a full Cursor day without adding its new row", (t) => {
  const w = cursorRun(t);
  const store = w.open();
  fillCursorDay(store);
  must(store.finishBackfill(false));
  must(store.flush());
  const before = must(loadBucketMonth(w.dataDir, "2026-11"));
  w.log("1234", usageLine(1));

  const { rows } = w.pass();

  assert.equal(rows.cursorDayFull, 1);
  assert.equal(rows.counted, 0);
  assert.deepEqual(must(loadBucketMonth(w.dataDir, "2026-11")), before);
});

test("TP-44: a saved Cursor day with one key past the cap is corrupt", (t) => {
  const w = world(t);
  const store = w.open();
  fillCursorDay(store);
  must(store.finishBackfill(false));
  must(store.flush());
  const name = dedupeName(LIVE);
  const path = w.path("data", name);
  const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(saved !== null && typeof saved === "object" && "entries" in saved);
  const { entries } = saved;
  assert.ok(entries !== null && typeof entries === "object" && !Array.isArray(entries));
  assert.equal(Object.keys(entries).length, DAY_CAP);
  const extraKey = "0".repeat(64);
  assert.equal(Object.hasOwn(entries, extraKey), false);
  put(path, JSON.stringify({
    ...saved, entries: { ...entries, [extraKey]: [slotOf(LIVE), MODEL, UNKNOWN_FOLDER, ...COLUMNS] },
  }));
  assert.ok(statSync(path).size < FILE_CAPS.dedupe);

  assert.deepEqual(w.open().applyCursor(1234, RAW, ENTRY), { ok: false, error: { code: "store_corrupt", file: name } });
});

test("TP-44: a historical day at its cap keeps its tokens and marks the backfill incomplete", (t) => {
  const w = world(t);
  const store = w.open();
  const entry = { ...ENTRY, at: horizonStartMs(NOW) - DAY_MS };
  for (let i = 0; i <= DAY_CAP; i += 1) store.backfillCursor(1234, RAW, { ...entry, runId: `run-${i}` });
  assert.equal(store.cursorDayFull, 1);
  assert.deepEqual(must(store.finishBackfill(false)), { rows: DAY_CAP, cut: true });
  must(store.flush());
  const days = must(loadDayRows(w.dataDir));
  assert.notEqual(days.cutThrough, null);
  assert.deepEqual(days.get("2026-10-23")?.routes.get("cursor"), COLUMNS.map((n) => n * DAY_CAP));
});

test("TP-44: backfill shares the pass key budget", (t) => {
  const w = world(t);
  const store = w.open(NOW, 1);
  const entry = { ...ENTRY, at: horizonStartMs(NOW) - DAY_MS };
  store.backfillCursor(1234, RAW, entry);
  store.backfillCursor(1234, RAW, { ...entry, runId: null });

  assert.deepEqual(must(store.finishBackfill(false)), { rows: 1, cut: true });
});

test("TP-45: Cursor folds excess model names into other and skips bad bucket keys", (t) => {
  const w = world(t);
  const store = w.open();
  for (let i = 0; i <= ROUTE_MAX_MODELS_PER_MONTH; i += 1) {
    assert.deepEqual(store.applyCursor(1234, RAW, { ...ENTRY, runId: `run-${i}`, model: `model-${i}` }), ADDED);
  }
  assert.deepEqual(store.applyCursor(1234, RAW, { ...ENTRY, model: "bad|model" }), { ok: true, value: "bad_key" });
  must(store.flush());

  const rows = must(loadBucketMonth(w.dataDir, "2026-11"));
  assert.equal(rows.size, ROUTE_MAX_MODELS_PER_MONTH + 1);
  assert.deepEqual(rows.get(bucketKey(slotOf(LIVE), "cursor", "other", UNKNOWN_FOLDER)), COLUMNS);
  assert.deepEqual(store.rowCounters, { bad_key: 1, model_folds: 1, other_models: 1 });
});

test("TP-45: a full Cursor month at the model cap fits the bucket size formula", (t) => {
  const w = world(t);
  const nowMs = Date.parse("2026-10-31T23:59:59Z");
  const store = w.open(nowMs);
  const first = slotOf(Date.parse("2026-10-01T00:00:00Z"));
  const slots = 31 * SLOTS_PER_DAY;
  const models = Array.from({ length: ROUTE_MAX_MODELS_PER_MONTH }, (_, i) => String(i).padStart(MODEL_NAME_MAX, "m"));
  models.push("other");
  const tokens = { input: TOKEN_MAX, cacheWrite5m: TOKEN_MAX, cacheWrite1h: 0, cacheRead: TOKEN_MAX, output: TOKEN_MAX };
  for (let slot = first; slot < first + slots; slot += 1) {
    for (const model of models) {
      const entry = { ...ENTRY, at: slot * DAY_MS / SLOTS_PER_DAY, model, runId: `${slot}-${model}`, tokens };
      assert.deepEqual(store.applyCursor(1234, RAW, entry), ADDED);
    }
  }
  must(store.finishBackfill(false));
  must(store.flush());

  const bytesAt = (sum: number) => {
    const widths = models.map((model) => JSON.stringify({
      [bucketKey(first + slots - 1, "cursor", model, UNKNOWN_FOLDER)]: [sum, sum, 0, sum, sum],
    }).length - 1);
    return slots * widths.reduce((sum, width) => sum + width, 0) + '{"version":2,"rows":{}}'.length - 1;
  };
  assert.equal(statSync(w.path("data", bucketsFileName("2026-10"))).size, bytesAt(TOKEN_MAX));
  // The formula in docs/data.md uses the longest slot and column widths for the month.
  const daySum = DAY_CAP * TOKEN_MAX;
  const rowBase = String(first + slots - 1).length + 27 + 4 * String(daySum).length;
  const monthBound = slots * (ROUTE_MAX_MODELS_PER_MONTH * (rowBase + MODEL_NAME_MAX) + rowBase + "other".length) + 22;
  assert.equal(bytesAt(daySum), monthBound);
  assert.ok(monthBound < 15 * 1024 * 1024 && monthBound < FILE_CAPS.buckets);
  assert.equal(must(loadBucketMonth(w.dataDir, "2026-10")).size, slots * models.length);
  assert.equal(w.open(nowMs).needsBackfill, false);
});
