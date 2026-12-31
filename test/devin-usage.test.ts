import "./isolate.ts";

// Stored Devin use of the released 0.19.0 (its tokens, its prompts and its signs), and
// the requests that collect reads from Devin's own databases.

import assert from "node:assert/strict";
import childProcess, { type spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type CollectInput, DEFAULT_BUDGET, collect } from "../src/collect.ts";
import { JOURNAL_FILE } from "../src/commit.ts";
import { DAYS_MAX_MODELS, PROMPT_MODELS_MAX } from "../src/core.ts";
import { UNKNOWN_FOLDER } from "../src/sources.ts";
import { runDevinHelper } from "../src/spawn.ts";
import { DAYS_FILE, DayRows } from "../src/days.ts";
import type { DevinHelperState, DevinRefused, DevinReply, DevinRequest, DevinStart } from "../src/devin-store.ts";
import type { FsDeps } from "../src/fsafe.ts";
import { type DedupeEntry, Store, fileKeyOf, horizonStartMs, loadDayRows, slotOf } from "../src/store.ts";
import { changeDevinDb, insertRows, makeDevinDb, reply, userMessage } from "./fixtures/devin-db.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";
import { DEPS, NOW, OLD_LOG, at, idsOf, list, oldStore, reply as claudeReply } from "./old-store.ts";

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

// ---------------------------------------------------------------------------
// The pass over Devin's databases. Each database is made up.
// ---------------------------------------------------------------------------

const DAY = 86_400_000;
const HOUR = 3_600_000;
const HORIZON = horizonStartMs(NOW);
const OLDER = BEFORE_ROWS - 9 * DAY;
const iso = (at: number): string => new Date(at).toISOString();
const dateOfMs = (at: number): string => iso(at).slice(0, 10);
// The columns of a made reply with this input.
const columns = (input: number): number[] => [input, 2, 0, 3, 5];
// The time of a made file, with a fraction as a file system gives it.
const FILE_AT = NOW - HOUR;
const stamp = (path: string): void => utimesSync(path, (FILE_AT + 0.5) / 1000, (FILE_AT + 0.5) / 1000);

// A made-up answer of the helper for one database.
interface Fake {
  rows: (DevinReply | DevinRefused)[];
  state: DevinHelperState;
  perStart: number;
  takesMs: number;
}

const fake = (rows: (DevinReply | DevinRefused)[], patch: Partial<Fake> = {}): Fake =>
  ({ rows, state: "ok", perStart: 1000, takesMs: 0, ...patch });

const line = (row: number, id: string, atMs: number, input = 10, model = "swe-test"): DevinReply =>
  ({ row, key: keyOf(id), model, atMs, counts: { input, cacheRead: 3, cacheWrite: 2, output: 5 } });

interface Patch {
  readonly places?: readonly string[];
  readonly nodeVersion?: string;
  readonly input?: Partial<CollectInput>;
}

