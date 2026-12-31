import "./isolate.ts";

// Stored Devin use of the released 0.19.0: its tokens, its prompts and its signs. No
// build reads a Devin folder now.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DAYS_MAX_MODELS, PROMPT_MODELS_MAX } from "../src/core.ts";
import { UNKNOWN_FOLDER } from "../src/sources.ts";
import { DAYS_FILE, DayRows } from "../src/days.ts";
import { type DedupeEntry, Store, horizonStartMs, loadDayRows, slotOf } from "../src/store.ts";
import { installSuiteGuard } from "./helpers.ts";
import { DEPS, NOW, OLD_LOG, at, idsOf, list, oldStore } from "./old-store.ts";

installSuiteGuard();

const UNCOUNTED_AT = Date.parse("2026-11-02T08:04:00.000Z");
const PROMPTS = { "swe-test": [3, 1], "swe-guess": [1, 1], "swe-silent": [1, 1] };
const DEVIN_DAY = "2026-11-02";

const rowOf = (rows: unknown, id: string) => list(rows).find((row) => row["id"] === id);
const devinIn = (data: unknown, window: string) => rowOf(at(data, "rolling", window)["providers"], "devin");
const zone = { offsetMs: () => 0 };

interface SavedDays { marks: Record<string, Record<string, unknown>> }
interface SavedStatus { data: { collect: { at: number } }; report: { skipped: Record<string, number>; roots: Record<string, string> } }

// Changes a saved JSON file of the store.
function edit<Body>(w: ReturnType<typeof oldStore>, name: string, change: (body: Body) => void): void {
  const body = w.json(name) as Body;
  change(body);
  w.put(w.data(name), JSON.stringify(body));
}

test("stored Devin use shows its prompts and signs only in the windows that hold it", async (t) => {
  const w = oldStore(t);
  for (const collected of [false, true]) {
    if (collected) await w.collect();
    const { data } = await w.ok(["status"]);

    assert.equal(devinIn(data, "d1"), undefined, `collected: ${collected}`);
    for (const window of ["d7", "d30"]) {
      const use = devinIn(data, window);
      assert.deepEqual([use?.["out"], use?.["prompts"], use?.["prompts_without_count"]], [21, 5, 3]);
      assert.deepEqual([use?.["estimated"], use?.["uncounted"], use?.["cache_hit_rate"]], [true, true, null]);
    }
    const limit = rowOf(data["limits"], "devin");
    assert.deepEqual(Object.keys(limit ?? {}),
      ["id", "has_limit", "state", "reason", "last_good_at", "windows", "use_d30", "last_uncounted_at"]);
    assert.deepEqual([limit?.["reason"], limit?.["last_uncounted_at"]], ["no_percent", UNCOUNTED_AT]);
    assert.equal(at(limit, "use_d30")["prompts"], 5);
    const day = list(at(data, "periods")["days"]).find((row) => row["start"] === DEVIN_DAY);
    assert.deepEqual([at(day, "subs", "devin")["prompts"], at(day, "subs", "devin")["estimated"]], [5, true]);
    assert.equal(idsOf(data["routes"]).includes("devin"), false);
  }
});

test("a new collect keeps the Devin mark, its prompts and the rows of each day", async (t) => {
  const w = oldStore(t);
  w.claudeLog(OLD_LOG);
  w.subswitchLogs();
  const before = w.json(DAYS_FILE);

  await w.collect();
  await w.collect();

  assert.deepEqual(at(w.json(DAYS_FILE), "marks", "devin"), at(before, "marks", "devin"));
  assert.deepEqual(at(w.json(DAYS_FILE), "days"), at(before, "days"));
});

test("a stored Devin mark with no use in a window shows no Devin row", async (t) => {
  const w = oldStore(t, { empty: true });
  const mark = { cutThrough: null, last_uncounted_at: NOW, prompts: {} };
  w.put(w.data(DAYS_FILE), JSON.stringify({ version: 2, marks: { devin: mark }, days: {} }));
  await w.collect();

  const run = await w.ok(["status"]);

  assert.doesNotMatch(run.text, /devin/i);
  assert.deepEqual(at(w.json(DAYS_FILE), "marks", "devin"), mark);
});

