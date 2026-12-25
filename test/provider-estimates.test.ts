import "./isolate.ts";

import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { analyze, CALIBRATION_LABEL, type Calibration } from "../src/analysis.ts";
import { flatTotals } from "../src/prices.ts";

import { ok, PROVIDERS_REGISTRY, TASK_HISTORY_MAX } from "../src/core.ts";
import { appendProviderEstimateLines, readProviderEstimateLog, type ProviderLogLine } from "../src/estimate-log.ts";
import { acquireLock, defaultDeps, prepareDataDir, releaseLock } from "../src/fsafe.ts";
import { judgeProvider, readLimitsState, readProviderLimits, readProviderSamples, writeLimitsState, writeProviderLimits,
  type ProviderWindow } from "../src/limits-store.ts";
import { newProviderLogLines, readProviderEstimates, readTaskDeltas, readTaskSamples, type ProviderEstimate } from "../src/provider-estimates.ts";
import { readLatestQuotas } from "../src/quota.ts";
import { limitsOf } from "../src/rolling.ts";
import { buildStatus, type BuildInput } from "../src/status.ts";
import { attribute, type TaskEntry } from "../src/tasks.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const MIN = 60_000;
const NOW = Date.UTC(2026, 10, 3, 12);
const RESET = NOW + 60 * MIN;
const START = NOW - 360 * MIN;
const zone = { offsetMs: () => 0 };
const zero = flatTotals([]);
const item = { key: "open", tags: { type: "fix" }, features: {} };

function task(index: number, start = START + index * 60 * MIN, end = start + 10 * MIN): TaskEntry {
  return { label: `task-${index}`, start, end, tags: { type: "fix" }, features: {}, shared: false,
    totals: { claude: zero, codex: zero }, routes: { proxy: zero } };
}

function point(at: number, pct: number, over: Partial<Extract<ProviderWindow, { unit: "percent" }>> = {}): ProviderWindow {
  return { at, pct, resets_at: RESET, unit: "percent", over: false, pool: "gemini", window: "week", ...over };
}

function input(history: readonly TaskEntry[], samples: readonly ProviderWindow[]): BuildInput & Required<Pick<BuildInput, "providers">> {
  const current = point(NOW, 35);
  return {
    nowMs: NOW, analysis: analyze({ nowMs: NOW, zone, rows: [], samples: [], observations: [], collectState: "ok" }),
    collectState: "ok", progressPct: 100, roots: { claude: "scanned", codex: "scanned" }, usage: [], history,
    openItems: [item], pool: { mode: "combined", weights: { claude: 0.5, gemini: 0.25 } }, estimateLog: { lines: [], damaged: false },
    providerSamples: { gemini: samples },
    providers: { switches: { gemini_limits: "on" }, state: ok({ gemini: { attempt_at: NOW, next_at: NOW + 5 * MIN, outcome: "ok" } }),
      good: ok({ gemini: { good_at: NOW, plan: "other", windows: [{ ...current, anchor: current, prev: null }] } }) },
  };
}

function brackets(tasks: readonly TaskEntry[]): ProviderWindow[] {
  return tasks.flatMap(({ start, end }, i) => [point(start, 10), point(end, 11 + i)]).reverse();
}

function kimiInput(history: readonly TaskEntry[]): BuildInput {
  const week = point(NOW, 35, { pool: "main" });
  return {
    ...input(history, []),
    providers: { switches: { kimi_limits: "on" },
      state: ok({ kimi: { attempt_at: NOW, next_at: NOW + 5 * MIN, outcome: "ok" } }),
      good: ok({ kimi: { good_at: NOW, plan: "other", windows: [{ ...week, anchor: week, prev: null }] } }) },
    providerSamples: { kimi: brackets(history).map((p) => ({ ...p, pool: "main" })) },
  };
}

// One task each hour. The last one ends before NOW.
function kimiRelayHistory(count = 5): readonly TaskEntry[] {
  return Array.from({ length: count }, (_, i) => {
    const entry = task(i, NOW - (count - i) * 60 * MIN);
    return { ...entry, routes: { ...entry.routes, kimi: flatTotals([(i + 1) * 100]) } };
  });
}

test("the provider reader accepts a count of 20,000 tasks and refuses one more", () => {
  const atCap: ProviderEstimate = {
    key: item.key, subscription: "kimi", main: true, basis: "tokens", unit: "weighted_tokens",
    reason: null, low: 100, typical: 200, high: 300, spent: null, n: 20_000,
  };
  assert.deepEqual(readProviderEstimates([atCap, { ...atCap, n: 20_001 }]), [atCap]);
});