function native(t: TestContext) {
  const sb = makeSandbox(t);
  mkdirSync(sb.dataDir, { mode: 0o700 });
  const usual = sb.path("home", ".local", "share", "devin", "cli", "sessions.db");
  const second = sb.path("own", "cli", "sessions.db");
  const fakes = new Map<string, Fake>();
  const starts: DevinRequest[] = [];
  const clock = { now: NOW };
  const deps: FsDeps = { ...DEPS, nowMs: () => clock.now };

  // The real helper, or the made answer of a database that has one.
  const start: DevinStart = (text, limits) => {
    const request = JSON.parse(text) as DevinRequest;
    starts.push(request);
    const made = fakes.get(request.path);
    if (made === undefined) return runDevinHelper(text, limits);
    clock.now += made.takesMs;
    const rest = made.rows.filter(({ row }) => row >= request.fromRow);
    const page = rest.slice(0, made.perStart);
    const { dev, ino, size, mtimeMs } = lstatSync(request.path);
    const end = {
      state: made.state, lastRow: page.at(-1)?.row ?? null, done: made.state === "ok" && page.length === rest.length,
      maxRow: made.rows.at(-1)?.row ?? null, db: { dev, ino, size, mtimeMs }, wal: null,
    };
    return { ok: true, value: [...page, { end }].map((item) => `${JSON.stringify(item)}\n`).join("") };
  };

  const input = ({ places = [usual], nodeVersion = process.versions.node, input: patch }: Patch = {}): CollectInput => ({
    dataDir: sb.dataDir, roots: { claude: null, codex: null }, budget: DEFAULT_BUDGET, zone,
    devin: { places, start, nodeVersion }, ...patch,
  });
  const run = (patch: Patch = {}, using: FsDeps = deps) => {
    const done = collect(input(patch), using);
    assert.ok(done.ok, JSON.stringify(done));
    return done.value;
  };
  const days = () => {
    const loaded = loadDayRows(sb.dataDir, deps);
    assert.ok(loaded.ok);
    return loaded.value;
  };
  // The Devin columns of each date that has some.
  const devin = (): Record<string, number[]> => {
    const rows = days();
    return Object.fromEntries(rows.dates().flatMap((date) => {
      const found = rows.get(date)?.routes.get("devin");
      return found === undefined ? [] : [[date, found]];
    }));
  };
  const json = (name: string): unknown => JSON.parse(readFileSync(join(sb.dataDir, name), "utf8"));
  const mark = () => at(json(DAYS_FILE), "marks", "devin");
  const storeOf = (path = usual) => at(mark(), "native", "stores", fileKeyOf(path));
  const sign = (): number | null => days().timesOf("devin", clock.now).uncountedAt;
  // A database that only its made answer reads: the pass looks at the file.
  const made = (answer: Fake, path = usual): Fake => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, "made", { mode: 0o600 });
    stamp(path);
    fakes.set(path, answer);
    return answer;
  };
  // A change of the file, as a write of Devin makes.
  const touch = (path = usual): void => {
    appendFileSync(path, "+");
    stamp(path);
  };
  return { ...sb, usual, second, fakes, starts, clock, deps, input, run, days, devin, json, mark, storeOf, sign, made, touch };
}

const insert = (path: string, messages: readonly string[]): void => {
  const db = new DatabaseSync(path);
  try {
    insertRows(db, messages);
  } finally {
    db.close();
  }
};

test("collect counts each reply of a database one time, on its own day, and a second pass starts nothing", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [
    userMessage(), reply({ id: "new", at: iso(IN_ROWS) }), reply({ id: "old", at: iso(BEFORE_ROWS), model: "swe-old" }),
    reply({ id: "new", at: iso(IN_ROWS), input: 4 }), reply({ id: "new", at: iso(IN_ROWS), input: 40 }),
  ]);

  w.run();

  assert.deepEqual(w.devin(), { "2026-09-10": columns(10), "2026-11-02": columns(40) });
  assert.deepEqual(at(w.json("buckets-2026-11.json"), "rows"), { [`${slotOf(IN_ROWS)}|devin|swe-test|unknown`]: columns(40) });
  assert.equal(existsSync(join(w.dataDir, "buckets-2026-09.json")), false);
  assert.deepEqual([w.mark()["prompts"], w.sign(), w.storeOf()["state"]], [undefined, null, "ok"]);
  const before = [w.starts.length, readFileSync(join(w.dataDir, DAYS_FILE), "utf8")];
  const again = w.run();
  assert.deepEqual([w.starts.length, readFileSync(join(w.dataDir, DAYS_FILE), "utf8"), again.filesWritten], [...before, 0]);
});

test("a new row in an open database counts in the next pass", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [reply({ id: "one", at: iso(IN_ROWS) })]);
  const open = new DatabaseSync(w.usual);
  t.after(() => open.close());
  open.exec("PRAGMA wal_autocheckpoint=0");
  insertRows(open, [reply({ id: "two", at: iso(IN_ROWS) })]);
  w.run();
  assert.deepEqual(w.devin(), { "2026-11-02": [20, 4, 0, 6, 10] });

  insertRows(open, [reply({ id: "three", at: iso(IN_ROWS) })]);
  w.run();

  assert.deepEqual(w.devin(), { "2026-11-02": [30, 6, 0, 9, 15] });
  assert.deepEqual(w.starts.map(({ fromRow }) => fromRow), [0, 3]);
});

