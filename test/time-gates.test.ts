import "./isolate.ts";

// Time gates for the estimates and for the built status, with a full tasks.jsonl
// and with the largest history. They run in each test run. On CI, the limits
// catch a slowdown of about seven times or more. They do not catch the loss of
// every speed improvement.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CALIBRATION_LABEL, type Calibration, analyze, periodSlots } from "../src/analysis.ts";
import { flatTotals } from "../src/prices.ts";

import { withCollectLock } from "../src/collect.ts";
import { DAYS_HORIZON_DAYS, DAYS_MAX_MODELS, TASK_HISTORY_MAX, TASK_HISTORY_TOTAL_MAX } from "../src/core.ts";
import { DAYS_FILE, localDateOf, shiftDate } from "../src/days.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { type EstimateItem, MAX_PROJECTS, estimateFromSignals } from "../src/estimator.ts";
import { localZone } from "../src/periods.ts";
import { type BuildInput, buildStatus } from "../src/status.ts";
import { slotOf } from "../src/store.ts";
import { TASK_ARCHIVE_FILE, TASK_HISTORY_FILE, type TaskEntry, attribute, freezeTasks, loadTaskHistory } from "../src/tasks.ts";
import { makeSandbox } from "./sandbox.ts";

const TASK_COUNTS = [TASK_HISTORY_MAX, TASK_HISTORY_TOTAL_MAX];
const ITEM_COUNT = 500;
const ESTIMATE_LIMIT_MS = 2_000;
const STATUS_LIMIT_MS = 5_000;

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 12);
const READY: Calibration = { ready: true, perPctWeighted: 10, confidence: "medium", intervals: 3, label: CALIBRATION_LABEL };
const CALIBRATIONS = { claude: READY, codex: READY };

// How many repos and types the finished tasks have. With 0 repos, no task has a repo.
interface Shape {
  readonly repos: number;
  readonly types: number;
}

// A deterministic source of numbers from 0 up to 1.
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tagsOf(index: number, repos: number, types: number): Record<string, string> {
  return { type: `type${index % types}`, ...(repos === 0 ? {} : { repo: `repo-${index % repos}` }) };
}

// Finished tasks, one each two hours, with a cost that follows the features. The
// last one ends before NOW. The items have one type that no finished task has.
function fixture(count: number, { repos, types }: Shape) {
  const random = lcg(101);
  const names = ["issue_bytes", "plan_bytes", "brief_bytes", "churn", "files", "commits"];
  const features = (): Record<string, number> => Object.fromEntries(names.flatMap((name) =>
    random() < 0.7 ? [[name, Math.floor(10 ** (1 + 4 * random()))]] : [],
  ));
  const history = Array.from({ length: count }, (_, i): TaskEntry => {
    const own = features();
    const size = Object.values(own).reduce((sum, value) => sum + Math.log1p(value), 0);
    // The costs of two repos lie far apart, so each repo gets a range of its own.
    const cost = Math.exp(4 + 0.3 * size + random() + (repos === 2 ? 3 * (i % 2) : 0));
    const start = NOW - (count - i) * 2 * HOUR;
    return {
      label: `T${i}`, tags: tagsOf(i, repos, types), start, end: start + HOUR / 2, shared: false,
      totals: { claude: flatTotals([cost]), codex: flatTotals([cost / 3]) }, routes: { proxy: flatTotals([]) }, features: own,
    };
  });
  const items = Array.from({ length: ITEM_COUNT }, (_, i): EstimateItem =>
    ({ key: `K${i}`, tags: tagsOf(i, repos, types + 1), features: features() }));
  return { history, items };
}