test("a status from more tasks than tasks.jsonl holds keeps every provider estimate", () => {
  const rowsOf = (count: number) => buildStatus(input(kimiRelayHistory(count), [])).data.provider_estimates;
  const rows = rowsOf(TASK_HISTORY_MAX + 1);
  assert.deepEqual(rows?.map(({ subscription }) => subscription), rowsOf(5)?.map(({ subscription }) => subscription));
  assert.equal(rows?.find(({ subscription }) => subscription === "kimi")?.n, TASK_HISTORY_MAX + 1);
});

test("TP-47/49/50/93: five isolated tasks give quartiles, no open spent, and a sum of medians", () => {
  const history = Array.from({ length: 5 }, (_, i) => task(i));
  const { data } = buildStatus(input(history, brackets(history)));
  assert.equal(data.provider_estimates?.[0]?.main, true);
  assert.deepEqual(data.provider_estimates?.find(({ subscription }) => subscription === "gemini"), {
    key: item.key, subscription: "gemini", main: false, basis: "pct_delta", unit: "pct", reason: "open_window",
    low: 2, typical: 3, high: 4.6, spent: null, n: 5,
  });
  assert.deepEqual(data.provider_queue?.find(({ subscription }) => subscription === "gemini"), {
    subscription: "gemini", unit: "pct_window", stat: "sum_p50", expected: 3, low: 2, high: 4.6, n_items: 1, reason: null,
  });
});

test("four valid percent costs do not give a range", () => {
  const history = Array.from({ length: 4 }, (_, i) => task(i));
  const { data } = buildStatus(input(history, brackets(history)));
  assert.partialDeepStrictEqual(data.provider_estimates?.find(({ subscription }) => subscription === "gemini"), {
    basis: "none", reason: "few_tasks", n: 4, low: null, typical: null, high: null,
  });
});

test("a percent range uses the matching type only if at least five costs match", () => {
  const history = Array.from({ length: 9 }, (_, i) => ({
    ...task(i, START + i * 30 * MIN), tags: { type: i < 4 ? "review" : "fix" },
  }));
  const openItems = [item, { ...item, key: "review-item", tags: { type: "review" } }];
  const { data } = buildStatus({ ...input(history, brackets(history)), openItems });
  const gemini = data.provider_estimates?.filter(({ subscription }) => subscription === "gemini");
  assert.partialDeepStrictEqual(gemini, [
    { key: item.key, basis: "pct_delta", n: 5, low: 6, typical: 7, high: 8.6 },
    { key: "review-item", basis: "pct_delta", n: 9, low: 3, typical: 5, high: 8.2 },
  ]);
});

test("TP-99/46: adjacent tasks in the same bracket are excluded, but an isolated task adds its delta", () => {
  const history = [task(0, START, START + 5 * MIN), task(1, START + 5 * MIN, START + 10 * MIN), task(2)];
  const samples = [point(START, 10), point(START + 10 * MIN, 20), ...brackets(history.slice(2))];
  const configured = input(history, samples);
  const { data } = buildStatus({ ...configured, pool: { mode: "combined", weights: { gemini: 0.25 } } });
  assert.equal(data.tasks.find(({ label }) => label === "task-2")?.pool_pct, 0.25);
  for (const label of ["task-0", "task-1"]) {
    assert.deepEqual(data.tasks.find((row) => row.label === label)?.pool_excluded, [{ id: "gemini", reason: "shared_account" }]);
  }
});

for (const [reason, points] of [
  ["sample_gap", [point(START - 16 * MIN, 10), point(START + 10 * MIN, 15)]],
  ["ambiguous_pool", [point(START, 10, { pool: "claude_gpt" }), point(START + 10 * MIN, 15, { pool: "claude_gpt" })]],
  ["negative", [point(START, 10), point(START + 10 * MIN, 9)]],
  ["reset_between", [point(START, 10, { resets_at: START + 5 * MIN }), point(START + 10 * MIN, 15)]],
] as const) {
  test(`TP-47/48: rejects a bracket with ${reason}`, () => {
    const { data } = buildStatus(input([task(0)], points));
    assert.equal(data.provider_estimates?.find(({ subscription }) => subscription === "gemini")?.reason, reason);
  });
}

test("a task shorter than one sample interval has no percent cost", () => {
  const short = task(0, START, START + 5 * MIN - 1);
  const full = task(1, START + 60 * MIN, START + 65 * MIN);
  const history = [short, full];
  const { data } = buildStatus(input(history, [point(short.start, 10), point(short.start + 5 * MIN, 20),
    point(full.start, 20), point(full.end, 30)]));
  assert.deepEqual(data.tasks.find(({ label }) => label === short.label)?.pool_excluded, [{ id: "gemini", reason: "sample_gap" }]);
  assert.equal(data.tasks.find(({ label }) => label === full.label)?.pool_pct, 2.5);
});