test("counts that come later count then, and a reply that never gets them signs one time", (t) => {
  const w = native(t);
  const sent = NOW - HOUR;
  const waits = { input: undefined, output: undefined };
  makeDevinDb(w.usual, [reply({ id: "late", at: iso(sent), ...waits }), reply({ id: "never", at: iso(sent + 1000), ...waits }),
    reply({ id: "done", at: iso(sent) })]);
  w.run();
  assert.deepEqual([w.devin(), w.sign(), w.storeOf()["clean"]], [{ "2026-11-03": columns(10) }, null, false]);

  changeDevinDb(w.usual, `UPDATE message_nodes SET chat_message = json_set(chat_message,
    '$.metadata.metrics.input_tokens', 7, '$.metadata.metrics.output_tokens', 5) WHERE row_id = 1`);
  w.run();
  assert.deepEqual([w.devin(), w.sign()], [{ "2026-11-03": [17, 4, 0, 6, 10] }, null]);
  w.clock.now = sent + DAY + HOUR;
  w.run();

  assert.equal(w.sign(), sent + 1000);
  const settled = [w.starts.length, w.storeOf()["clean"]];
  w.clock.now += DAY;
  w.run();
  assert.deepEqual([w.starts.length, w.storeOf()["clean"]], settled);
  assert.deepEqual(w.starts.map(({ fromRow }) => fromRow), [0, 1, 2]);
});

test("a waiting reply with no time waits from the pass that saw it first", (t) => {
  const w = native(t);
  w.made(fake([{ row: 1, key: null, model: "swe-test", atMs: null, counts: null }]));
  w.run();
  assert.equal(w.sign(), null);

  w.clock.now = NOW + DAY + HOUR;
  w.run();

  assert.equal(w.sign(), FILE_AT);
});

test("a new file and a lower highest row are read in full, and nothing counts two times", (t) => {
  const w = native(t);
  const rows = [reply({ id: "one", at: iso(IN_ROWS) }), reply({ id: "two", at: iso(BEFORE_ROWS) })];
  makeDevinDb(w.usual, [...rows, reply({ id: "gone", at: iso(IN_ROWS) })]);
  w.run();
  const counted = { "2026-09-10": columns(10), "2026-11-02": [20, 4, 0, 6, 10] };
  assert.deepEqual(w.devin(), counted);

  changeDevinDb(w.usual, "DELETE FROM message_nodes WHERE row_id = 3");
  w.run();
  assert.deepEqual([w.devin(), w.sign(), w.starts.map(({ fromRow }) => fromRow)], [counted, null, [0, 4, 0]]);

  const other = w.path("other", "cli", "sessions.db");
  makeDevinDb(other, [...rows, reply({ id: "three", at: iso(IN_ROWS) })]);
  renameSync(other, w.usual);
  w.run();

  assert.deepEqual([w.devin(), w.sign()], [{ ...counted, "2026-11-02": [30, 6, 0, 9, 15] }, null]);
  assert.equal(w.starts.at(-1)?.fromRow, 0);
});

test("a stop in the middle of a flush loses nothing and counts nothing two times", (t) => {
  const stopping = (w: ReturnType<typeof native>, stopAt: number) => {
    let calls = 0;
    const suffix = () => {
      if (calls >= stopAt) throw new Error("flush stopped");
      calls += 1;
      return DEPS.suffix();
    };
    return { deps: { ...w.deps, suffix }, calls: () => calls };
  };
  const seed = () => {
    const w = native(t);
    makeDevinDb(w.usual, [reply({ id: "new", at: iso(IN_ROWS) }), reply({ id: "old", at: iso(BEFORE_ROWS) })]);
    return w;
  };
  const reference = seed();
  const counter = stopping(reference, Number.POSITIVE_INFINITY);
  reference.run({}, counter.deps);
  assert.deepEqual(reference.devin(), { "2026-09-10": columns(10), "2026-11-02": columns(10) });
  const writes = counter.calls();
  assert.ok(writes >= 4, "the flush has several files");

  for (let stopAt = 0; stopAt < writes; stopAt += 1) {
    const w = seed();
    assert.throws(() => w.run({}, stopping(w, stopAt).deps), /flush stopped/);
    w.run();
    w.run();
    assert.deepEqual(w.devin(), reference.devin(), `stopped after ${stopAt} writes`);
  }

  // A stop between the renames: a folder takes the place of one file while the
  // journal is written, the last of the writes.
  for (const target of [DAYS_FILE, NATIVE_FILE, "buckets-2026-11.json"]) {
    const w = seed();
    let calls = 0;
    const suffix = () => {
      calls += 1;
      if (calls === writes) mkdirSync(join(w.dataDir, target));
      return DEPS.suffix();
    };
    assert.equal(collect(w.input(), { ...w.deps, suffix }).ok, false, target);
    rmdirSync(join(w.dataDir, target));
    assert.equal(existsSync(join(w.dataDir, JOURNAL_FILE)), true, target);
    w.run();
    w.run();
    assert.deepEqual(w.devin(), reference.devin(), `stopped before the rename of ${target}`);
  }
});