for (const count of TASK_COUNTS) {
  const shapes: readonly (readonly [string, Shape])[] = [
    ["no repo", { repos: 0, types: 5 }],
    ["2 repos", { repos: 2, types: 5 }],
    ["555 repos", { repos: 555, types: 5 }],
    ["3 tasks for each type", { repos: 0, types: Math.floor(count / 3) }],
  ];
  for (const [name, shape] of shapes) {
    test(`${ITEM_COUNT} estimates from ${count} tasks with ${name} finish in two seconds`, (t) => {
      const { history, items } = fixture(count, shape);
      const start = performance.now();
      const rows = estimateFromSignals(items, history, CALIBRATIONS);
      const elapsed = performance.now() - start;
      t.diagnostic(`${count} tasks, ${name}: ${elapsed.toFixed(0)} ms`);
      assert.equal(rows.length, ITEM_COUNT);
      assert.ok(rows.every((row) => row.basis !== "none" && (row.guidePct?.length ?? 0) === (shape.repos === 0 ? 0 : 3)));
      if (shape.repos > MAX_PROJECTS) {
        const neutral = estimateFromSignals(items, history.map(({ tags: { repo: _repo, ...tags }, ...entry }) => ({ ...entry, tags })), CALIBRATIONS);
        const highs = [rows, neutral].map((list) => list.map((row) => row.basis === "none" ? null : row.weightedHigh));
        assert.notDeepEqual(highs[0], highs[1], "a shared range must shift");
      }
      assert.ok(elapsed < ESTIMATE_LIMIT_MS, `${elapsed} ms`);
    });
  }

  test(`a status from ${count} tasks with ${ITEM_COUNT} items from ${ITEM_COUNT} sources is built in five seconds`, (t) => {
    const { history, items } = fixture(count, { repos: 20, types: 5 });
    const openItems = items.map((item, i) => ({ ...item, source: `source-${i}` }));
    // Each tenth item is open in a folder of its own and has used some tokens.
    const windows = openItems.filter((_, i) => i % 10 === 0).map(({ source, key, tags, features }) =>
      ({ source, label: key, start: NOW - HOUR, end: null, folderKeys: [`folder-${key}`], tags, features }));
    const usageRows = windows.map(({ folderKeys: [folderKey = ""] }) =>
      ({ provider: "claude", model: "m", folderKey, slot: slotOf(NOW), tokens: flatTotals([200]) }));
    const analysis = analyze({ nowMs: NOW, zone: localZone(), rows: usageRows, samples: [], observations: [], collectState: "ok" });
    const input: BuildInput = {
      nowMs: NOW,
      analysis: { ...analysis, subscriptions: analysis.subscriptions.map((entry) => ({ ...entry, calibration: READY })) },
      collectState: "ok",
      progressPct: 100,
      roots: { claude: "scanned", codex: "scanned" },
      usage: attribute(windows, usageRows, periodSlots(analysis)),
      history,
      openItems,
      pool: { mode: "separate", reason: null },
      estimateLog: { lines: [], damaged: false },
    };
    const start = performance.now();
    const { data } = buildStatus(input);
    const elapsed = performance.now() - start;
    t.diagnostic(`${count} tasks, ${ITEM_COUNT} sources: ${elapsed.toFixed(0)} ms`);
    const queues = data.queue_by_source ?? [];
    assert.equal(queues.length, ITEM_COUNT);
    assert.ok(queues.every((queue) => queue.count === 1 && ([
      "expected_pct", "low_pct", "high_pct", "likely_low_pct", "likely_high_pct", "spent_pct",
    ] as const).every((key) => Number.isFinite(queue[key]))), "each source queue has sums");
    assert.equal(queues.filter((queue) => (queue.spent_pct ?? 0) > 0).length, windows.length);
    assert.equal(data.estimates.filter(({ basis }) => basis !== "none").length, ITEM_COUNT);
    assert.ok(elapsed < STATUS_LIMIT_MS, `${elapsed} ms`);
  });
}

test("the 25000-line task conversion over 400 days and the history read each finish in five seconds", (t) => {
  const { dataDir } = makeSandbox(t);
  mkdirSync(dataDir, { mode: 0o700 });
  const zone = { offsetMs: () => 0 };
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const today = localDateOf(zone, NOW);
  const dayMs = 24 * HOUR;
  const models = Object.fromEntries(Array.from({ length: DAYS_MAX_MODELS }, (_, i) =>
    [`claude|claude-haiku-4-5-fixture-${i}m`, [10, 0, 0, 0, 0]]));
  const days = Object.fromEntries(Array.from({ length: DAYS_HORIZON_DAYS }, (_, i) =>
    [shiftDate(today, -i), { routes: { claude: [10 * DAYS_MAX_MODELS, 0, 0, 0, 0] }, models }]));
  writeFileSync(join(dataDir, DAYS_FILE), JSON.stringify({ version: 2, days, marks: {} }), { mode: 0o600 });
  for (const [file, count] of [[TASK_HISTORY_FILE, TASK_HISTORY_MAX], [TASK_ARCHIVE_FILE, TASK_HISTORY_TOTAL_MAX]] as const) {
    const lines = Array.from({ length: count }, (_, i) => JSON.stringify({
      version: 2, label: `${file}:${i}`, tags: {}, features: {}, shared: false,
      start: NOW - (DAYS_HORIZON_DAYS - 1) * dayMs + HOUR * (i % 24), end: NOW - (i % 397) * dayMs,
      claude: [10_000 + i, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0],
    }));
    writeFileSync(join(dataDir, file), `${lines.join("\n")}\n`, { mode: 0o600 });
  }

  const start = performance.now();
  const frozen = withCollectLock(dataDir, deps, (lock) => freezeTasks(dataDir, NOW, true, deps, { lock, conversionZone: zone }));
  const elapsed = performance.now() - start;
  t.diagnostic(`25000 converted tasks: ${elapsed.toFixed(0)} ms`);
  assert.ok(frozen.ok);
  assert.equal(frozen.value.conversionNote, undefined);
  const readStart = performance.now();
  const history = loadTaskHistory(dataDir, deps);
  const readElapsed = performance.now() - readStart;
  t.diagnostic(`25000 converted tasks read: ${readElapsed.toFixed(0)} ms`);
  assert.ok(history.ok);
  assert.equal(history.value.recent.entries.filter(({ models_from }) => models_from === "days").length, TASK_HISTORY_MAX);
  assert.equal(history.value.archive.entries.filter(({ models_from }) => models_from === "days").length, TASK_HISTORY_TOTAL_MAX);
  assert.ok(elapsed < 5_000, `${elapsed} ms`);
  assert.ok(readElapsed < 5_000, `history read: ${readElapsed} ms`);
});