test("TP-92/98: relay history gives token ranges even with provider limits off", () => {
  const configured = input(kimiRelayHistory(), []);
  for (const switches of [configured.providers.switches, {}]) {
    const { data } = buildStatus({ ...configured, providers: { ...configured.providers, switches } });
    assert.partialDeepStrictEqual(data.provider_estimates?.find(({ subscription }) => subscription === "kimi"), {
      basis: "tokens", unit: "weighted_tokens", typical: 300, n: 5,
    });
    assert.partialDeepStrictEqual(data.provider_queue?.find(({ subscription }) => subscription === "kimi"), {
      unit: "weighted_tokens", stat: "sum_p50", expected: 300,
    });
  }
});

test("TP-29: Devin use in the task history adds no Devin row to the estimates or the queue", () => {
  const history = kimiRelayHistory();
  const withDevin = history.map((entry) => {
    const routes = { ...entry.routes, devin: flatTotals([100]) };
    return { ...entry, routes };
  });
  const listsOf = (entries: readonly TaskEntry[]) => {
    const { provider_estimates, provider_queue } = buildStatus(input(entries, [])).data;
    return { provider_estimates, provider_queue };
  };
  const plain = listsOf(history);
  assert.ok(plain.provider_estimates?.some(({ subscription }) => subscription === "kimi"));
  assert.deepEqual(listsOf(withDevin), plain);
  assert.equal(JSON.stringify(plain).includes("devin"), false);
});

test("Kimi prefers relay tokens for both estimates and queue totals when weekly limits are known", () => {
  const { data } = buildStatus(kimiInput(kimiRelayHistory()));
  assert.partialDeepStrictEqual(data.provider_estimates?.find(({ subscription }) => subscription === "kimi"), {
    unit: "weighted_tokens", typical: 300,
  });
  assert.partialDeepStrictEqual(data.provider_queue?.find(({ subscription }) => subscription === "kimi"), {
    unit: "weighted_tokens", expected: 300,
  });
});

test("Kimi uses the weekly percent unit for both estimates and queue totals without relay history", () => {
  const configured = kimiInput(Array.from({ length: 5 }, (_, i) => task(i)));
  for (const openItems of [[item, { ...item, key: "second" }], []]) {
    const { data } = buildStatus({ ...configured, openItems });
    const estimates = data.provider_estimates?.filter((row) => row.subscription === "kimi");
    assert.deepEqual(estimates?.map(({ unit, typical }) => [unit, typical]), openItems.map(() => ["pct", 3]));
    assert.partialDeepStrictEqual(data.provider_queue?.find(({ subscription }) => subscription === "kimi"), {
      unit: "pct_window", expected: 3 * openItems.length, stat: "sum_p50", n_items: openItems.length,
    });
  }
});

test("Kimi and Gemini keep their queue units with or without open items", () => {
  const configured = input([], []);
  for (const [openItems, reason] of [[configured.openItems, "no_limits"], [[], null]] as const) {
    const { data } = buildStatus({ ...configured, openItems });
    if (openItems.length > 0) {
      assert.partialDeepStrictEqual(data.provider_estimates?.find(({ subscription }) => subscription === "kimi"), {
        unit: "weighted_tokens", reason: "no_limits",
      });
    }
    assert.partialDeepStrictEqual(data.provider_queue?.find(({ subscription }) => subscription === "kimi"), {
      unit: "weighted_tokens", n_items: openItems.length, reason,
    });
    assert.partialDeepStrictEqual(data.provider_queue?.find(({ subscription }) => subscription === "gemini"), {
      unit: "pct_window", n_items: openItems.length,
    });
  }
});

const cursorSwitch = PROVIDERS_REGISTRY.cursor.limits.switchKey;

function cursorMonth(at: number, pct: number): ProviderWindow {
  return point(at, pct, { pool: "included", window: "month" });
}

function cursorInput(history: readonly TaskEntry[]): BuildInput & Required<Pick<BuildInput, "providers">> {
  const current = cursorMonth(NOW, 35);
  return {
    ...input(history, []),
    providers: { switches: { [cursorSwitch]: "on" },
      state: ok({ cursor: { attempt_at: NOW, next_at: NOW + 5 * MIN, outcome: "ok" } }),
      good: ok({ cursor: { good_at: NOW, plan: "other", windows: [{ ...current, anchor: current, prev: null }] } }) },
    providerSamples: { cursor: history.flatMap(({ start, end }) => [cursorMonth(start, 10), cursorMonth(end, 20)]) },
  };
}