test("a session that Devin deletes lowers no stored day", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [reply({ id: "new", at: iso(IN_ROWS) }), reply({ id: "old", at: iso(BEFORE_ROWS) })]);
  w.run();
  const counted = w.devin();
  assert.deepEqual(counted, { "2026-09-10": columns(10), "2026-11-02": columns(10) });

  changeDevinDb(w.usual, "DELETE FROM message_nodes");
  w.run();

  assert.deepEqual([w.devin(), w.sign()], [counted, null]);
});

test("after a lost days file the native use comes back one time, and today is left out with the sign", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [reply({ id: "new", at: iso(IN_ROWS) }), reply({ id: "old", at: iso(BEFORE_ROWS) })]);
  w.run();
  const counted = w.devin();
  unlinkSync(join(w.dataDir, DAYS_FILE));
  insert(w.usual, [reply({ id: "today", at: iso(NOW - HOUR) })]);

  w.run();
  w.run();

  assert.deepEqual(w.devin(), counted);
  assert.deepEqual([w.mark()["prompts"], w.sign()], [undefined, NOW]);
  const saved = at(w.mark(), "native") as Record<string, unknown>;
  assert.ok((saved["skipped"] as string[]).includes(dateOfMs(NOW)));
});

test("a mark that cannot be read counts nothing two times", (t) => {
  for (const broken of [7, "text", { done: "yes", stores: [1] }, { skipped: [1], proxy: {}, lost: null, stores: {} }]) {
    const w = native(t);
    makeDevinDb(w.usual, [reply({ id: "new", at: iso(IN_ROWS) }), reply({ id: "old", at: iso(BEFORE_ROWS) })]);
    w.run();
    const counted = w.devin();
    const body = w.json(DAYS_FILE) as { marks: { devin: Record<string, unknown> } };
    body.marks.devin["native"] = broken;
    writeFileSync(join(w.dataDir, DAYS_FILE), JSON.stringify(body));

    w.run();

    assert.deepEqual([w.devin(), w.sign()], [counted, NOW], JSON.stringify(broken));
  }
});

test("dates with Devin use of an earlier build take no request, and all other dates do", (t) => {
  const w = native(t);
  const day = (route: string, model: string) =>
    ({ routes: { [route]: [11, 0, 0, 0, 7] }, models: { [`${route}|${model}`]: [11, 0, 0, 0, 7] } });
  const prompts = { "2026-09-01": { "swe-test": [1, 1] } };
  writeFileSync(join(w.dataDir, DAYS_FILE), JSON.stringify({
    version: 2, marks: { devin: { cutThrough: null, prompts } },
    days: {
      "2026-09-02": day("devin", "swe-test"), "2026-09-03": day("proxy", "SWE-Test-20260101"),
      "2026-09-04": day("proxy", "other-model"), "2026-09-05": day("proxy", "other"),
    },
  }), { mode: 0o600 });
  const slot = slotOf(Date.parse("2026-10-28T09:00:00Z"));
  writeFileSync(join(w.dataDir, "dedupe-2026-10-28.json"),
    JSON.stringify({ version: 2, entries: { "msg_devin_1|req_1": [slot, "swe-test", "unknown", 1, 0, 0, 0, 1] } }), { mode: 0o600 });
  const dates = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04", "2026-09-05", "2026-10-28", "2026-10-29"];
  makeDevinDb(w.usual, dates.map((date) => reply({ id: date, at: `${date}T09:00:00Z` })));

  w.run();

  assert.deepEqual(w.devin(), {
    "2026-09-01": columns(10), "2026-09-02": [11, 0, 0, 0, 7], "2026-09-04": columns(10), "2026-10-29": columns(10),
  });
  // Only the date with proxy use that has no model name is not sure.
  assert.equal(w.sign(), Date.parse("2026-09-05T09:00:00Z"));
  assert.deepEqual(at(w.mark(), "prompts"), prompts);
});