test("a lost days file gets its tokens from the buckets and its prompts from the dedupe days, with the sign", async (t) => {
  const w = oldStore(t);
  unlinkSync(w.data(DAYS_FILE));

  await w.collect();

  const days = w.json(DAYS_FILE);
  assert.deepEqual(at(days, "days", DEVIN_DAY, "routes")["devin"], [33, 0, 0, 0, 21]);
  assert.deepEqual(at(days, "days", "2026-10-30", "routes")["cursor"], [200, 6, 0, 10, 40]);
  const mark = at(days, "marks", "devin");
  assert.deepEqual(at(mark, "prompts", DEVIN_DAY), PROMPTS);
  const horizon = horizonStartMs(NOW);
  // The last field makes a return to 0.19.0 read its own logs from before the horizon.
  assert.deepEqual([mark["last_uncounted_at"], mark["logs_unread_before"]], [horizon - 1, horizon]);
  const { data } = await w.ok(["status"]);
  assert.deepEqual([devinIn(data, "d30")?.["prompts"], devinIn(data, "d30")?.["uncounted"]], [5, true]);
});

test("stored Devin use with no mark gets its mark and prompts again", async (t) => {
  const w = oldStore(t);
  edit<SavedDays>(w, DAYS_FILE, (body) => { delete body.marks["devin"]; });

  await w.collect();

  const mark = at(w.json(DAYS_FILE), "marks", "devin");
  assert.deepEqual(at(mark, "prompts"), { [DEVIN_DAY]: PROMPTS });
  assert.equal(mark["last_uncounted_at"], horizonStartMs(NOW) - 1);
  assert.deepEqual(at(w.json(DAYS_FILE), "days", "2026-10-01", "routes")["devin"], [11, 0, 0, 0, 7]);
});

test("a damaged Devin dedupe day stops the pass before a write when the prompts must come from it", async (t) => {
  const w = oldStore(t);
  unlinkSync(w.data(DAYS_FILE));
  w.put(w.data("devin-dedupe-2026-11-02.json"), JSON.stringify({ version: 2, entries: { invalid: [] } }));
  const ledger = w.text("ledger.json");

  const run = await w.run(["collect", "--claude-root", w.path("claude"), "--codex-root", w.path("codex")]);

  assert.equal(run.code, 1);
  assert.match(run.text, /store_corrupt/);
  assert.equal(existsSync(w.data(DAYS_FILE)), false);
  assert.equal(w.text("ledger.json"), ledger);
});

test("the sign of a Devin folder that the last 0.19.0 pass could not read stays after a new collect", async (t) => {
  const seenAt = Date.parse("2026-11-02T10:00:00.000Z");
  for (const state of ["unread", "unsafe"]) {
    const w = oldStore(t);
    edit<SavedDays>(w, DAYS_FILE, (body) => { body.marks["devin"] = { ...body.marks["devin"], last_uncounted_at: null }; });
    edit<SavedStatus>(w, "status.json", (body) => {
      body.data.collect.at = seenAt;
      if (state === "unread") body.report.skipped["devin_unread"] = 1;
      else body.report.roots["devin"] = "unsafe";
    });
    const before = (await w.ok(["status"])).data;
    assert.equal(devinIn(before, "d7")?.["uncounted"], true, `${state}, before`);

    await w.collect();
    await w.collect();

    assert.equal(at(w.json(DAYS_FILE), "marks", "devin")["last_uncounted_at"], seenAt, state);
    assert.equal(devinIn((await w.ok(["status"])).data, "d7")?.["uncounted"], true, `${state}, after`);
  }
});

test("data of 0.14.0 keeps its counted Devin use", async (t) => {
  const w = oldStore(t, { empty: true });
  const saved = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "devin-0.14.0-data.json"), "utf8"));
  for (const [name, body] of Object.entries(saved)) w.put(w.data(name), JSON.stringify(body));

  await w.collect();

  const days = w.json(DAYS_FILE);
  assert.deepEqual(at(days, "days", "2026-11-03", "routes"), { devin: [11, 0, 0, 0, 7], proxy: [11, 0, 0, 0, 7] });
  assert.deepEqual(at(days, "marks", "devin"), at(saved, "days.json", "marks", "devin"));
});