test("TP-38: known Cursor limits supply no estimate range, self-check or task delta", () => {
  const history = Array.from({ length: 5 }, (_, i) => task(i));
  const configured = cursorInput(history);
  const { state, good } = configured.providers;
  assert.equal(judgeProvider(state, good, { id: "cursor", setting: "on" }, NOW).state, "known");
  const { data } = buildStatus(configured);
  assert.partialDeepStrictEqual(data.provider_estimates?.find(({ subscription }) => subscription === "cursor"), {
    unit: "pct", basis: "none", reason: "no_limits", low: null, typical: null, high: null, n: 0,
  });
  assert.partialDeepStrictEqual(data.provider_queue?.find(({ subscription }) => subscription === "cursor"), {
    unit: "pct_window", reason: "no_limits", expected: null,
  });
  assert.equal(data.self_check_by_provider?.some(({ subscription }) => subscription === "cursor"), false);
  assert.deepEqual(data.tasks.flatMap(({ pool_deltas }) => pool_deltas ?? []), []);
});

test("TP-38: task estimates do not load samples from a known Cursor month", (t) => {
  const box = makeSandbox(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  assert.ok(prepareDataDir(box.dataDir).ok);
  const sample = cursorMonth(NOW, 35);
  writeFileSync(box.path("data", "limits-cursor-2026-11.jsonl"), `${JSON.stringify(sample)}\n`, { mode: 0o600 });
  assert.deepEqual(readProviderSamples(box.dataDir, "cursor", ["2026-11"], deps), [sample]);
  assert.deepEqual(readTaskSamples(box.dataDir, cursorInput([]).providers, NOW, deps), {});
});

test("TP-38: a saved Cursor task delta is not accepted", () => {
  const gemini = { id: "gemini", pct: 10, reason: null };
  assert.deepEqual(readTaskDeltas([gemini, { ...gemini, id: "cursor" }]), [gemini]);
});

function cursorStore(t: TestContext) {
  const box = makeSandbox(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  assert.ok(prepareDataDir(box.dataDir).ok);
  const lock = acquireLock(box.path("data", "refresh.lock"), deps);
  assert.ok(lock.ok);
  t.after(() => { releaseLock(lock.value, deps); });
  return { box, deps, log: box.path("data", "limits-cursor-2026-11.jsonl") };
}

function cursorUpdate(point: ProviderWindow) {
  return { cursor: { good_at: point.at, plan: "other", windows: [point] } };
}

test("TP-47: a full Cursor sample log does not prevent a fresh known snapshot", (t) => {
  const { box, deps, log } = cursorStore(t);
  const fullLog = Buffer.alloc(1024 * 1024, 32);
  writeFileSync(log, fullLog, { mode: 0o600 });

  const current = cursorMonth(NOW, 35);
  const { dataDir } = box;
  const saved = writeProviderLimits(dataDir, cursorUpdate(current), deps);
  assert.ok(saved.ok);
  const outcome = saved.value.cursor;
  assert.equal(outcome, "ok");
  assert.ok(writeLimitsState(dataDir, { cursor: { attempt_at: NOW, next_at: NOW + 5 * MIN, outcome } }, deps).ok);
  const available = judgeProvider(readLimitsState(dataDir, deps), readProviderLimits(dataDir, deps),
    { id: "cursor", setting: "on" }, NOW);
  assert.partialDeepStrictEqual(available, { state: "known", last_good_at: NOW,
    windows: [{ pool: "included", window: "month", pct: 35 }] });
  assert.deepEqual(readFileSync(log), fullLog);
});

test("A linked Cursor sample log stays intact and gives an unsafe outcome with a fresh snapshot", { skip: process.platform === "win32" }, (t) => {
  const { box, deps, log } = cursorStore(t);
  const target = box.path("target");
  writeFileSync(target, "unchanged", { mode: 0o600 });
  symlinkSync(target, log);

  const saved = writeProviderLimits(box.dataDir, cursorUpdate(cursorMonth(NOW, 35)), deps);

  assert.equal(readlinkSync(log), target);
  assert.equal(readFileSync(target, "utf8"), "unchanged");
  assert.partialDeepStrictEqual(readProviderLimits(box.dataDir, deps), ok({ cursor: { good_at: NOW, windows: [{ pct: 35 }] } }));
  assert.deepEqual(saved, ok({ cursor: "unsafe" }));
});

test("A full Cursor sample log does not override a switch or deadline stop", (t) => {
  const { box: { dataDir }, deps, log } = cursorStore(t);
  writeFileSync(log, Buffer.alloc(1024 * 1024, 32), { mode: 0o600 });
  const update = cursorUpdate(cursorMonth(NOW, 35));
  for (const stop of ["off", "timeout"] as const) {
    assert.deepEqual(writeProviderLimits(dataDir, update, deps, () => stop), ok({ cursor: stop }));
    assert.deepEqual(readProviderLimits(dataDir, deps), ok({}));
  }
});

test("Cursor refuses a folder that changes before a sample or snapshot write", { skip: process.platform === "win32" }, (t) => {
  const { box: { dataDir, path }, deps, log } = cursorStore(t);
  const update = cursorUpdate(cursorMonth(NOW, 35));
  const changeMode = () => { chmodSync(dataDir, 0o777); return null; };
  try {
    assert.deepEqual(writeProviderLimits(dataDir, update, deps, changeMode), { ok: false, error: "unsafe" });
    assert.equal(existsSync(log), false);
    assert.equal(existsSync(path("data", "provider-limits.json")), false);
    assert.deepEqual(writeLimitsState(dataDir, {}, deps), { ok: false, error: "unsafe" });
    assert.equal(existsSync(path("data", "limits-state.json")), false);
  } finally {
    chmodSync(dataDir, 0o700);
  }
});

test("A refused Cursor sample does not permit a snapshot in a changed folder", { skip: process.platform === "win32" }, (t) => {
  const { box, deps, log } = cursorStore(t);
  writeFileSync(log, Buffer.alloc(1024 * 1024, 32), { mode: 0o600 });
  try {
    const saved = writeProviderLimits(box.dataDir, cursorUpdate(cursorMonth(NOW, 35)), deps, () => {
      chmodSync(box.dataDir, 0o777);
      return null;
    });
    assert.deepEqual(saved, { ok: false, error: "unsafe" });
    assert.equal(existsSync(box.path("data", "provider-limits.json")), false);
  } finally {
    chmodSync(box.dataDir, 0o700);
  }
});

test("Cursor accepts no key or hold time in its saved attempt", (t) => {
  const { box, deps } = cursorStore(t);
  const state = box.path("data", "limits-state.json");
  const attempt = { attempt_at: NOW, outcome: "auth", next_at: NOW + 360 * MIN };
  for (const extra of [{ key: "a".repeat(64) }, { hold_until: attempt.next_at }]) {
    const providers = { cursor: { ...attempt, ...extra } };
    assert.deepEqual(writeLimitsState(box.dataDir, providers, deps), { ok: false, error: "shape" });
    writeFileSync(state, JSON.stringify({ version: 1, providers }), { mode: 0o600 });
    assert.deepEqual(readLimitsState(box.dataDir, deps), { ok: false, error: "shape" });
  }
});

test("Cursor accepts only its registry pools on read and write", (t) => {
  const { box, deps, log } = cursorStore(t);
  const update = cursorUpdate({ ...cursorMonth(NOW, 35), pool: "other" });
  assert.deepEqual(writeProviderLimits(box.dataDir, update, deps), ok({ cursor: "shape" }));
  assert.equal(existsSync(log), false);
  const good = box.path("data", "provider-limits.json");
  assert.equal(existsSync(good), false);
  writeFileSync(good, JSON.stringify({ version: 1, providers: update }), { mode: 0o600 });
  assert.deepEqual(readProviderLimits(box.dataDir, deps), { ok: false, error: "shape" });
});

test("Cursor adds a sample only when the value or reset changes", (t) => {
  const { box: { dataDir }, deps, log } = cursorStore(t);
  const first = cursorMonth(NOW - 15 * MIN, 10);
  const repeat = { ...first, at: NOW - 10 * MIN };
  const changed = { ...first, at: NOW - 5 * MIN, pct: 11 };
  const reset = { ...changed, at: NOW, resets_at: RESET + MIN };
  for (const sample of [first, repeat, changed, reset]) {
    assert.deepEqual(writeProviderLimits(dataDir, cursorUpdate(sample), deps), ok({ cursor: "ok" }));
  }
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 3);
  assert.deepEqual(readProviderSamples(dataDir, "cursor", ["2026-11"], deps), [first, changed, reset]);
});

const spendBefore = { at: NOW - 10 * MIN, pct: 10, resets_at: RESET, unit: "usd", over: false,
  pool: "spend", window: "month", used_cents: 100, limit_cents: 1_000 } as const;
const spendAfter = { ...spendBefore, at: NOW, pct: 20, limit_cents: 500 };

test("TP-48: a Cursor spend cap change starts a new forecast anchor", (t) => {
  const { box: { dataDir }, deps } = cursorStore(t);
  for (const sample of [spendBefore, spendAfter]) {
    assert.deepEqual(writeProviderLimits(dataDir, cursorUpdate(sample), deps), ok({ cursor: "ok" }));
  }
  const configured = cursorInput([]);
  const good = readProviderLimits(dataDir, deps);
  const limits = limitsOf([], readLatestQuotas(dataDir, NOW, deps), null, { ...configured.providers, good, nowMs: NOW });
  assert.partialDeepStrictEqual(limits.find(({ id }) => id === "cursor"), {
    state: "known", windows: [{ pool: "spend", used_cents: 100, limit_cents: 500, forecast: null, forecast_reason: "few_samples" }],
  });
  assert.ok(good.ok);
  assert.partialDeepStrictEqual(good.value.cursor?.windows[0], { anchor: { at: NOW, limit_cents: 500 }, prev: null });
});

test("A saved Cursor forecast cannot use samples with different spend caps", (t) => {
  const { box, deps } = cursorStore(t);
  const mixedCaps = { ...spendAfter, anchor: spendAfter, prev: spendBefore };
  writeFileSync(box.path("data", "provider-limits.json"), JSON.stringify({ version: 1, providers: cursorUpdate(mixedCaps) }), { mode: 0o600 });
  assert.deepEqual(readProviderLimits(box.dataDir, deps), { ok: false, error: "shape" });
});

test("TP-50: Codex spent uses the open Codex window, not the Claude window", () => {
  const configured = input([], []);
  const [window] = attribute([{ ...task(0), label: item.key, end: null, folderKeys: [] }], []);
  assert.ok(window);
  const { data } = buildStatus({ ...configured, usage: [{ ...window, totals: { claude: flatTotals([123]), codex: flatTotals([456]) } }] });
  assert.equal(data.provider_estimates?.[0]?.subscription, "codex");
  assert.equal(data.provider_estimates?.[0]?.spent, 456);
  assert.partialDeepStrictEqual(data.provider_queue?.find(({ subscription }) => subscription === "codex"), { unit: "pct_week", stat: "mean" });
});

test("the provider log records only new or changed rows with a closed range, except Claude", () => {
  const tokens = { key: item.key, subscription: "kimi", unit: "weighted_tokens", basis: "tokens",
    low: 100, typical: 200, high: 300 } as const;
  const percent = { key: item.key, subscription: "gemini", unit: "pct", basis: "pct_delta", low: 1, typical: 2, high: 3 } as const;
  const metadata = { main: false, reason: null, spent: null, n: 5 };
  const rows: readonly ProviderEstimate[] = [
    { ...tokens, ...metadata }, { ...percent, ...metadata },
    { ...tokens, ...metadata, subscription: "claude" }, { ...tokens, ...metadata, subscription: "codex", high: null },
  ];

  const first = newProviderLogLines(rows, [], NOW);
  assert.deepEqual(first, [{ ...tokens, at: NOW }, { ...percent, at: NOW }]);
  assert.deepEqual(newProviderLogLines(rows, first, NOW + MIN), []);
  const changed = rows.map((row) => row.subscription === "kimi" ? { ...row, typical: 250 } : row);
  assert.deepEqual(newProviderLogLines(changed, first, NOW + MIN), [{ ...tokens, typical: 250, at: NOW + MIN }]);
});

const codexRange = { subscription: "codex", unit: "weighted_tokens", basis: "tokens", low: 90, typical: 100, high: 110 } as const;

function codexHistory(): readonly TaskEntry[] {
  return Array.from({ length: 5 }, (_, i) => {
    const entry = task(i);
    return { ...entry, totals: { ...entry.totals, codex: flatTotals([100]) } };
  });
}

function codexLogCheck(history: readonly TaskEntry[], lines: readonly ProviderLogLine[]) {
  const { data } = buildStatus({ ...input(history, []), providerLog: { lines, damaged: false } });
  return data.self_check_by_provider?.find(({ subscription }) => subscription === "codex");
}

test("the Codex check excludes version four and unversioned ranges", () => {
  const history = codexHistory();
  const lines = history.map(({ label: key, start: at }, i) => ({ at, key, ...codexRange, ...(i % 2 ? { estimator: 4 } : {}) }));
  assert.partialDeepStrictEqual(codexLogCheck(history, lines), { n: 0, hit_rate: null });
});

test("the provider log writes a fresh Codex version even when its range does not change", () => {
  const row = { ...codexRange, key: item.key, main: false, reason: null, spent: null, n: 5 };
  const before = { ...codexRange, key: row.key, at: NOW - MIN, estimator: 4 };
  const fresh = newProviderLogLines([row], [before], NOW);
  assert.deepEqual(fresh, [{ ...before, at: NOW, estimator: 5 }]);
  assert.deepEqual(newProviderLogLines([row], fresh, NOW + MIN), []);
});

test("the provider log skips malformed Codex versions but reads lines with no version", (t) => {
  const { dataDir, path } = makeSandbox(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  assert.ok(prepareDataDir(dataDir, deps).ok);
  const legacy = { at: NOW - MIN, key: item.key, ...codexRange };
  const invalid = [0, -1, 5.5, "5", true, null, Number.MAX_SAFE_INTEGER + 1];
  const lines = [legacy, ...invalid.map((estimator) => ({ ...legacy, estimator }))];
  writeFileSync(path("data", "provider-estimates-2026-11.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
  assert.deepEqual(readProviderEstimateLog(dataDir, NOW, deps).lines, [legacy]);
});

test("the provider log refuses a non-finite Codex version on append", (t) => {
  const { dataDir, path } = makeSandbox(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  assert.ok(prepareDataDir(dataDir, deps).ok);
  const access = readProviderEstimateLog(dataDir, NOW, deps);
  const bad = { at: NOW, key: item.key, ...codexRange, estimator: NaN };
  assert.deepEqual(appendProviderEstimateLines(dataDir, [bad], access, deps), { appended: 0, failed: 1, full: 0 });
  assert.equal(existsSync(path("data", "provider-estimates-2026-11.jsonl")), false);
});

test("the Codex check scores version five ranges after a write and read but skips a line with no range", (t) => {
  const { dataDir } = makeSandbox(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  assert.ok(prepareDataDir(dataDir, deps).ok);
  const history = codexHistory();
  const lines = history.map(({ label: key, start: at }) => ({ at, key, ...codexRange, estimator: 5 }));
  const none = { at: START + 1, key: "task-0", subscription: "codex", unit: "weighted_tokens",
    basis: "none", low: null, typical: null, high: null, estimator: 5 } as const;
  const access = readProviderEstimateLog(dataDir, NOW, deps);
  assert.equal(appendProviderEstimateLines(dataDir, lines, access, deps).appended, 5);
  const read = readProviderEstimateLog(dataDir, NOW, deps);
  assert.deepEqual(read.lines, lines);
  assert.partialDeepStrictEqual(codexLogCheck(history, read.lines), { n: 5, hit_rate: 1 });
  assert.equal(appendProviderEstimateLines(dataDir, [none], access, deps).appended, 1);
  assert.partialDeepStrictEqual(codexLogCheck(history, readProviderEstimateLog(dataDir, NOW, deps).lines), { n: 4, hit_rate: null });
});

test("Kimi keeps the same task costs and log bytes", (t) => {
  const { dataDir, path } = makeSandbox(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  assert.ok(prepareDataDir(dataDir, deps).ok);
  const history = kimiRelayHistory();
  const { providerLogLines } = buildStatus(kimiInput(history));
  const kimi = providerLogLines.filter(({ subscription }) => subscription === "kimi");
  assert.deepEqual(history.map((entry) => entry.routes.kimi?.weighted), [100, 200, 300, 400, 500]);
  assert.equal(appendProviderEstimateLines(dataDir, kimi, readProviderEstimateLog(dataDir, NOW, deps), deps).appended, 1);
  assert.equal(readFileSync(path("data", "provider-estimates-2026-11.jsonl"), "utf8"),
    `{"at":${NOW},"key":"open","subscription":"kimi","unit":"weighted_tokens","basis":"tokens","low":200,"typical":300,"high":460}\n`);
});

test("TP-51: scores use the item key, provider and unit", () => {
  const history = Array.from({ length: 5 }, (_, i) => {
    const entry = task(i);
    return { ...entry, routes: { ...entry.routes, kimi: flatTotals([100]) } };
  });
  const configured = input(history, brackets(history));
  const lines = history.flatMap(({ label: key, start }, i) => {
    const base = { at: start - 1, key };
    return [
      { ...base, subscription: "kimi", unit: "weighted_tokens", basis: "tokens", low: 90, typical: 100, high: 110 },
      { ...base, subscription: "gemini", unit: "pct", basis: "pct_delta", low: 0, typical: 2, high: i === 4 ? 3 : 5 },
      { ...base, at: start, subscription: "kimi", unit: "pct", basis: "pct_delta", low: 0, typical: 0, high: 0 },
      { ...base, at: start, key: "other", subscription: "gemini", unit: "pct", basis: "pct_delta", low: 0, typical: 0, high: 0 },
    ] as const;
  });
  const { data } = buildStatus({ ...configured, providerLog: { lines, damaged: false } });
  assert.deepEqual(data.self_check_by_provider?.find(({ subscription }) => subscription === "kimi"), {
    subscription: "kimi", unit: "weighted_tokens", n: 5, hit_rate: 1,
  });
  assert.deepEqual(data.self_check_by_provider?.find(({ subscription }) => subscription === "gemini"), {
    subscription: "gemini", unit: "pct", n: 5, hit_rate: 0.8,
  });
});

test("failed or stale limits do not qualify a percent bracket", () => {
  const history = Array.from({ length: 5 }, (_, i) => task(i));
  const configured = input(history, brackets(history));
  const providers = configured.providers;
  assert.ok(providers);
  const { data } = buildStatus({ ...configured, providers: { ...providers,
    state: ok({ gemini: { attempt_at: NOW, next_at: NOW + 5 * MIN, outcome: "timeout" } }) } });
  assert.partialDeepStrictEqual(data.provider_estimates?.find(({ subscription }) => subscription === "gemini"), {
    basis: "none", reason: "no_limits", low: null, typical: null, high: null,
  });
});

test("Codex shared token estimates use the repo offset from their own history", () => {
  const history = Array.from({ length: 30 }, (_, i) => {
    const entry = task(i, START - (30 - i) * 120 * MIN);
    const codex = flatTotals([100 + i]);
    return { ...entry, tags: i % 3 === 2 ? { repo: "alpha" } : {}, totals: { claude: zero, codex } };
  });
  const configured = input(history, []);
  const calibration: Calibration = { ready: true, perPctWeighted: 100, intervals: 5, confidence: "high", label: CALIBRATION_LABEL };
  const analysis = { ...configured.analysis, subscriptions: configured.analysis.subscriptions.map((sub) => ({ ...sub, calibration })) };
  const openItems = [item, { ...item, key: "scoped", tags: { repo: "alpha" } }];
  const { data } = buildStatus({ ...configured, analysis, openItems });
  const [base, shifted] = data.provider_estimates?.filter(({ subscription }) => subscription === "codex") ?? [];
  assert.ok(base?.typical && shifted?.typical && base.low && shifted.low && base.high && shifted.high);
  assert.equal(shifted.basis, "tokens");
  const factor = shifted.typical / base.typical;
  assert.ok(Math.abs(factor - 1) > 1e-4);
  assert.ok(Math.abs(shifted.low / base.low - factor) < 1e-9);
  assert.ok(Math.abs(shifted.high / base.high - factor) < 1e-9);
});

test("TP-49/50/93: Codex shows the token median and the queue mean without a change to Claude bytes", () => {
  const history = [100, 200, 300, 400, 1000].map((value, i) => {
    const entry = task(i);
    const totals = flatTotals([value]);
    return { ...entry, tags: { ...entry.tags, repo: "alpha" }, totals: { claude: totals, codex: totals } };
  });
  const configured = input(history, brackets(history));
  const calibration: Calibration = { ready: true, perPctWeighted: 100, intervals: 5, confidence: "high", label: CALIBRATION_LABEL };
  const analysis = { ...configured.analysis, subscriptions: configured.analysis.subscriptions.map((sub) => ({ ...sub, calibration })) };
  const openItems = [{ ...item, tags: { ...item.tags, repo: "alpha" } }];
  const before = buildStatus({ ...configured, openItems, analysis, providers: { ...configured.providers, switches: {} } });
  const after = buildStatus({ ...configured, openItems, analysis });
  assert.partialDeepStrictEqual(after.data.estimates[0], { guide_pct: [10, 4, 3] });
  const codex = after.data.provider_estimates?.find(({ subscription }) => subscription === "codex");
  assert.ok(codex);
  assert.equal(Object.hasOwn(codex, "guide_pct"), false);
  assert.equal(Object.hasOwn(codex, "guidePct"), false);
  assert.ok(after.logLines.length > 0);
  assert.ok(after.logLines.every((line) => !Object.hasOwn(line, "guidePct") && !Object.hasOwn(line, "guide_pct")));
  const legacy = (built: typeof before) => JSON.stringify([built.data.estimates, built.data.queue, built.data.self_check, built.logLines]);
  assert.equal(legacy(after), legacy(before));
  assert.partialDeepStrictEqual(after.data.provider_estimates?.find(({ subscription }) => subscription === "codex"), {
    basis: "tokens", unit: "weighted_tokens", typical: 300,
  });
  assert.partialDeepStrictEqual(after.data.provider_queue?.find(({ subscription }) => subscription === "codex"), {
    unit: "pct_week", stat: "mean", expected: 4,
  });
});