test("a folder of 0.19.0 keeps its prompts and takes requests only on its other dates, also after a step back", async (t) => {
  const w = oldStore(t);
  const db = join(w.home, ".local", "share", "devin", "cli", "sessions.db");
  const devinInput = { places: [db], start: runDevinHelper, nodeVersion: process.versions.node };
  const pass = () => assert.ok(collect({
    dataDir: w.dataDir, roots: { claude: null, codex: null }, budget: DEFAULT_BUDGET, zone, devin: devinInput,
  }, DEPS).ok);
  makeDevinDb(db, [reply({ id: "kept", at: `${DEVIN_DAY}T09:00:00Z` }), reply({ id: "new", at: "2026-10-28T09:00:00Z" })]);
  const before = at(w.json(DAYS_FILE), "days", DEVIN_DAY, "routes")["devin"];

  pass();

  assert.deepEqual(devinOn(w, DEVIN_DAY), before);
  assert.deepEqual(devinOn(w, "2026-10-28"), columns(10));
  assert.deepEqual(at(w.json(DAYS_FILE), "marks", "devin", "prompts", DEVIN_DAY), PROMPTS);
  // 0.19.0 keeps the fields of a mark that it does not know.
  edit<SavedDays>(w, DAYS_FILE, (body) => { body.marks["devin"] = { ...body.marks["devin"], limit_at: NOW - 5000 }; });
  pass();
  assert.deepEqual(devinOn(w, "2026-10-28"), columns(10));
  assert.equal(devinIn((await w.ok(["status"])).data, "d30")?.["prompts"], 5);
});

test("a first pass on an old Node sets no sign, and the old days count one time with a new Node", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [reply({ id: "new", at: iso(IN_ROWS) }), reply({ id: "old", at: iso(BEFORE_ROWS) })]);

  w.run({ nodeVersion: "22.14.0" });
  assert.deepEqual([w.devin(), w.sign(), w.storeOf()["state"], w.starts.length], [{}, null, "node_old", 0]);
  w.run();
  w.run();

  assert.deepEqual([w.devin(), w.sign(), w.starts.length], [{ "2026-09-10": columns(10), "2026-11-02": columns(10) }, null, 1]);
});

test("more old rows than the pass can hold are a cut, with the sign and the day of the cut", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [1, 2, 3].map((index) => reply({ id: `old-${index}`, at: iso(OLDER + index * DAY) })));

  w.run({ input: { maxBackfillKeys: 1 } });

  assert.deepEqual(Object.values(w.devin()), [columns(10)]);
  assert.deepEqual([w.sign(), w.mark()["cutThrough"], w.storeOf()["old"]], [HORIZON - 1, dateOfMs(HORIZON), true]);
});

test("old rows wait for a full read, and after three cut reads the rows that were read are taken", (t) => {
  const w = native(t);
  const rows = [1, 2, 3, 4].map((row) => line(row, `old-${row}`, OLDER + row * DAY));
  w.made(fake(rows, { perStart: 2, takesMs: 30_000 }));

  // The first pass also runs the one-time backfill of the logs: its cut is not counted.
  for (const cuts of [0, 1, 2]) {
    w.run();
    assert.deepEqual([w.devin(), w.sign(), w.storeOf()["state"], w.storeOf()["cuts"]], [{}, null, "backlog", cuts]);
  }
  w.run();
  assert.equal(Object.keys(w.devin()).length, 2);
  assert.deepEqual([w.sign(), w.mark()["cutThrough"], w.storeOf()["old"]], [HORIZON - 1, dateOfMs(HORIZON), true]);
  w.run();

  // The rest was not read in time: each row signs at its time, and none counts.
  assert.equal(Object.keys(w.devin()).length, 2);
  assert.deepEqual([w.storeOf()["state"], w.starts.map(({ fromRow }) => fromRow)], ["ok", [0, 0, 0, 0, 3]]);
});

test("with less than 1 s left for Devin, no helper starts and the database waits in the backlog", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [reply({ id: "new", at: iso(IN_ROWS) })]);

  for (let pass = 0; pass < 4; pass += 1) w.run({ input: { maxBackfillMs: 999 } });

  assert.deepEqual([w.starts.length, w.devin(), w.sign(), w.storeOf()["state"], w.storeOf()["cuts"]], [0, {}, null, "backlog", 0]);
  w.run();
  assert.deepEqual([w.devin(), w.storeOf()["state"]], [{ "2026-11-02": columns(10) }, "ok"]);
});

