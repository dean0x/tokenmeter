import "./isolate.ts";

import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { collect, DEFAULT_BUDGET, type CollectInput } from "../src/collect.ts";
import { MODEL_NAME_MAX, ROUTE_MAX_MODELS_PER_MONTH, TOKEN_MAX, type Result } from "../src/core.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { zoneNamed } from "../src/periods.ts";
import { UNKNOWN_FOLDER } from "../src/sources.ts";
import {
  DAY_MS, FILE_CAPS, LEDGER_FILE, SLOTS_PER_DAY, Store, bucketKey, bucketsFileName, dedupeFileName, fileKeyOf, horizonStartMs,
  loadBucketMonth, loadDayRows, slotOf, type DedupeEntry,
} from "../src/store.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-30T12:00:00Z");
const LIVE = Date.parse("2026-11-01T00:01:00Z");
const OLD = horizonStartMs(NOW) - DAY_MS;
const MODEL = "kimi-code/k3.1-pro";
const COLUMNS = [11, 3, 0, 5, 7] as const;
const RAW = Buffer.from("line");
const DAY_CAP = 100_000;
const ADDED = { ok: true, value: "added" };
const REPEAT = { ok: true, value: "repeat" };
const DAY_FULL = { ok: true, value: "day_full" };

function must<T>(result: Result<T, unknown>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

const ZONE = must(zoneNamed("America/New_York"));

function entry(at = LIVE, model = MODEL, columns: readonly [number, number, number, number, number] = COLUMNS): DedupeEntry {
  return [slotOf(at), model, UNKNOWN_FOLDER, ...columns];
}

const line = (index: number): Buffer => Buffer.from(`line-${index}`);

function world(t: TestContext) {
  const sandbox = makeSandbox(t);
  mkdirSync(sandbox.dataDir, { mode: 0o700 });
  return {
    ...sandbox,
    open: (nowMs = NOW, backfillKeys = 500_000) => must(Store.open(sandbox.dataDir, { zone: ZONE, nowMs, backfillKeys })),
  };
}

function put(path: string, body: string): string {
  writeFileSync(path, body, { mode: 0o600 });
  return path;
}

function kimiRun(t: TestContext) {
  const w = world(t);
  const kimi = w.path("kimi");
  const path = w.path("kimi", "wd_project_012345abcdef", "session_00000000-0000-4000-8000-000000000001", "agents", "main", "wire.jsonl");
  const input: CollectInput = { dataDir: w.dataDir, zone: ZONE, roots: { claude: null, codex: null, kimi }, budget: DEFAULT_BUDGET };
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  return {
    ...w,
    collect: () => collect(input, deps),
    log: (output: number) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      appendFileSync(path, `${JSON.stringify({ type: "usage.record", agentId: "main", usageScope: "turn", model: MODEL, time: LIVE,
        usage: { inputOther: 11, output, inputCacheRead: 5, inputCacheCreation: 3 } })}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
      utimesSync(path, NOW / 1000, NOW / 1000);
    },
  };
}

function dedupeName(at: number): string {
  return dedupeFileName("kimi", Math.floor(at / DAY_MS));
}

function fillDay(store: Store): void {
  for (let i = 0; i < DAY_CAP; i += 1) assert.deepEqual(store.applyKimi(line(i), entry()), ADDED);
}

test("the bytes of a line are the sole dedupe key within the UTC day", (t) => {
  const w = world(t);
  const store = w.open();
  assert.deepEqual(store.applyKimi(RAW, entry()), ADDED);
  assert.deepEqual(store.applyKimi(RAW, entry(LIVE, "other")), REPEAT);
  assert.deepEqual(store.applyKimi(RAW, entry(LIVE + DAY_MS)), ADDED);
  assert.deepEqual(store.applyKimi(Buffer.from([0xfe]), entry()), ADDED);
  must(store.flush());
  assert.deepEqual(w.open().applyKimi(RAW, entry()), REPEAT);
});

test("a damaged Kimi dedupe day stops collect before it advances the ledger", (t) => {
  const w = kimiRun(t);
  w.log(7);
  must(w.collect());
  const name = dedupeName(LIVE);
  put(w.path("data", name), JSON.stringify({ version: 2, entries: { invalid: [] } }));
  const ledger = w.path("data", LEDGER_FILE);
  const before = readFileSync(ledger);
  w.log(8);
  assert.deepEqual(w.collect(), { ok: false, error: { code: "store_corrupt", file: name } });
  assert.deepEqual(readFileSync(ledger), before);
  assert.deepEqual([...must(loadBucketMonth(w.dataDir, "2026-11")).values()], [COLUMNS]);
});

test("loss of the ledger does not add usage a second time", (t) => {
  const w = world(t);
  const store = w.open();
  store.ledgerSet(fileKeyOf(w.path("active")), { provider: "kimi", dev: 1, ino: 2, size: 3, offset: 3, mtimeMs: NOW, codex: null });
  assert.deepEqual(store.applyKimi(RAW, entry()), ADDED);
  must(store.finishBackfill(false));
  must(store.flush());
  unlinkSync(w.path("data", LEDGER_FILE));

  const replay = w.open();
  assert.equal(replay.ledgerGet(fileKeyOf(w.path("active"))), undefined);
  assert.deepEqual(replay.applyKimi(RAW, entry()), REPEAT);
  must(replay.flush());
  assert.deepEqual([...must(loadBucketMonth(w.dataDir, "2026-11"))], [[bucketKey(slotOf(LIVE), "kimi", MODEL, UNKNOWN_FOLDER), COLUMNS]]);
});

test("old rows add once to local days and live rows also add to buckets", (t) => {
  const w = world(t);
  const store = w.open();
  store.backfillKimi(RAW, entry(OLD));
  store.backfillKimi(RAW, entry(OLD));
  store.backfillKimi(RAW, entry());
  assert.deepEqual(must(store.finishBackfill(false)), { rows: 1, cut: false });
  assert.deepEqual(store.applyKimi(RAW, entry()), ADDED);
  must(store.flush());

  const days = must(loadDayRows(w.dataDir));
  assert.deepEqual(days.dates(), ["2026-10-23", "2026-10-31"]);
  for (const date of days.dates()) assert.deepEqual(days.get(date)?.routes.get("kimi"), COLUMNS);
  assert.equal(must(loadBucketMonth(w.dataDir, "2026-10")).size, 0);
  assert.equal(must(loadBucketMonth(w.dataDir, "2026-11")).size, 1);
});

test("a full UTC day skips new keys, keeps earlier keys, and expires", (t) => {
  const w = world(t);
  const store = w.open();
  fillDay(store);
  assert.deepEqual(store.applyKimi(RAW, entry()), DAY_FULL);
  assert.deepEqual(store.applyKimi(line(0), entry()), REPEAT);
  must(store.finishBackfill(false));
  must(store.flush());

  const path = w.path("data", dedupeName(LIVE));
  assert.ok(statSync(path).size < FILE_CAPS.dedupe);
  assert.deepEqual(w.open().applyKimi(RAW, entry()), DAY_FULL);
  const later = w.open(Date.parse("2027-01-30T12:00:00Z"));
  assert.equal(must(later.flush()).pruned, 1);
  assert.equal(existsSync(path), false);
});

test("collect reports a full Kimi day without adding its new row", (t) => {
  const w = kimiRun(t);
  const store = w.open();
  fillDay(store);
  must(store.finishBackfill(false));
  must(store.flush());
  const before = must(loadBucketMonth(w.dataDir, "2026-11"));
  w.log(7);

  const { rows } = must(w.collect());

  assert.equal(rows.skipped["kimi_day_full"], 1);
  assert.equal(rows.counted, 0);
  assert.deepEqual(must(loadBucketMonth(w.dataDir, "2026-11")), before);
});

test("a saved Kimi day with one key past the cap is corrupt", (t) => {
  const w = world(t);
  const store = w.open();
  fillDay(store);
  must(store.finishBackfill(false));
  must(store.flush());
  const name = dedupeName(LIVE);
  const path = w.path("data", name);
  const saved = JSON.parse(readFileSync(path, "utf8")) as { entries: Record<string, unknown> };
  assert.equal(Object.keys(saved.entries).length, DAY_CAP);
  const extraKey = "0".repeat(64);
  assert.equal(Object.hasOwn(saved.entries, extraKey), false);
  put(path, JSON.stringify({ ...saved, entries: { ...saved.entries, [extraKey]: entry() } }));
  assert.ok(statSync(path).size < FILE_CAPS.dedupe);

  assert.deepEqual(w.open().applyKimi(RAW, entry()), { ok: false, error: { code: "store_corrupt", file: name } });
});

test("a historical day at its cap keeps its tokens and marks the backfill incomplete", (t) => {
  const w = world(t);
  const store = w.open();
  for (let i = 0; i <= DAY_CAP; i += 1) store.backfillKimi(line(i), entry(OLD));
  assert.deepEqual(must(store.finishBackfill(false)), { rows: DAY_CAP, cut: true });
  must(store.flush());
  const days = must(loadDayRows(w.dataDir));
  assert.notEqual(days.cutThrough, null);
  assert.deepEqual(days.get("2026-10-23")?.routes.get("kimi"), COLUMNS.map((n) => n * DAY_CAP));
});

test("backfill shares the pass key budget", (t) => {
  const w = world(t);
  const store = w.open(NOW, 1);
  store.backfillKimi(line(1), entry(OLD));
  store.backfillKimi(line(2), entry(OLD));

  assert.deepEqual(must(store.finishBackfill(false)), { rows: 1, cut: true });
});

test("the store folds excess model names into other and skips bad bucket keys", (t) => {
  const w = world(t);
  const store = w.open();
  for (let i = 0; i <= ROUTE_MAX_MODELS_PER_MONTH; i += 1) assert.deepEqual(store.applyKimi(line(i), entry(LIVE, `model-${i}`)), ADDED);
  assert.deepEqual(store.applyKimi(RAW, entry(LIVE, "bad|model")), { ok: true, value: "bad_key" });
  must(store.flush());

  const rows = must(loadBucketMonth(w.dataDir, "2026-11"));
  assert.equal(rows.size, ROUTE_MAX_MODELS_PER_MONTH + 1);
  assert.deepEqual(rows.get(bucketKey(slotOf(LIVE), "kimi", "other", UNKNOWN_FOLDER)), COLUMNS);
  assert.deepEqual(store.rowCounters, { bad_key: 1, model_folds: 1, other_models: 1 });
});

test("a full Kimi month at the model cap fits the bucket size formula", (t) => {
  const w = world(t);
  const nowMs = Date.parse("2026-10-31T23:59:59Z");
  const store = w.open(nowMs);
  const first = slotOf(Date.parse("2026-10-01T00:00:00Z"));
  const slots = 31 * SLOTS_PER_DAY;
  const models = Array.from({ length: ROUTE_MAX_MODELS_PER_MONTH }, (_, i) => String(i).padStart(MODEL_NAME_MAX, "m"));
  models.push("other");
  const columns = [TOKEN_MAX, TOKEN_MAX, 0, TOKEN_MAX, TOKEN_MAX] as const;
  for (let slot = first; slot < first + slots; slot += 1) {
    for (const model of models) {
      const row = entry(slot * DAY_MS / SLOTS_PER_DAY, model, columns);
      assert.deepEqual(store.applyKimi(Buffer.from(`${slot}-${model}`), row), ADDED);
    }
  }
  must(store.finishBackfill(false));
  must(store.flush());

  const bytesAt = (sum: number) => {
    const widths = models.map((model) => JSON.stringify({
      [bucketKey(first + slots - 1, "kimi", model, UNKNOWN_FOLDER)]: [sum, sum, 0, sum, sum],
    }).length - 1);
    return slots * widths.reduce((total, width) => total + width, 0) + '{"version":2,"rows":{}}'.length - 1;
  };
  assert.equal(statSync(w.path("data", bucketsFileName("2026-10"))).size, bytesAt(TOKEN_MAX));
  // The formula in docs/data.md uses the longest slot and column widths for the month.
  const daySum = DAY_CAP * TOKEN_MAX;
  const rowBase = String(first + slots - 1).length + 25 + 4 * String(daySum).length;
  const monthBound = slots * (ROUTE_MAX_MODELS_PER_MONTH * (rowBase + MODEL_NAME_MAX) + rowBase + "other".length) + 22;
  assert.equal(bytesAt(daySum), monthBound);
  assert.ok(monthBound < 15 * 1024 * 1024 && monthBound < FILE_CAPS.buckets);
  assert.equal(must(loadBucketMonth(w.dataDir, "2026-10")).size, slots * models.length);
  assert.equal(w.open(nowMs).needsBackfill, false);
});
