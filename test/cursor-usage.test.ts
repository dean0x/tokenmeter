import "./isolate.ts";

// Stored Cursor use of the released 0.19.0. No build reads a Cursor folder now: the
// stored use shows until it is too old for a window.

import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { JOURNAL_FILE } from "../src/commit.ts";
import { DAYS_FILE } from "../src/days.ts";
import { LEDGER_FILE, slotOf } from "../src/store.ts";
import { NO_PERIOD_SLOTS } from "../src/analysis.ts";
import { attribute } from "../src/tasks.ts";
import { installSuiteGuard } from "./helpers.ts";
import { NOW, OLD_LOG, at, idsOf, list, oldStore, reply } from "./old-store.ts";

installSuiteGuard();

const STORED = ["buckets-2026-10.json", "buckets-2026-11.json", "cursor-dedupe-2026-10-30.json", "devin-dedupe-2026-11-02.json"];
const OLD_ROOT_COUNTERS = ["cursor_estimates", "cursor_day_full", "cursor_ports_capped"];

const rowOf = (rows: unknown, id: string) => list(rows).find((row) => row["id"] === id);

test("stored Cursor use shows only in the windows that hold it, before and after a new collect", async (t) => {
  const w = oldStore(t);
  for (const collected of [false, true]) {
    if (collected) await w.collect();
    const { data } = await w.ok(["status"]);

    assert.deepEqual(idsOf(data["routes"]), ["proxy", "cursor", "kimi"], `collected: ${collected}`);
    assert.equal(at(rowOf(data["routes"], "cursor"), "tokens", "today")["output"], 0);
    assert.equal(at(rowOf(data["routes"], "cursor"), "tokens", "week")["output"], 40);
    assert.equal(rowOf(at(data, "rolling", "d1")["providers"], "cursor"), undefined);
    for (const days of ["d7", "d30"]) assert.equal(rowOf(at(data, "rolling", days)["providers"], "cursor")?.["out"], 40);
    const limit = rowOf(data["limits"], "cursor");
    assert.equal(limit?.["has_limit"], false);
    assert.equal(at(limit, "use_d30")["out"], 40);
    const day = list(at(data, "periods")["days"]).find((row) => row["start"] === "2026-10-30");
    assert.equal(at(day, "subs", "cursor")["out"], 40);
    // Only the released build made estimate rows for Cursor, and they had no number.
    assert.equal(JSON.stringify([data["provider_estimates"], data["provider_queue"]]).includes("cursor"), false);

    const doctor = (await w.ok(["doctor"])).data;
    assert.equal(at(doctor, "roots")["cursor"], undefined);
    assert.equal(at(doctor, "roots")["devin"], undefined);
    for (const name of OLD_ROOT_COUNTERS) assert.equal(at(doctor, "counters")[name], undefined, name);
  }
});

test("a new snapshot has the Cursor row with no scanned root", async (t) => {
  const w = oldStore(t);
  await w.collect();
  const rows = list(at(w.json("status.json"), "data")["routes"]);
  assert.deepEqual(rows.map((row) => [row["id"], row["root"]]), [["proxy", "ok"], ["cursor", "skipped"]]);
});

test("a collect reads no Subswitch folder, and a second read of an old log adds nothing", async (t) => {
  const w = oldStore(t);
  w.claudeLog(OLD_LOG);
  w.subswitchLogs();
  const before = Object.fromEntries(STORED.map((name) => [name, w.text(name)]));
  const days = at(w.json(DAYS_FILE), "days");
  const oldOffsets = Object.entries(at(w.json(LEDGER_FILE), "files")).filter(([, entry]) => at(entry)["provider"] !== "claude");
  assert.equal(oldOffsets.length, 2);

  for (const pass of [1, 2]) {
    const counters = at((await w.collect()).data, "counters");
    assert.equal(counters["counted"], 0, `pass ${pass}`);
    if (pass === 1) assert.deepEqual(counters["skipped"], { cursor_route: 1, devin_route: 1 });
    assert.deepEqual(counters["roots"], { claude: "scanned", codex: "scanned", kimi: "missing", grok: "missing" });
  }

  for (const [name, text] of Object.entries(before)) assert.ok(w.text(name) === text, name);
  assert.deepEqual(at(w.json(DAYS_FILE), "days"), days);
  const files = at(w.json(LEDGER_FILE), "files");
  for (const [key, entry] of oldOffsets) assert.deepEqual(files[key], entry, "the old offsets stay in the file");
  assert.equal(readdirSync(w.dataDir).some((name) => name.endsWith("dedupe-2026-11-03.json")), false);
});