test("rows from the horizon on count while the old days are open, and no row counts two times", (t) => {
  const w = native(t);
  const answer = w.made(fake([line(1, "new", IN_ROWS), line(2, "old", BEFORE_ROWS)], { perStart: 1, takesMs: 30_000 }));
  w.run();
  assert.deepEqual(w.devin(), { "2026-11-02": columns(10) });

  answer.takesMs = 0;
  w.run();

  assert.deepEqual(w.devin(), { "2026-09-10": columns(10), "2026-11-02": columns(10) });
});

test("an old row that comes after the old days is left out with the sign, unless it is counted", (t) => {
  const w = native(t);
  const answer = w.made(fake([line(1, "old", BEFORE_ROWS)]));
  w.run();
  answer.rows.push(line(2, "old", BEFORE_ROWS));
  w.touch();
  w.run();
  assert.equal(w.sign(), null);

  answer.rows.push(line(3, "missed", BEFORE_ROWS + HOUR));
  w.touch();
  w.run();

  assert.deepEqual(w.devin(), { "2026-09-10": columns(10) });
  assert.equal(w.sign(), BEFORE_ROWS + HOUR);
});

test("a database that comes later adds old rows only to dates with no Devin tokens", (t) => {
  const w = native(t);
  w.made(fake([line(1, "first", BEFORE_ROWS)]));
  w.run();
  w.made(fake([line(1, "same-date", BEFORE_ROWS + HOUR), line(2, "empty-date", OLDER), line(3, "first", BEFORE_ROWS, 50)]), w.second);

  w.run({ places: [w.usual, w.second] });

  assert.deepEqual(w.devin(), { [dateOfMs(OLDER)]: columns(10), "2026-09-10": columns(50) });
  assert.equal(w.sign(), BEFORE_ROWS + HOUR);
});

test("one request in two databases counts one time, with the larger counts on its first day", (t) => {
  const w = native(t);
  w.made(fake([line(1, "new", IN_ROWS), line(2, "old", BEFORE_ROWS, 30)]));
  w.made(fake([line(1, "new", IN_ROWS - DAY, 60), line(2, "old", OLDER, 4)]), w.second);

  w.run({ places: [w.usual, w.second] });

  // A new row is first stored from the first database. Among old rows the earliest time is first.
  assert.deepEqual(w.devin(), { [dateOfMs(OLDER)]: columns(30), "2026-11-02": columns(60) });
});

test("a short fault keeps the rows that passed, and after 24 hours the database is unreadable", (t) => {
  for (const [state, signs] of [["locked", false], ["journal", true], ["wal_no_shm", true]] as const) {
    const w = native(t);
    const answer = w.made(fake([line(1, "first", IN_ROWS)]));
    w.run();
    answer.rows.push(line(2, "new", IN_ROWS));
    answer.state = state;
    w.touch();

    w.run();
    assert.deepEqual([w.devin(), w.sign(), w.storeOf()["next"]], [{ "2026-11-02": [20, 4, 0, 6, 10] }, null, 3], state);
    assert.notEqual(w.storeOf()["state"], "unreadable");
    w.clock.now = NOW + DAY;
    w.run();

    assert.deepEqual([w.storeOf()["state"], w.sign()], ["unreadable", signs ? FILE_AT : null], state);
    answer.state = "ok";
    w.run();
    assert.deepEqual([w.storeOf()["state"], w.storeOf()["faultSince"]], ["ok", null]);
  }
});

test("a wait for a database that gives only faults ends after 24 hours with what it gave, and the sign", (t) => {
  const w = native(t);
  w.made(fake([line(1, "old", BEFORE_ROWS)], { state: "locked" }));
  w.run();
  assert.deepEqual([w.devin(), w.storeOf()["old"]], [{}, false]);
  w.clock.now = NOW + DAY;

  w.run();

  assert.deepEqual([w.devin(), w.storeOf()["old"]], [{ "2026-09-10": columns(10) }, true]);
  assert.deepEqual([w.sign(), w.mark()["cutThrough"]], [HORIZON - 1, dateOfMs(HORIZON)]);
});