test("the Devin mark keeps its other fields, and only a later sign writes the days file", (t) => {
  const w = oldStore(t, { empty: true });
  const mark = { cutThrough: "2026-10-25", later_field: 7, limit_at: NOW - 5000 };
  w.put(w.data(DAYS_FILE), JSON.stringify({ version: 2, marks: { devin: mark }, days: {} }));
  const open = () => {
    const opened = Store.open(w.dataDir, { zone, nowMs: NOW, backfillKeys: 10 }, DEPS);
    assert.ok(opened.ok);
    opened.value.finishBackfill(false);
    return opened.value;
  };
  const first = open();
  first.noteUncounted("devin", NOW - 1000);
  assert.ok(first.flush().ok);
  assert.deepEqual(at(w.json(DAYS_FILE), "marks", "devin"), { ...mark, last_uncounted_at: NOW - 1000 });

  const again = open();
  again.noteUncounted("devin", NOW - 2000);
  const flushed = again.flush();
  assert.ok(flushed.ok && flushed.value.written === 0);
});

test("a day keeps the prompts of names past the cap as other", () => {
  const rows = new DayRows();
  for (let index = 0; index < PROMPT_MODELS_MAX + 4; index += 1) rows.addPrompt(DEVIN_DAY, `swe-${index}`, false);

  const prompts = rows.promptsOn(DEVIN_DAY);

  assert.equal(prompts.size, PROMPT_MODELS_MAX);
  assert.deepEqual(prompts.get("other"), { prompts: 5, withoutCount: 5 });
});

test("a damaged prompt count reads as absent, and the other counts stay", (t) => {
  const prompts = {
    "2026-11-03": { "swe-test": [3, 1], zero: [0, 0], more: [1, 2], text: ["1", "0"], part: [1.5, 0], "a/path": [1, 0], short: [1] },
    "2026-11-02": 7, "2026-02-31": { "swe-test": [1, 0] },
  };
  for (const [saved, expected] of [[prompts, [["swe-test", { prompts: 3, withoutCount: 1 }]]], [7, []], [null, []]] as const) {
    const w = oldStore(t, { empty: true });
    const marks = { devin: { cutThrough: null, prompts: saved } };
    w.put(w.data(DAYS_FILE), JSON.stringify({ version: 2, marks, days: {} }));

    const loaded = loadDayRows(w.dataDir, DEPS);

    assert.ok(loaded.ok);
    assert.deepEqual([...loaded.value.promptsOn("2026-11-03")], expected);
    assert.deepEqual(loaded.value.dates(), saved === prompts ? ["2026-11-03"] : []);
  }
});

// ---------------------------------------------------------------------------
// The requests of Devin's own database in the store
// ---------------------------------------------------------------------------

const keyOf = (name: string): string => createHash("sha256").update(name).digest("hex");
// A time inside the horizon of the 15 minute rows, and one before it.
const IN_ROWS = Date.parse("2026-11-02T09:00:00.000Z");
const BEFORE_ROWS = Date.parse("2026-09-10T09:00:00.000Z");
const NATIVE_FILE = "devindb-dedupe-2026-11-01.json";

const entry = (at: number, input: number, model = "swe-test"): DedupeEntry =>
  [slotOf(at), model, UNKNOWN_FOLDER, input, 2, 0, 3, 5];

function openStore(w: ReturnType<typeof oldStore>, nowMs = NOW): Store {
  const opened = Store.open(w.dataDir, { zone, nowMs, backfillKeys: 10 }, { ...DEPS, nowMs: () => nowMs });
  assert.ok(opened.ok, JSON.stringify(opened));
  if (opened.value.needsBackfill) assert.ok(opened.value.finishBackfill(false).ok);
  // Each flush with a request needs the native part of the mark.
  opened.value.saveDevinNative(opened.value.devinNative() ?? {});
  return opened.value;
}

function apply(store: Store, name: string, incoming: DedupeEntry, rows = true) {
  const applied = store.applyDevinNative(keyOf(name), incoming, rows);
  assert.ok(applied.ok, JSON.stringify(applied));
  return applied.value;
}

const devinOn = (w: ReturnType<typeof oldStore>, date: string): unknown =>
  at(w.json(DAYS_FILE), "days", date, "routes")["devin"];
const bucketsOf = (w: ReturnType<typeof oldStore>, month: string): Record<string, unknown> =>
  at(w.json(`buckets-${month}.json`), "rows") as Record<string, unknown>;

