import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, CALIBRATION_LABEL, totalsOf, type Calibration } from "../src/analysis.ts";
import { ok } from "../src/core.ts";
import type { ProviderWindow } from "../src/limits-store.ts";
import { newProviderLogLines, type ProviderEstimate } from "../src/provider-estimates.ts";
import { buildStatus, type BuildInput } from "../src/status.ts";
import { attribute, type TaskEntry } from "../src/tasks.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();

const MIN = 60_000;
const NOW = Date.UTC(2026, 10, 3, 12);
const RESET = NOW + 60 * MIN;
const START = NOW - 360 * MIN;
const zone = { offsetMs: () => 0 };
const zero = totalsOf([]);
const item = { key: "open", tags: { type: "fix" }, features: {} };

function task(index: number, start = START + index * 60 * MIN, end = start + 10 * MIN): TaskEntry {
  return { label: `task-${index}`, start, end, tags: { type: "fix" }, features: {}, shared: false,
    totals: { claude: zero, codex: zero }, routes: { proxy: zero } };
}

function point(at: number, pct: number, over: Partial<Extract<ProviderWindow, { unit: "percent" }>> = {}): ProviderWindow {
  return { at, pct, resets_at: RESET, unit: "percent", pool: "gemini", window: "week", ...over };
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

function kimiRelayHistory(): readonly TaskEntry[] {
  return Array.from({ length: 5 }, (_, i) => {
    const entry = task(i);
    return { ...entry, routes: { ...entry.routes, kimi: totalsOf([(i + 1) * 100]) } };
  });
}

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

test("TP-50: Codex spent uses the open Codex window, not the Claude window", () => {
  const configured = input([], []);
  const [window] = attribute([{ ...task(0), label: item.key, end: null, folderKeys: [] }], []);
  assert.ok(window);
  const { data } = buildStatus({ ...configured, usage: [{ ...window, totals: { claude: totalsOf([123]), codex: totalsOf([456]) } }] });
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

test("TP-51: scores use the item key, provider and unit", () => {
  const history = Array.from({ length: 5 }, (_, i) => {
    const entry = task(i);
    return { ...entry, routes: { ...entry.routes, kimi: totalsOf([100]) } };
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

test("TP-49/50/93: Codex shows the token median and the queue mean without a change to Claude bytes", () => {
  const history = [100, 200, 300, 400, 1000].map((value, i) => {
    const entry = task(i);
    const totals = totalsOf([value]);
    return { ...entry, totals: { claude: totals, codex: totals } };
  });
  const configured = input(history, brackets(history));
  const calibration: Calibration = { ready: true, perPctWeighted: 100, intervals: 5, confidence: "high", label: CALIBRATION_LABEL };
  const analysis = { ...configured.analysis, subscriptions: configured.analysis.subscriptions.map((sub) => ({ ...sub, calibration })) };
  const before = buildStatus({ ...configured, analysis, providers: { ...configured.providers, switches: {} } });
  const after = buildStatus({ ...configured, analysis });
  const legacy = (built: typeof before) => JSON.stringify([built.data.estimates, built.data.queue, built.data.self_check, built.logLines]);
  assert.equal(legacy(after), legacy(before));
  assert.partialDeepStrictEqual(after.data.provider_estimates?.find(({ subscription }) => subscription === "codex"), {
    basis: "tokens", unit: "weighted_tokens", typical: 300,
  });
  assert.partialDeepStrictEqual(after.data.provider_queue?.find(({ subscription }) => subscription === "codex"), {
    unit: "pct_week", stat: "mean", expected: 4,
  });
});