test("a commit that 0.19.0 did not finish, with Cursor and Devin dedupe days, finishes now", async (t) => {
  const w = oldStore(t);
  w.interrupt();
  assert.equal(existsSync(w.data(JOURNAL_FILE)), true);
  assert.equal(existsSync(w.data("cursor-dedupe-2026-11-03.json")), false);

  await w.collect();

  assert.equal(existsSync(w.data(JOURNAL_FILE)), false);
  assert.equal(readdirSync(w.dataDir).some((name) => name.endsWith(".tmp")), false);
  for (const name of ["cursor-dedupe-2026-11-03.json", "devin-dedupe-2026-11-03.json"]) {
    assert.equal(Object.keys(at(w.json(name), "entries")).length, 1, name);
  }
  const routes = at(w.json(DAYS_FILE), "days", "2026-11-03", "routes");
  assert.deepEqual([routes["cursor"], routes["devin"]], [[100, 3, 0, 5, 20], [11, 0, 0, 0, 7]]);
  assert.deepEqual(at(w.json(DAYS_FILE), "marks", "devin", "prompts", "2026-11-03"), { "swe-test": [1, 0] });
});

test("a new user sees no trace of Cursor or Devin in any output", async (t) => {
  const w = oldStore(t, { empty: true });
  w.claudeLog([reply("msg_a1", "claude-test-1", { requestId: "req_1" }), reply("msg_0a1b2c", "proxy-test")]);
  w.subswitchLogs();
  const sync = JSON.stringify({ windows: [], open: [{ key: "I-1", tags: {} }] });
  const outputs = [
    await w.collect(),
    await w.ok(["tasks", "sync"], sync),
    await w.ok(["status"]),
    await w.ok(["usage"]),
    await w.ok(["doctor"]),
    await w.ok(["estimate"], JSON.stringify({ items: [{ key: "I-1", tags: {} }] })),
    await w.ok(["sessions", "--claude-root", w.path("claude")]),
    await w.ok(["sessions", "--claude-root", w.path("claude"), "--format", "table"]),
  ];
  const stored = readdirSync(w.dataDir).map((name) => `${name}\n${w.text(name)}`);
  for (const [index, text] of [...outputs.map((output) => output.text), ...stored].entries()) {
    assert.doesNotMatch(text, /cursor|devin|subswitch/i, `output ${index}: ${/.{0,120}(cursor|devin|subswitch).{0,80}/i.exec(text)?.[0] ?? ""}`);
  }
});

test("an old snapshot with an unused Cursor row shows no Cursor row", async (t) => {
  const w = oldStore(t);
  const snapshot = w.json("status.json") as { data: { routes: { id: string; tokens: Record<string, Record<string, number>> }[] } };
  for (const route of snapshot.data.routes) {
    if (route.id !== "cursor") continue;
    for (const period of Object.values(route.tokens)) for (const name of Object.keys(period)) period[name] = 0;
  }
  w.put(w.data("status.json"), JSON.stringify(snapshot));

  const { data } = await w.ok(["status"]);

  assert.deepEqual(idsOf(data["routes"]), ["proxy", "kimi"]);
});

test("stored Cursor tokens do not affect tasks even when the folder and slot match", () => {
  const folderKey = "-work-quartz";
  const windows = ["Quartz", "Quartz review"].map((label) => ({
    label, start: NOW - 60_000, end: null, folderKeys: [folderKey], tags: {}, features: {},
  }));
  const tokens = { input: 11, cacheWrite5m: 3, cacheWrite1h: 0, cacheRead: 5, output: 7 };
  const row = { provider: "cursor", folderKey, slot: slotOf(NOW), model: "cursor-test", tokens };
  // The overlapping windows expose a wrongly accepted row through the shared flag.
  const slots = { ...NO_PERIOD_SLOTS, cursor: NO_PERIOD_SLOTS.proxy };

  assert.deepEqual(attribute(windows, [row], slots), attribute(windows, [], slots));
});