test("a native request goes to the bucket row and the day row one time, and is no prompt", (t) => {
  const w = oldStore(t, { empty: true });
  const first = openStore(w);

  assert.equal(apply(first, "one", entry(IN_ROWS, 10)), "added");
  assert.ok(first.flush().ok);
  const again = openStore(w);

  assert.equal(apply(again, "one", entry(IN_ROWS, 10)), "repeat");
  const flushed = again.flush();
  assert.ok(flushed.ok && flushed.value.written === 0);
  assert.deepEqual(devinOn(w, "2026-11-02"), [10, 2, 0, 3, 5]);
  assert.deepEqual(bucketsOf(w, "2026-11"), { [`${slotOf(IN_ROWS)}|devin|swe-test|unknown`]: [10, 2, 0, 3, 5] });
  assert.deepEqual(Object.keys(at(w.json(NATIVE_FILE), "entries")), [keyOf("one")]);
  assert.equal(Object.hasOwn(at(w.json(DAYS_FILE), "marks", "devin"), "prompts"), false);
  assert.equal(existsSync(w.data("devin-dedupe-2026-11-02.json")), false);
});

test("a larger copy of a request replaces it on the day of its first copy, a smaller one does not", (t) => {
  const w = oldStore(t, { empty: true });
  const first = openStore(w);
  apply(first, "one", entry(IN_ROWS, 10));
  apply(first, "two", entry(IN_ROWS, 100));
  assert.ok(first.flush().ok);
  const again = openStore(w);
  const nextDay = IN_ROWS + 86_400_000;

  assert.equal(apply(again, "one", entry(nextDay, 40, "swe-late")), "replaced");
  assert.equal(apply(again, "one", entry(nextDay, 7)), "repeat");
  assert.ok(again.flush().ok);

  assert.deepEqual(devinOn(w, "2026-11-02"), [140, 4, 0, 6, 10]);
  assert.equal(Object.hasOwn(at(w.json(DAYS_FILE), "days"), "2026-11-03"), false);
  assert.deepEqual(bucketsOf(w, "2026-11"), {
    [`${slotOf(IN_ROWS)}|devin|swe-test|unknown`]: [100, 2, 0, 3, 5],
    [`${slotOf(IN_ROWS)}|devin|swe-late|unknown`]: [40, 2, 0, 3, 5],
  });
});

test("an old request goes to the day row only, and its larger copy changes only that row", (t) => {
  const w = oldStore(t, { empty: true });
  const first = openStore(w);
  assert.equal(apply(first, "old", entry(BEFORE_ROWS, 10), false), "added");
  assert.ok(first.flush().ok);
  const again = openStore(w);

  assert.equal(apply(again, "old", entry(BEFORE_ROWS, 30)), "replaced");
  assert.ok(again.flush().ok);

  assert.deepEqual(devinOn(w, "2026-09-10"), [30, 2, 0, 3, 5]);
  assert.equal(existsSync(w.data("buckets-2026-09.json")), false);
});

test("a lost days file gets each native request back one time, with no prompt and with the sign", (t) => {
  const w = oldStore(t, { empty: true });
  const first = openStore(w);
  apply(first, "one", entry(IN_ROWS, 10));
  apply(first, "old", entry(BEFORE_ROWS, 20), false);
  assert.ok(first.flush().ok);
  unlinkSync(w.data(DAYS_FILE));

  for (let pass = 0; pass < 2; pass += 1) assert.ok(openStore(w).flush().ok);

  assert.deepEqual(devinOn(w, "2026-11-02"), [10, 2, 0, 3, 5]);
  assert.deepEqual(devinOn(w, "2026-09-10"), [20, 2, 0, 3, 5]);
  const mark = at(w.json(DAYS_FILE), "marks", "devin");
  assert.deepEqual([mark["native"], mark["last_uncounted_at"], mark["prompts"]], [{ rebuild: true }, NOW, undefined]);
});