test("a format sets the sign at the file time, and an unsafe place at the time of the pass", (t) => {
  for (const state of ["format", "unsafe"] as const) {
    const w = native(t);
    w.made(fake([], { state }));
    w.run();

    assert.equal(w.storeOf()["state"], state);
    assert.equal(w.sign(), state === "unsafe" ? NOW : FILE_AT);
  }
});

test("a refused row signs at its time, and on a date of an earlier build not at all", (t) => {
  const w = native(t);
  const day = { routes: { devin: [11, 0, 0, 0, 7] }, models: {} };
  writeFileSync(join(w.dataDir, DAYS_FILE), JSON.stringify({ version: 2, marks: { devin: { cutThrough: null } },
    days: { "2026-11-02": day } }), { mode: 0o600 });
  const answer = w.made(fake([{ row: 1, fault: "bad_check", atMs: IN_ROWS }]));
  w.run();
  assert.equal(w.sign(), null);

  answer.rows.push({ row: 2, fault: "bad_count", atMs: BEFORE_ROWS });
  w.touch();
  w.run();

  assert.equal(w.sign(), BEFORE_ROWS);
});

test("a clock that goes back counts nothing two times and drops no sign", (t) => {
  const w = native(t);
  const answer = w.made(fake([line(1, "new", IN_ROWS)]));
  w.run();
  w.clock.now = IN_ROWS - 2 * DAY;
  answer.rows.push(line(2, "new", IN_ROWS), { row: 3, fault: "bad_check", atMs: IN_ROWS });
  w.touch();

  w.run();

  assert.deepEqual(w.devin(), { "2026-11-02": columns(10) });
  assert.equal(w.sign(), IN_ROWS - 2 * DAY);
});

test("the helper gets 20 s while old days are open, then 5 s, and the next start goes on in the same pass", (t) => {
  const w = native(t);
  const answer = w.made(fake([line(1, "one", IN_ROWS), line(2, "two", IN_ROWS)], { perStart: 1, takesMs: 1000 }));
  w.run();
  assert.deepEqual(w.starts.map(({ fromRow, budgetMs, maxRows }) => [fromRow, budgetMs, maxRows]),
    [[0, 20_000, 20_000], [2, 19_000, 20_000]]);

  answer.rows.push(line(3, "three", IN_ROWS));
  w.touch();
  w.run();

  assert.equal(w.starts.at(-1)?.budgetMs, 5_000);
});

test("the time of the helper comes out of the scan budget after the old days", (t) => {
  const w = native(t);
  const answer = w.made(fake([line(1, "one", IN_ROWS)]));
  w.run();
  const claude = w.path("claude");
  for (const name of ["a", "b"]) {
    const path = join(claude, "-work-sample", `${name}.jsonl`);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(claudeReply(`msg_${name}`, "claude-test-1", { requestId: name }))}\n`);
    utimesSync(path, NOW / 1000, NOW / 1000);
  }
  answer.rows.push(line(2, "two", IN_ROWS));
  answer.takesMs = 3_000;
  w.touch();

  const report = w.run({ input: { roots: { claude, codex: null }, budget: { bytes: 1_000_000, ms: 3_000 } } });

  assert.deepEqual([report.stoppedBy, report.filesRead < 2], ["time", true]);
});

test("a helper that fails never fails a pass, and the other counts are saved", (t) => {
  const w = native(t);
  w.made(fake([]));
  const claude = w.path("claude");
  const path = join(claude, "-work-sample", "a.jsonl");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(claudeReply("msg_a", "claude-test-1", { requestId: "a" }))}\n`);
  utimesSync(path, NOW / 1000, NOW / 1000);
  for (const error of ["timeout", "output_limit", "error"] as const) {
    const devin = { places: [w.usual], start: () => ({ ok: false, error } as const), nodeVersion: process.versions.node };

    w.run({ input: { roots: { claude, codex: null }, devin } });

    assert.deepEqual(w.days().get("2026-11-02")?.routes.get("claude"), [10, 0, 0, 0, 5], error);
  }
});

test("a pass with no Devin input, or with no database, makes no Devin state", (t) => {
  const w = native(t);
  makeDevinDb(w.usual, [reply({ id: "new", at: iso(IN_ROWS) })]);
  const { devin: _devin, ...bare } = w.input();

  assert.ok(collect(bare, w.deps).ok);
  w.run({ input: { devin: { places: [], start: null, nodeVersion: process.versions.node } } });

  assert.equal(w.starts.length, 0);
  assert.equal(Object.hasOwn(at(w.json(DAYS_FILE), "marks"), "devin"), false);
});