test("native requests and the prompts of 0.19.0 stay apart, also after a lost days file", (t) => {
  const w = oldStore(t);
  const first = openStore(w);
  apply(first, "one", entry(IN_ROWS, 10));
  assert.ok(first.flush().ok);
  assert.deepEqual(at(w.json(DAYS_FILE), "marks", "devin", "prompts", DEVIN_DAY), PROMPTS);
  assert.deepEqual(devinOn(w, DEVIN_DAY), [43, 2, 0, 3, 26]);
  unlinkSync(w.data(DAYS_FILE));

  assert.ok(openStore(w).flush().ok);

  assert.deepEqual(at(w.json(DAYS_FILE), "marks", "devin", "prompts", DEVIN_DAY), PROMPTS);
  assert.deepEqual(devinOn(w, DEVIN_DAY), [43, 2, 0, 3, 26]);
});

test("a full month of native requests takes no more", (t) => {
  const w = oldStore(t, { empty: true });
  const saved = entry(IN_ROWS, 1);
  const entries = Object.fromEntries(Array.from({ length: 200_000 }, (_, index) => [index.toString(16).padStart(64, "0"), saved]));
  w.put(w.data(NATIVE_FILE), JSON.stringify({ version: 2, entries, older: {} }));
  const store = openStore(w);

  assert.equal(apply(store, "one", entry(IN_ROWS, 10)), "full");
});

test("native requests outlast the dedupe days of the logs, and leave with the day rows", (t) => {
  const w = oldStore(t, { empty: true });
  const first = openStore(w);
  apply(first, "old", entry(BEFORE_ROWS, 20), false);
  assert.ok(first.flush().ok);
  const later = openStore(w, Date.parse("2027-03-01T00:00:00Z"));

  assert.equal(apply(later, "old", entry(BEFORE_ROWS, 20)), "repeat");
  assert.ok(later.flush().ok);
  assert.equal(existsSync(w.data("devindb-dedupe-2026-09-01.json")), true);

  assert.ok(openStore(w, Date.parse("2028-02-01T00:00:00Z")).flush().ok);
  assert.equal(existsSync(w.data("devindb-dedupe-2026-09-01.json")), false);
});

test("a damaged file of native requests stops the pass before a write", (t) => {
  const w = oldStore(t, { empty: true });
  for (const body of [{ version: 2, entries: {} }, { version: 2, entries: { bad: entry(IN_ROWS, 1) }, older: {} },
    { version: 2, entries: {}, older: { [keyOf("other")]: entry(BEFORE_ROWS, 1) } }]) {
    w.put(w.data(DAYS_FILE), JSON.stringify({ version: 2, marks: { devin: { cutThrough: null, native: {} } }, days: {} }));
    w.put(w.data(NATIVE_FILE), JSON.stringify(body));
    const store = openStore(w);

    const applied = store.applyDevinNative(keyOf("one"), entry(IN_ROWS, 1), true);

    assert.deepEqual(applied, { ok: false, error: { code: "store_corrupt", file: NATIVE_FILE } });
    unlinkSync(w.data(NATIVE_FILE));
  }
});

test("a flush refuses requests with no native part in the mark", (t) => {
  const w = oldStore(t, { empty: true });
  const opened = Store.open(w.dataDir, { zone, nowMs: NOW, backfillKeys: 10 }, DEPS);
  assert.ok(opened.ok && opened.value.finishBackfill(false).ok);
  apply(opened.value, "one", entry(IN_ROWS, 10));

  assert.deepEqual(opened.value.flush(), { ok: false, error: { code: "internal_error", file: DAYS_FILE } });
});

test("a day with more model names than it can keep stays readable after a new Devin name", (t) => {
  const w = oldStore(t, { empty: true });
  const names = Array.from({ length: DAYS_MAX_MODELS }, (_, index) => `devin|swe-${index}`);
  const day = { routes: { devin: [400, 0, 0, 0, 0] }, models: Object.fromEntries(names.map((name) => [name, [10, 0, 0, 0, 0]])) };
  w.put(w.data(DAYS_FILE), JSON.stringify({ version: 2, marks: { devin: { cutThrough: null } }, days: { "2026-11-02": day } }));
  const store = openStore(w);

  apply(store, "one", entry(IN_ROWS, 10, "swe-new"));
  assert.ok(store.flush().ok);

  const loaded = loadDayRows(w.dataDir, DEPS);
  assert.ok(loaded.ok);
  assert.equal(loaded.value.get("2026-11-02")?.models.size, DAYS_MAX_MODELS);
});