test("the state of a database that is gone is not kept", (t) => {
  const w = native(t);
  w.made(fake([]));
  w.made(fake([], { state: "format" }), w.second);
  w.run({ places: [w.usual, w.second] });
  assert.equal(w.storeOf(w.second)["state"], "format");

  w.run({ places: [w.usual] });

  assert.equal(w.storeOf(w.second)["state"], "ok");
});

test("the collect command reads the database under the home folder, and no other command starts the helper", async (t) => {
  const w = oldStore(t, { empty: true });
  const starts: unknown[] = [];
  const real = childProcess.spawnSync;
  childProcess.spawnSync = ((...call: Parameters<typeof spawnSync>) => {
    starts.push(call[0]);
    return real(...call);
  }) as typeof spawnSync;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawnSync = real;
    syncBuiltinESMExports();
  });
  await w.collect();
  assert.equal(starts.length, 0);
  makeDevinDb(join(w.home, ".local", "share", "devin", "cli", "sessions.db"), [reply({ id: "new", at: iso(IN_ROWS) })]);

  await w.collect();

  assert.deepEqual([starts.length, devinOn(w, "2026-11-02")], [1, columns(10)]);
  const { data } = await w.ok(["status"]);
  assert.equal(devinIn(data, "d7")?.["out"], 5);
  await w.ok(["usage"]);
  assert.equal(starts.length, 1);
});

test("the child check lets only the helper start with an empty environment, on a sandbox database", (t) => {
  const box = makeSandbox(t);
  const helper = join(import.meta.dirname, "..", "src", "devin-read.ts");
  const options = (path: string) => ({ input: JSON.stringify({ path }), env: {}, cwd: "/", shell: false, timeout: 8_000 });
  const inside = box.path("home", "sessions.db");
  for (const [args, given] of [
    [["--no-warnings", join(import.meta.dirname, "helpers.ts")], options(inside)],
    [["--no-warnings", helper], options(join(import.meta.dirname, "sessions.db"))],
    [["--no-warnings", helper, "more"], options(inside)],
    [["--no-warnings", helper], { ...options(inside), cwd: box.home }],
    [["--no-warnings", helper], { ...options(inside), env: { PATH: box.home } }],
  ] as const) {
    assert.throws(() => childProcess.spawnSync(process.execPath, args, given), /explicit env|sandbox/, args.join(" "));
  }
  assert.equal(childProcess.spawnSync(process.execPath, ["--no-warnings", helper], options(inside)).status, 0);
});

test("a long read of Devin takes no time from the one-time backfill of the logs, and only the rest of it", (t) => {
  const w = native(t);
  w.made(fake([line(1, "one", IN_ROWS)], { takesMs: 40_000 }));
  const claude = w.path("claude");
  for (const name of ["a", "b"]) {
    const path = join(claude, "-work-sample", `${name}.jsonl`);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(claudeReply(`msg_${name}`, "claude-test-1", { requestId: name, timestamp: iso(BEFORE_ROWS) }))}\n`);
    utimesSync(path, BEFORE_ROWS / 1000, BEFORE_ROWS / 1000);
  }

  const report = w.run({ input: { roots: { claude, codex: null } } });

  assert.deepEqual([report.backfill.ran, report.backfill.cut], [true, false]);
  assert.deepEqual(w.days().get("2026-09-10")?.routes.get("claude"), [20, 0, 0, 0, 10]);
  assert.equal(w.starts[0]?.budgetMs, 20_000);
});

test("a key that 0.19.0 removed while old days were open does not count its row again", (t) => {
  const w = native(t);
  const answer = w.made(fake([line(1, "new", IN_ROWS), line(2, "old", BEFORE_ROWS)], { perStart: 1, takesMs: 30_000 }));
  w.run();
  // 0.19.0 removes the months that are past its own dedupe days.
  unlinkSync(join(w.dataDir, NATIVE_FILE));
  answer.takesMs = 0;
  answer.perStart = 10;
  w.clock.now = Date.parse("2026-12-20T12:00:00Z");

  w.run();

  assert.deepEqual(w.devin(), { "2026-09-10": columns(10), "2026-11-02": columns(10) });
  assert.equal(w.sign(), IN_ROWS);
});
