import "./isolate.ts";

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DAYS_MAX_MODELS, ROUTES, err, ok } from "../src/core.ts";
import { type DayMark, DayRows, type RouteTimes, shiftDate } from "../src/days.ts";
import { defaultDeps, prepareDataDir } from "../src/fsafe.ts";
import { type LimitOutcome, readProviderLimits, writeProviderLimits } from "../src/limits-store.ts";
import { zoneNamed } from "../src/periods.ts";
import type { LatestQuotas } from "../src/quota.ts";
import { PROVIDER_IDS, limitsOf, providerOf, rollingOf } from "../src/rolling.ts";
import { DEVIN_NOTE, GROK_LEFT_OUT_NOTE } from "../src/rollup.ts";
import type { StatusData } from "../src/status.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-12-02T02:00:00Z");
const TODAY = "2026-12-01";
const UTC = { offsetMs: () => 0 };
const IDS = ["claude", "codex", "gemini", "kimi", "together", "proxy_other"] as const;
type Collect = Pick<StatusData["collect"], "state">;

function rolling(rows: DayRows, collect: Collect = { state: "ok" }, devinUnread = false) {
  const zone = zoneNamed("America/New_York");
  assert.ok(zone.ok);
  return rollingOf({ rows, zone: zone.value, nowMs: NOW, collect, devinUnread });
}

function inOut(inCount: number, outCount = 0) {
  return { in: inCount, out: outCount };
}

function raw(input = 0, cache_write = 0, cache_write_1h = 0, cache_read = 0, output = 0, weighted = 0) {
  return { input, cache_write, cache_write_1h, cache_read, output, weighted };
}

test("each window starts on its local date and counts its edge rows", () => {
  const rows = new DayRows();
  for (const [daysAgo, count] of [[0, 1], [1, 2], [6, 4], [7, 8], [29, 16], [30, 32]] as const) {
    rows.add(shiftDate(TODAY, -daysAgo), "codex", "gpt-5", [count, 0, 0, 0, 2], 1);
  }
  const result = rolling(rows);
  assert.equal(result.today, TODAY);
  for (const [key, start, input, output] of [
    ["d1", "2026-12-01", 1, 2], ["d7", "2026-11-25", 7, 6], ["d30", "2026-11-02", 31, 10],
  ] as const) {
    const window = result[key];
    const total = { raw: raw(input, 0, 0, 0, output, input + 5 * output), ...inOut(input, output) };
    assert.deepEqual(window, {
      start, end: TODAY, complete: true,
      providers: IDS.map((id) => id === "codex"
        ? { id, ...total, cache_hit_rate: 0 }
        : { id, raw: raw(), ...inOut(0), cache_hit_rate: null }),
      total,
      models: [{ model: "gpt-5", ...total }],
      models_other: { count: 0 },
    });
  }
});

test("tomorrow and the next day count in every window, but the third day does not", () => {
  const rows = new DayRows();
  rows.add("2026-12-02", "claude", "haiku", [1, 0, 0, 0, 0], 1);
  rows.add("2026-12-03", "claude", "haiku", [2, 0, 0, 0, 0], 1);
  rows.add("2026-12-04", "claude", "haiku", [8, 0, 0, 0, 0], 1);
  const result = rollingOf({ rows, zone: UTC, nowMs: NOW - 4 * 3_600_000, collect: { state: "ok" } });
  assert.deepEqual([result.d1.total.in, result.d7.total.in, result.d30.total.in], [3, 3, 3]);
  assert.equal(result.d1.complete, false);
});

test("a window is complete only after the first date and the cut mark, with collect state ok", () => {
  const rows = new DayRows(true, "2026-11-25");
  rows.add("2026-11-02", "claude", "haiku", [1, 0, 0, 0, 0], 1);
  const result = rolling(rows);
  assert.deepEqual([result.d1.complete, result.d7.complete, result.d30.complete], [true, false, false]);
  assert.equal(rolling(rows, { state: "counting" }).d1.complete, false);
  const exact = new DayRows();
  exact.add(TODAY, "claude", "haiku", [1, 0, 0, 0, 0], 1);
  assert.equal(rolling(exact).d1.complete, false);
  assert.equal(rolling(new DayRows()).d1.complete, false);
});

test("the provider classifier uses proxy name rules in order and keeps other routes", () => {
  const cases = [
    ["proxy", "vendor/GeMiNi-3-pro-preview", "gemini"],
    ["proxy", "K3.1-pro", "kimi"],
    ["proxy", "KIMI-k3.1-pro", "kimi"],
    ["proxy", "MOONSHOT-v1", "kimi"],
    ["proxy", "moonshotai/Kimi-K3.1-Pro", "together"],
    ["proxy", "deepseek-ai/DeepSeek-V3-0324", "together"],
    ["proxy", "other", "proxy_other"],
    ["codex", "gpt-gemini", "codex"],
    ["claude", "vendor/gemini", "claude"],
    ["cursor", "kimi", "cursor"],
  ] as const;
  assert.deepEqual(cases.map(([route, model]) => providerOf(route, model)), cases.map(([, , id]) => id));
  assert.deepEqual(PROVIDER_IDS.filter((id) => id !== "devin"), ["claude", "codex", "cursor", "gemini", "kimi", "grok", "together", "proxy_other"]);
  const routes = new Set<string>(ROUTES);
  assert.deepEqual(PROVIDER_IDS.filter((id) => routes.has(id)), ["claude", "codex", "cursor", "kimi", "devin", "grok"]);
});

test("the proxy residual is per day and per column, and unknown routes are skipped", () => {
  const rows = new DayRows();
  rows.load("2026-11-30", {
    routes: new Map([["proxy", [4, 6, 8, 10, 12]], ["other_route", [100, 0, 0, 0, 0]]]),
    models: new Map([["proxy|GEMINI-3", [6, 2, 0, 0, 16]], ["other_route|skip-me", [100, 0, 0, 0, 0]]]),
  });
  rows.load(TODAY, {
    routes: new Map([["proxy", [10, 7, 6, 5, 4]]]),
    models: new Map([["proxy|kimi-k3", [4, 2, 1, 0, 0]], ["proxy|vendor/model", [1, 3, 2, 1, 0]]]),
  });
  const window = rolling(rows).d7;
  assert.deepEqual(window.providers.slice(2).map(({ id, raw, in: input, out }) => ({ id, raw, in: input, out })), [
    { id: "gemini", raw: raw(6, 2, 0, 0, 16, 88.5), ...inOut(8, 16) },
    { id: "kimi", raw: raw(4, 2, 1, 0, 0, 8.5), ...inOut(7) },
    { id: "together", raw: raw(1, 3, 2, 1, 0, 8.85), ...inOut(7) },
    { id: "proxy_other", raw: raw(5, 6, 11, 14, 4, 55.9), ...inOut(36, 4) },
  ]);
  assert.deepEqual(window.models.map(({ model }) => model), ["gemini-3", "model", "kimi-k3"]);
  assert.deepEqual([window.total.in, window.total.out], [56, 16]);
});

test("rolling checks each day and column before it prices a route split", () => {
  const rows = new DayRows();
  rows.load("2026-11-30", {
    routes: new Map([["codex", [4, 0, 0, 0, 2]]]),
    models: new Map([["codex|gpt-6.3-astra", [6, 0, 0, 0, 2]], ["claude|claude-fable-5-2", [1, 0, 0, 0, 0]]]),
  });
  rows.add(TODAY, "codex", "gpt-6.3-astra", [6, 0, 0, 0, 0], 1);
  const { d1, d7, d30 } = rolling(rows);
  assert.equal(d1.total.raw.weighted, 24);
  for (const window of [d7, d30]) {
    assert.equal(window.providers.find(({ id }) => id === "codex")?.raw?.weighted, 68);
    assert.equal(window.providers.find(({ id }) => id === "claude")?.raw?.weighted, 0);
    assert.deepEqual(window.total.raw, raw(10, 0, 0, 0, 2, 68));
  }
});

test("each cache hit rate uses all input columns and stays null for output-only use", () => {
  const rows = new DayRows();
  rows.add(TODAY, "claude", "opus", [1, 2, 3, 4, 5], 1);
  rows.add(TODAY, "codex", "gpt-5", [2, 0, 0, 8, 5], 1);
  rows.add(TODAY, "cursor", "model", [0, 0, 0, 0, 5], 1);
  const window = rolling(rows).d1;
  assert.deepEqual(window.providers.map(({ cache_hit_rate }) => cache_hit_rate), [0.4, 0.8, null, null, null, null, null]);
  assert.deepEqual(window.total, { raw: raw(3, 2, 3, 12, 15, 87.1), ...inOut(20, 15) });
});

test("families sort by weight then name and the count excludes the top sixteen", () => {
  const rows = new DayRows();
  for (let index = 19; index >= 1; index -= 1) {
    rows.add(TODAY, "proxy", `vendor/family-${String(index).padStart(2, "0")}`, [1, 0, 0, 0, 0], 1);
  }
  rows.add(TODAY, "proxy", "other", [0, 0, 0, 0, 2], 1);
  const window = rolling(rows).d1;
  const tied = Array.from({ length: 15 }, (_, index) => `family-${String(index + 1).padStart(2, "0")}`);
  assert.deepEqual(window.models.map(({ model }) => model), ["other", ...tied]);
  assert.deepEqual(window.models_other, { count: 4 });
});

test("raw proxy names choose providers while family names group variants", () => {
  const rows = new DayRows();
  rows.add(TODAY, "proxy", "K3.1-Pro", [1, 0, 0, 0, 0], 1);
  rows.add(TODAY, "proxy", "moonshotai/Kimi-K3.1-Pro-1201", [2, 0, 0, 0, 0], 1);
  rows.add(TODAY, "proxy", "deepseek-ai/DeepSeek-V3-0324", [4, 0, 0, 0, 0], 1);
  const window = rolling(rows).d1;
  assert.deepEqual(window.models, [
    { model: "deepseek-v3", raw: raw(4, 0, 0, 0, 0, 4), ...inOut(4) },
    { model: "kimi-k3.1-pro", raw: raw(3, 0, 0, 0, 0, 3), ...inOut(3) },
  ]);
  assert.deepEqual(window.providers.slice(3).map(({ in: input }) => input), [1, 6, 0]);
});

test("names that match object fields still give distinct model list entries", () => {
  const rows = new DayRows();
  for (const name of ["constructor", "toString", "total"]) rows.add(TODAY, "proxy", name, [2, 0, 0, 0, 0], 1);
  const window = rolling(rows).d1;
  assert.deepEqual(window.models.map(({ model, in: input }) => [model, input]), [
    ["constructor", 2], ["tostring", 2], ["total", 2],
  ]);
  assert.equal(window.total.in, 6);
  assert.equal(window.providers.find(({ id }) => id === "proxy_other")?.in, 6);
});

test("1200 distinct families fit a bounded model list without a change to totals", () => {
  const rows = new DayRows();
  for (let day = 0; day < 30; day += 1) {
    for (let model = 0; model < 40; model += 1) {
      const name = `vendor/family-${day}-${model}`.padEnd(64, "x");
      rows.add(shiftDate(TODAY, -day), "proxy", name, [1, 0, 0, 0, 0], 1);
    }
  }
  const result = rolling(rows);
  assert.equal(result.d30.models.length, 16);
  assert.deepEqual(result.d30.models_other, { count: 1184 });
  assert.equal(result.d30.providers.find(({ id }) => id === "together")?.in, 1200);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 16 * 1024);
});

const HOUR_MS = 3_600_000;
const FIVE_RESET = NOW + 3 * HOUR_MS;
const WEEK_RESET = NOW + 24 * HOUR_MS;
const FIVE_POINT = { pct: 20, resets_at: FIVE_RESET, at: NOW };
const WEEK_POINT = { pct: 60, resets_at: WEEK_RESET, at: NOW };
const WEEK_FORECAST = { burn_pct_per_h: 5 / 12, at_reset_pct: 70, runs_out_at: null, at: NOW, basis: "latest sample" } as const;
const BAD = { known: false, reason: "bad_shape" } as const;
const ABSENT = { known: false, reason: "absent" } as const;
const QUOTAS: LatestQuotas = {
  claude: { five_hour: ABSENT, week: BAD },
  codex: {
    five_hour: { known: true, usedPercent: 20, resetsAt: FIVE_RESET, at: NOW, src: "appserver" },
    week: { known: true, usedPercent: 60, resetsAt: WEEK_RESET, at: NOW, src: "rollouts" },
  },
};
const SUBS = [
  { id: "codex", quota: { five_hour: FIVE_POINT, seven_day: WEEK_POINT, unknown: { five_hour: null, seven_day: null }, source: "appserver" }, forecast: WEEK_FORECAST },
  { id: "claude", quota: { five_hour: null, seven_day: null, unknown: { five_hour: "absent", seven_day: "bad_shape" }, source: "none" }, forecast: null },
] as const satisfies readonly Pick<StatusData["subscriptions"][number], "id" | "quota" | "forecast">[];

const EMPTY_LIMITS = { state: ok({}), good: ok({}), switches: {}, nowMs: NOW };

const CODEX_LIMIT = {
  id: "codex", has_limit: true, use_d30: inOut(0),
  five_hour: { ...FIVE_POINT, source: "appserver" }, seven_day: { ...WEEK_POINT, source: "rollouts" },
  unknown: { five_hour: null, seven_day: null },
  forecast: {
    five_hour: { burn_pct_per_h: 10, at_reset_pct: 50, runs_out_at: null, at: NOW, basis: "latest sample" },
    seven_day: WEEK_FORECAST,
  },
  windows: [
    { pool: "main", window: "five_hour", unit: "percent", over: false, ...FIVE_POINT, source: "appserver",
      forecast: { burn_pct_per_h: 10, at_reset_pct: 50, runs_out_at: null, at: NOW, basis: "latest sample" } },
    { pool: "main", window: "week", unit: "percent", over: false, ...WEEK_POINT, source: "rollouts", forecast: WEEK_FORECAST },
  ],
};

test("limits keep d30 use or a known quota in provider order, with the source of each window", () => {
  const rows = new DayRows();
  rows.add("2026-11-03", "claude", "haiku", [3, 0, 0, 0, 7], 1);
  rows.add(TODAY, "proxy", "kimi-k3", [0, 0, 0, 0, 6], 1);
  rows.add("2026-10-31", "cursor", "other", [10, 0, 0, 0, 0], 1);
  assert.deepEqual(limitsOf(SUBS, QUOTAS, rolling(rows), EMPTY_LIMITS), [
    { id: "claude", has_limit: true, use_d30: inOut(3, 7), five_hour: null, seven_day: null,
      unknown: { five_hour: "absent", seven_day: "bad_shape" }, forecast: { five_hour: null, seven_day: null }, windows: [] },
    CODEX_LIMIT,
    { id: "kimi", has_limit: false, use_d30: inOut(0, 6) },
  ]);
});

test("limits with no day rows result keep known subscriptions with null use", () => {
  const claude = { id: "claude", quota: { five_hour: FIVE_POINT, seven_day: null, unknown: { five_hour: null, seven_day: "stale" }, source: "record" }, forecast: null } as const;
  const quotas: LatestQuotas = {
    ...QUOTAS,
    claude: { five_hour: { known: true, usedPercent: 20, resetsAt: FIVE_RESET, at: NOW }, week: { known: false, reason: "stale" } },
  };
  assert.deepEqual(limitsOf([SUBS[0], claude], quotas, null, EMPTY_LIMITS), [
    { id: "claude", has_limit: true, use_d30: null, five_hour: { ...FIVE_POINT, source: "record" }, seven_day: null,
      unknown: { five_hour: null, seven_day: "stale" }, forecast: { five_hour: null, seven_day: null },
      windows: [{ pool: "main", window: "five_hour", unit: "percent", over: false, ...FIVE_POINT, source: "record", forecast: null }] },
    { ...CODEX_LIMIT, use_d30: null },
  ]);
  assert.deepEqual(limitsOf(SUBS, QUOTAS, null, EMPTY_LIMITS), [{ ...CODEX_LIMIT, use_d30: null }]);
});

test("Cursor shows its use with no limit, and no row without use", () => {
  const rows = new DayRows();
  rows.add(TODAY, "cursor", "model", [4, 0, 0, 0, 5], 1);
  assert.deepEqual(limitsOf([], QUOTAS, rolling(rows), EMPTY_LIMITS), [{ id: "cursor", has_limit: false, use_d30: inOut(4, 5) }]);
  assert.deepEqual(limitsOf([], QUOTAS, rolling(new DayRows()), EMPTY_LIMITS), []);
});

const MIN = 60_000;
const STEP = 5 * MIN;
const GEMINI_POINT = { pool: "gemini", window: "week", unit: "percent", over: false, pct: 20, at: NOW, resets_at: NOW + HOUR_MS } as const;
const SAVED = { good_at: NOW, plan: "other", windows: [{ ...GEMINI_POINT, anchor: GEMINI_POINT, prev: null }] } as const;

function attempt(at = NOW, outcome: LimitOutcome = "ok") {
  return ok({ gemini: { attempt_at: at, outcome, next_at: at + STEP } });
}

const ON = { ...EMPTY_LIMITS, switches: { gemini_limits: "on" } } as const;
const MATCH = { ...ON, state: attempt(), good: ok({ gemini: SAVED }) };

function gemini(input: Parameters<typeof limitsOf>[3], usage: ReturnType<typeof rolling> | null = null) {
  return limitsOf(SUBS, QUOTAS, usage, input).find(({ id }) => id === "gemini");
}

for (const [setting, switches] of [["off", { gemini_limits: "off" }], ["absent", {}]] as const) {
  test(`Gemini reports only use when its switch is ${setting}`, () => {
    const rows = new DayRows();
    rows.add(TODAY, "proxy", "gemini-pro", [1, 0, 0, 0, 2], 1);
    assert.deepEqual(gemini({ ...EMPTY_LIMITS, switches }, rolling(rows)), {
      id: "gemini", has_limit: false, use_d30: inOut(1, 2),
    });
  });

  test(`Gemini reports no row with zero or null use when its switch is ${setting}`, () => {
    const input = { ...EMPTY_LIMITS, switches };
    assert.equal(gemini(input, rolling(new DayRows())), undefined);
    assert.equal(gemini(input), undefined);
  });

  test(`a saved reading does not keep an unused Gemini row when its switch is ${setting}`, () => {
    assert.equal(gemini({ ...MATCH, switches }, rolling(new DayRows())), undefined);
  });
}

function providerWindow(reason: "few_samples" | "reset_between", point = GEMINI_POINT) {
  return { ...point, source: "provider", forecast: null, forecast_reason: reason };
}

test("TP-6: a matched enabled provider reports its known windows and no legacy fields", () => {
  const rows = new DayRows();
  rows.add(TODAY, "proxy", "gemini-pro", [1, 0, 0, 0, 2], 1);
  rows.add(TODAY, "proxy", "kimi-k3", [1, 0, 0, 0, 2], 1);
  const result = limitsOf(SUBS, QUOTAS, rolling(rows), MATCH);
  assert.deepEqual(result.map(({ id }) => id), ["codex", "gemini", "kimi"]);
  assert.deepEqual(result[1], {
    id: "gemini", has_limit: true, use_d30: inOut(1, 2), state: "known", reason: null, last_good_at: NOW,
    plan: "other", windows: [providerWindow("few_samples")],
  });
});

test("Gemini with its switch on reports a saved limit even with zero use", () => {
  assert.deepEqual(gemini(MATCH, rolling(new DayRows())), {
    id: "gemini", has_limit: true, use_d30: inOut(0), state: "known", reason: null, last_good_at: NOW,
    plan: "other", windows: [providerWindow("few_samples")],
  });
});

test("TP-7: status omits an absent unused tool and retains an enabled tool before its first attempt", () => {
  assert.equal(gemini({ ...ON, state: attempt(NOW, "missing") }), undefined);
  assert.partialDeepStrictEqual(gemini(ON), {
    id: "gemini", has_limit: true, state: "unknown", reason: "missing", last_good_at: null, windows: [],
  });
});

test("TP-9: the last good stamp survives a failure, stamp mismatch, age limit or reset", () => {
  for (const [input, reason] of [
    [{ ...MATCH, state: attempt(NOW, "timeout") }, "timeout"],
    [{ ...MATCH, state: attempt(NOW - 1) }, "error"],
    [{ ...MATCH, nowMs: NOW + 2 * STEP }, "stale"],
    [{ ...MATCH, good: ok({ gemini: { ...SAVED, windows: [{ ...GEMINI_POINT, resets_at: NOW + MIN, anchor: GEMINI_POINT, prev: null }] } }), nowMs: NOW + MIN }, "reset"],
  ] as const) {
    assert.partialDeepStrictEqual(gemini(input), { state: "unknown", reason, last_good_at: NOW, windows: [] });
  }
});

test("TP-100: an early reset hides only that window until the other window also resets", () => {
  const early = { ...GEMINI_POINT, resets_at: NOW + MIN };
  const late = { ...GEMINI_POINT, pool: "claude_gpt", resets_at: NOW + 3 * MIN };
  const windows = [early, late].map((point) => ({ ...point, anchor: point, prev: null }));
  const good = ok({ gemini: { ...SAVED, windows } });
  assert.partialDeepStrictEqual(gemini({ ...MATCH, good, nowMs: NOW + 2 * MIN }), {
    state: "known", reason: null, windows: [{ ...late, source: "provider", forecast: null, forecast_reason: "few_samples" }],
  });
  assert.partialDeepStrictEqual(gemini({ ...MATCH, good, nowMs: NOW + 3 * MIN }), { state: "unknown", reason: "reset", windows: [] });
  assert.partialDeepStrictEqual(gemini({ ...MATCH, good, state: attempt(NOW, "timeout") }), {
    state: "unknown", reason: "timeout", windows: [],
  });
});

function forecastWorld(t: TestContext) {
  const { dataDir } = makeSandbox(t);
  assert.ok(prepareDataDir(dataDir).ok);
  return (minutes: number, pct: number, resets_at = GEMINI_POINT.resets_at) => {
    const at = NOW + minutes * MIN;
    const deps = { ...defaultDeps(), nowMs: () => at };
    const windows = [{ ...GEMINI_POINT, pct, at, resets_at }];
    assert.deepEqual(writeProviderLimits(dataDir, { gemini: { good_at: at, windows } }, deps), ok({ gemini: "ok" }));
    const row = gemini({ ...ON, good: readProviderLimits(dataDir, deps), state: attempt(at), nowMs: at });
    return row?.has_limit ? row.windows?.[0] : undefined;
  };
}

test("TP-38: the delta gives burn, percent at reset and the run-out time", (t) => {
  const sample = forecastWorld(t);
  assert.partialDeepStrictEqual(sample(0, 75), { forecast: null, forecast_reason: "few_samples" });
  assert.deepEqual(sample(10, 85)?.forecast, {
    burn_pct_per_h: 60, at_reset_pct: 135, runs_out_at: NOW + 25 * MIN, at: NOW + 10 * MIN, basis: "two samples",
  });
});

test("a decrease of one or two points in one reset period gives no delta forecast and is no reset", (t) => {
  const sample = forecastWorld(t);
  sample(0, 20);
  assert.partialDeepStrictEqual(sample(10, 18), { forecast: null, forecast_reason: "negative" });
  assert.partialDeepStrictEqual(sample(20, 23)?.forecast, { burn_pct_per_h: 30 });
});

test("a drop before the reset time starts the delta forecast again", (t) => {
  const sample = forecastWorld(t);
  sample(0, 10);
  sample(10, 84);
  // The older point at 10 percent would give a rate that mixes both sides of the drop.
  assert.partialDeepStrictEqual(sample(15, 20), { forecast: null, forecast_reason: "reset_between" });
  assert.partialDeepStrictEqual(sample(20, 22), { forecast: null, forecast_reason: "reset_between" });
  assert.partialDeepStrictEqual(sample(25, 25)?.forecast, { burn_pct_per_h: 30, basis: "two samples" });
  // A second drop in the same window.
  assert.partialDeepStrictEqual(sample(30, 1), { forecast: null, forecast_reason: "reset_between" });
  assert.partialDeepStrictEqual(sample(40, 6)?.forecast, { burn_pct_per_h: 30 });
});

test("a drop in small steps starts the delta forecast again", (t) => {
  const sample = forecastWorld(t);
  sample(0, 10);
  sample(10, 20);
  assert.partialDeepStrictEqual(sample(12, 18.5)?.forecast, { basis: "two samples" });
  assert.partialDeepStrictEqual(sample(14, 17), { forecast: null, forecast_reason: "reset_between" });
});

test("equal percent samples give a zero-burn forecast", (t) => {
  const sample = forecastWorld(t);
  sample(0, 20);
  assert.deepEqual(sample(10, 20)?.forecast, {
    burn_pct_per_h: 0, at_reset_pct: 20, runs_out_at: null, at: NOW + 10 * MIN, basis: "two samples",
  });
});

test("TP-38: a reset clears the old forecast until enough samples exist in the new window", (t) => {
  const sample = forecastWorld(t);
  const newReset = GEMINI_POINT.resets_at + HOUR_MS;
  sample(0, 20);
  assert.partialDeepStrictEqual(sample(5, 15, newReset), { forecast: null, forecast_reason: "reset_between" });
  assert.partialDeepStrictEqual(sample(10, 19, newReset), { forecast: null, forecast_reason: "reset_between" });
  assert.deepEqual(sample(15, 25, newReset)?.forecast, {
    burn_pct_per_h: 60, at_reset_pct: 130, runs_out_at: NOW + 90 * MIN, at: NOW + 15 * MIN, basis: "two samples",
  });
});

test("TP-39: samples at 10 and 15 minutes both use the 0 minute anchor", (t) => {
  const sample = forecastWorld(t);
  assert.partialDeepStrictEqual(sample(0, 15), { forecast: null, forecast_reason: "few_samples" });
  assert.partialDeepStrictEqual(sample(5, 17), { forecast: null, forecast_reason: "few_samples" });
  assert.deepEqual(sample(10, 20)?.forecast, {
    burn_pct_per_h: 30, at_reset_pct: 45, runs_out_at: null, at: NOW + 10 * MIN, basis: "two samples",
  });
  assert.deepEqual(sample(15, 25)?.forecast, {
    burn_pct_per_h: 40, at_reset_pct: 55, runs_out_at: null, at: NOW + 15 * MIN, basis: "two samples",
  });
});

test("TP-42: rolling adds relay and direct Kimi use once each", () => {
  const rows = new DayRows();
  rows.load(TODAY, {
    routes: new Map([["proxy", [4, 0, 0, 0, 1]], ["kimi", [6, 0, 0, 2, 3]]]),
    models: new Map([["proxy|kimi-k3.1-pro", [4, 0, 0, 0, 1]], ["kimi|other", [6, 0, 0, 2, 3]]]),
  });
  const { providers, total } = rolling(rows).d1;
  assert.partialDeepStrictEqual(providers.find(({ id }) => id === "kimi"), { in: 12, out: 4, cache_hit_rate: 2 / 12 });
  assert.deepEqual(total, { ...inOut(12, 4), raw: raw(10, 0, 0, 2, 4, 30.2) });
});

// ---------------------------------------------------------------------------
// Devin
// ---------------------------------------------------------------------------

const DAY_MS = 24 * HOUR_MS;
const NO_TIMES: RouteTimes = { uncountedAt: null, cacheUnknownAt: null };

function devinRows({ uncountedAt, cacheUnknownAt }: RouteTimes = NO_TIMES): DayRows {
  return new DayRows(new Map<string, DayMark>([["devin", {
    cutThrough: null, last_uncounted_at: uncountedAt, cache_unknown_at: cacheUnknownAt,
  }]]));
}

// A Devin row shows only in a window with stored use or prompts.
function usedToday(rows: DayRows): DayRows {
  rows.add(TODAY, "devin", "swe", [1, 0, 0, 0, 2], 1);
  return rows;
}

function devinSigns(rows: DayRows, unread = false) {
  const { d1, d7, d30 } = rolling(rows, { state: "ok" }, unread);
  return [d1, d7, d30].map(({ providers }) => {
    const entry = providers.find((provider) => provider.id === "devin");
    return { estimated: entry?.estimated, uncounted: entry?.uncounted };
  });
}

test("TP-11: measured and proxy use of one model split by provider, and an estimate has its own name", () => {
  const rows = devinRows();
  rows.add(TODAY, "devin", "swe", [1, 0, 0, 0, 2], 1);
  rows.add(TODAY, "proxy", "swe", [4, 0, 0, 0, 8], 1);
  rows.add(shiftDate(TODAY, -6), "devin", "swe:estimate", [16, 0, 0, 0, 32], 1);
  const { d1, d7 } = rolling(rows);
  const use = (window: typeof d1) => window.providers.filter((entry) => entry.in !== null && entry.in > 0).map(({ id, in: input, out }) => [id, input, out]);
  assert.deepEqual(use(d1), [["devin", 1, 2], ["proxy_other", 4, 8]]);
  assert.deepEqual(use(d7), [["devin", 17, 34], ["proxy_other", 4, 8]]);
  assert.deepEqual(d7.models.map(({ model, in: input }) => [model, input]), [["swe:estimate", 16], ["swe", 5]]);
  assert.deepEqual(devinSigns(rows).map(({ estimated }) => estimated), [false, true, true]);
  for (const entry of d1.providers) assert.equal("estimated" in entry || "uncounted" in entry, entry.id === "devin", entry.id);
});

test("TP-11: a day that lost Devin names at its cap can hold an estimate", () => {
  const rows = devinRows();
  rows.load(TODAY, {
    routes: new Map([["devin", [5, 0, 0, 0, 0]]]),
    models: new Map([["devin|swe", [4, 0, 0, 0, 0]], ...Array.from({ length: DAYS_MAX_MODELS - 1 }, (_, i) =>
      [`proxy|model-${i}`, [9, 0, 0, 0, 0]] as [string, number[]])]),
  });
  assert.deepEqual(devinSigns(rows).map(({ estimated }) => estimated), [true, true, true]);
});

test("each window has the Devin prompts of its days, and tokens that no prompt gave are null", () => {
  const rows = devinRows();
  rows.addPrompt(TODAY, "swe", false);
  rows.addPrompt(shiftDate(TODAY, -6), "SWE", true);
  rows.add(shiftDate(TODAY, -6), "devin", "SWE", [1, 0, 0, 0, 2], 1);
  rows.addPrompt(shiftDate(TODAY, -29), "glm", false);
  rows.addPrompt(shiftDate(TODAY, -30), "glm", false);
  const { d1, d7, d30 } = rolling(rows);
  assert.deepEqual([d1, d7, d30].map(({ providers }) => {
    const entry = providers.find((provider) => provider.id === "devin");
    return [entry?.in, entry?.out, entry?.prompts, entry?.prompts_without_count, entry?.prompts_by_model, entry?.note];
  }), [
    [null, null, 1, 1, { swe: 1 }, DEVIN_NOTE],
    [1, 2, 2, 1, { swe: 2 }, DEVIN_NOTE],
    [1, 2, 3, 2, { swe: 2, glm: 1 }, DEVIN_NOTE],
  ]);
});

test("TP-13: a prompt with no known count sets the sign only in the windows that hold its local date", () => {
  // 03:00 UTC is still the day before in New York.
  const sixDaysAgo = Date.parse("2026-11-26T03:00:00Z");
  assert.deepEqual(devinSigns(usedToday(devinRows({ ...NO_TIMES, uncountedAt: sixDaysAgo }))).map(({ uncounted }) => uncounted), [false, true, true]);
  assert.deepEqual(devinSigns(usedToday(devinRows({ ...NO_TIMES, uncountedAt: sixDaysAgo - DAY_MS }))).map(({ uncounted }) => uncounted), [false, false, true]);
  assert.deepEqual(devinSigns(usedToday(devinRows())).map(({ uncounted }) => uncounted), [false, false, false]);
  assert.deepEqual(devinSigns(usedToday(new DayRows()), true).map(({ uncounted }) => uncounted), [true, true, true]);
  // The sign alone gives no row.
  assert.deepEqual(devinSigns(devinRows({ ...NO_TIMES, uncountedAt: NOW }), true).map(({ uncounted }) => uncounted), [undefined, undefined, undefined]);
});

// The Devin mark as a pass saves it, with one store for each state.
function devinStores(...states: readonly string[]): DayRows {
  const stores = Object.fromEntries(states.map((state, index) => [index.toString(16).repeat(64), {
    db: null, wal: null, next: 0, max: null, faultSince: null, wait: null, state, clean: false, old: true, cuts: 0,
  }]));
  return new DayRows(new Map<string, DayMark>([["devin", { cutThrough: null, native: { stores } }]]));
}

function devinEntries(rows: DayRows) {
  const { d1, d7, d30 } = rolling(rows);
  return [d1, d7, d30].map(({ providers }) => {
    const entry = providers.find((provider) => provider.id === "devin");
    return entry?.id === "devin" ? entry : undefined;
  });
}

test("with a reason each window has a Devin entry, also with no use", () => {
  const notes = {
    format: "Devin's data has a form that Token Meter does not know.",
    unsafe: "A Devin file or folder is not safe to read.",
    unreadable: "Token Meter can not read all of Devin's data.",
    node_old: "Devin's database needs Node 22.15 or later (23.10 or later in line 23).",
    backlog: "collect has not read all Devin use yet.",
  };

  for (const [reason, note] of Object.entries(notes)) {
    for (const entry of devinEntries(devinStores("ok", reason))) {
      assert.deepEqual(entry, {
        id: "devin", raw: { input: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0, output: 0, weighted: 0 }, in: 0, out: 0,
        estimated: false, prompts: 0, prompts_without_count: 0, prompts_by_model: {}, note, cache_hit_rate: null,
        uncounted: true, reason,
      });
    }
  }
});

test("one reason stands for all Devin stores, the first of format, unsafe, unreadable, node_old and backlog", () => {
  const order = ["format", "unsafe", "unreadable", "node_old", "backlog"];

  for (const [index, first] of order.entries()) {
    const [entry] = devinEntries(devinStores("ok", ...order.slice(index).reverse()));
    assert.equal(entry?.reason, first);
  }
});

test("with all stores ok, or a saved part that cannot be read, the Devin entry needs use and has no reason", () => {
  const unreadable = [
    new DayRows(new Map<string, DayMark>([["devin", { cutThrough: null, native: "format" }]])),
    new DayRows(new Map<string, DayMark>([["devin", { cutThrough: null, native: { stores: { ["0".repeat(64)]: { state: "format" } } } }]])),
    devinStores("closed"),
  ];

  for (const rows of [devinStores("ok", "ok"), ...unreadable]) {
    assert.deepEqual(devinEntries(rows), [undefined, undefined, undefined]);
    const [entry] = devinEntries(usedToday(rows));
    assert.deepEqual([entry?.reason, entry?.uncounted, entry?.note], [null, false, null]);
  }
});

test("the note of a reason comes first, then that of prompts with no full count, then that of the sign", () => {
  const sign: RouteTimes = { uncountedAt: NOW, cacheUnknownAt: null };
  const prompted = devinRows(sign);
  prompted.addPrompt(TODAY, "swe", false);
  const reasoned = devinStores("backlog");
  reasoned.addPrompt(TODAY, "swe", false);

  assert.deepEqual([reasoned, prompted, usedToday(devinRows(sign))].map((rows) => devinEntries(rows)[0]?.note),
    ["collect has not read all Devin use yet.", DEVIN_NOTE, "The Devin count can be too low."]);
});

test("each window with a Devin estimate or the sign has a note, and a window with neither has none", () => {
  const notes = (rows: DayRows) => [rolling(rows).d1, rolling(rows).d7, rolling(rows).d30].map(({ providers }) => {
    const entry = providers.find((provider) => provider.id === "devin");
    return entry !== undefined && "note" in entry ? entry.note : undefined;
  });
  assert.deepEqual(notes(usedToday(devinRows())), [null, null, null]);
  const tooLow = "The Devin count can be too low.";
  assert.deepEqual(notes(usedToday(devinRows({ ...NO_TIMES, uncountedAt: NOW - 3 * DAY_MS }))), [null, tooLow, tooLow]);
  const estimated = devinRows();
  estimated.add(shiftDate(TODAY, -6), "devin", "swe:estimate", [1, 0, 0, 0, 2], 1);
  assert.deepEqual(notes(estimated), [undefined, DEVIN_NOTE, DEVIN_NOTE]);
});

test("the Devin cache rate is null only in the windows with a record that does not give its cache reads", () => {
  const rows = devinRows({ ...NO_TIMES, cacheUnknownAt: NOW - 3 * DAY_MS });
  rows.add(TODAY, "devin", "swe", [6, 0, 0, 2, 1], 1);
  rows.add(TODAY, "cursor", "auto", [6, 0, 0, 2, 1], 1);
  const { d1, d7, d30 } = rolling(rows);
  const rates = (id: string) => [d1, d7, d30].map(({ providers }) => providers.find((entry) => entry.id === id)?.cache_hit_rate);
  assert.deepEqual(rates("devin"), [0.25, null, null]);
  assert.deepEqual(rates("cursor"), [0.25, 0.25, 0.25]);
  const zero = devinRows();
  zero.add(TODAY, "devin", "swe", [6, 0, 0, 0, 1], 1);
  assert.equal(rolling(zero).d1.providers.find(({ id }) => id === "devin")?.cache_hit_rate, 0);
});

test("TP-25: stored prompts with no tokens give the Devin limit row, and no stored use gives none", () => {
  const rows = devinRows();
  rows.addPrompt(TODAY, "swe", false);
  const input = { ...EMPTY_LIMITS, devinUncountedAt: NOW - HOUR_MS };
  assert.deepEqual(limitsOf([], QUOTAS, rolling(rows), input), [{
    id: "devin", has_limit: true, state: "unknown", reason: "no_percent", last_good_at: null, windows: [],
    use_d30: {
      in: null, out: null, estimated: false, prompts: 1, prompts_without_count: 1, prompts_by_model: { swe: 1 }, note: DEVIN_NOTE,
      uncounted: false, reason: null,
    },
    last_uncounted_at: NOW - HOUR_MS,
  }]);
  for (const usage of [rolling(devinRows()), rolling(new DayRows()), null]) assert.deepEqual(limitsOf([], QUOTAS, usage, input), []);
});

const GROK_POINT = { pool: "main", window: "month", unit: "percent", over: false, pct: 20, at: NOW, resets_at: NOW + DAY_MS } as const;

function grokLimits(outcome: LimitOutcome, at = NOW, goodAt = at) {
  const point = { ...GROK_POINT, at: goodAt };
  return {
    ...EMPTY_LIMITS, nowMs: at, switches: { grok_limits: "on" } as const,
    state: ok({ grok: { attempt_at: at, outcome, next_at: at + HOUR_MS } }),
    good: ok({ grok: { good_at: goodAt, plan: "other", windows: [{ ...point, anchor: point, prev: null }] } } as const),
  };
}

function grok(input: Parameters<typeof limitsOf>[3], usage: ReturnType<typeof rolling> | null = rolling(new DayRows())) {
  return limitsOf(SUBS, QUOTAS, usage, input).find(({ id }) => id === "grok");
}

test("a known Grok value gives a limit row with no use", () => {
  const row = {
    id: "grok", has_limit: true, use_d30: null, state: "known", reason: null, last_good_at: NOW, plan: "other",
    windows: [{ ...GROK_POINT, source: "provider", forecast: null, forecast_reason: "few_samples" }],
  };
  assert.deepEqual(grok(grokLimits("ok")), row);
  assert.deepEqual(grok(grokLimits("ok"), null), row);
});

test("Grok has no limit row without a current value", () => {
  const known = grokLimits("ok");
  for (const [label, input] of [
    ["no attempt", { ...known, state: ok({}), good: ok({}) }],
    ["no program", { ...grokLimits("missing"), good: ok({}) }],
    ["a failed call after a good one", grokLimits("error", NOW, NOW - HOUR_MS)],
    ["a timeout", grokLimits("timeout")],
    ["an old version", grokLimits("old")],
    ["a team account", grokLimits("unsupported")],
    ["a stale value", { ...known, nowMs: NOW + 2 * HOUR_MS }],
    ["a damaged state file", { ...known, state: err("shape" as const) }],
    ["an unsafe good file", { ...known, good: err("unsafe" as const) }],
    ["a switch off", { ...known, switches: { grok_limits: "off" } }],
  ] as const) {
    assert.equal(grok(input), undefined, label);
  }
});

test("a failed call takes the Grok row away, and the next good call brings it back", () => {
  const later = NOW + HOUR_MS;
  assert.deepEqual(
    [grokLimits("ok"), grokLimits("error", later, NOW), grokLimits("ok", later + HOUR_MS)].map((input) => grok(input)?.id),
    ["grok", undefined, "grok"],
  );
});

test("no rolling window has a Grok entry, also when the Grok limit is known", () => {
  const rows = new DayRows();
  rows.add(TODAY, "proxy", "gemini-pro", [1, 0, 0, 0, 2], 1);
  const usage = rolling(rows);
  assert.equal(grok(grokLimits("ok"), usage)?.id, "grok");
  for (const window of [usage.d1, usage.d7, usage.d30]) assert.deepEqual(window.providers.map(({ id }) => id), IDS);
});

// ---------------------------------------------------------------------------
// Grok
// ---------------------------------------------------------------------------

function useRows(rows: DayRows, entries: readonly (readonly [daysAgo: number, route: string, model: string, input: number, output: number])[]): DayRows {
  for (const [daysAgo, route, model, input, output] of entries) rows.add(shiftDate(TODAY, -daysAgo), route, model, [input, 0, 0, 0, output], 1);
  return rows;
}

function grokEntry(window: ReturnType<typeof rolling>["d1"]) {
  const entry = window.providers.find(({ id }) => id === "grok");
  return entry !== undefined && entry.id === "grok"
    ? { in: entry.in, out: entry.out, left_out: entry.left_out, note: entry.note, uncounted: entry.uncounted }
    : undefined;
}

test("each window adds the larger Grok count of each day and says what it left out", () => {
  const rows = useRows(new DayRows(), [
    [0, "grok", "grok-4", 100, 10], [0, "proxy", "x-ai/grok-4", 30, 3], [0, "proxy", "constructor", 5, 1],
    [0, "claude", "opus", 7, 1],
    [6, "grok", "grok-4", 10, 1], [6, "claude", "grok-4", 200, 20],
    [20, "proxy", "Grokking-model", 8, 2],
  ]);
  const before = JSON.stringify(rows.toJson());

  const { d1, d7, d30 } = rolling(rows);

  assert.deepEqual([d1, d7, d30].map(grokEntry), [
    { in: 100, out: 10, left_out: inOut(30, 3), note: GROK_LEFT_OUT_NOTE, uncounted: false },
    { in: 300, out: 30, left_out: inOut(40, 4), note: GROK_LEFT_OUT_NOTE, uncounted: false },
    { in: 308, out: 32, left_out: inOut(40, 4), note: GROK_LEFT_OUT_NOTE, uncounted: false },
  ]);
  const row = (id: string) => d30.providers.find((provider) => provider.id === id);
  assert.deepEqual([row("proxy_other")?.in, row("claude")?.in, row("together")?.in], [5, 7, 0]);
  assert.deepEqual(d30.models.map(({ model, in: input }) => [model, input]).sort(), [
    ["constructor", 5], ["grok-4", 300], ["grokking-model", 8], ["opus", 7],
  ]);
  for (const window of [d1, d7, d30]) {
    const sum = (key: "in" | "out") => window.providers.reduce((total, provider) => total + (provider[key] ?? 0), 0);
    assert.deepEqual([sum("in"), sum("out")], [window.total.in, window.total.out], window.start);
  }
  assert.equal(d30.total.in, 320);
  assert.equal(d30.total.raw.weighted, d30.providers.reduce((total, provider) => total + (provider.raw?.weighted ?? 0), 0));
  assert.equal(JSON.stringify(rows.toJson()), before);
});

test("the Grok sign and note are in the windows that hold the time of the sign", () => {
  const at = Date.parse("2026-11-28T12:00:00Z");
  const marked = () => new DayRows(new Map<string, DayMark>([["grok", { cutThrough: null, last_uncounted_at: at }]]));
  const note = "The Grok count can be too low. In rare cases, it can be too high.";

  const signOnly = rolling(marked());
  const withUse = rolling(useRows(marked(), [[0, "grok", "grok-4", 3, 1]]));

  assert.equal(grokEntry(signOnly.d1), undefined);
  assert.deepEqual(grokEntry(signOnly.d7), { in: 0, out: 0, left_out: inOut(0), note, uncounted: true });
  assert.deepEqual(grokEntry(withUse.d1), { in: 3, out: 1, left_out: inOut(0), note: null, uncounted: false });
  assert.deepEqual(grokEntry(withUse.d30), { in: 3, out: 1, left_out: inOut(0), note, uncounted: true });
});

test("Grok has a limit row when only its use is known", () => {
  const usage = rolling(useRows(new DayRows(), [[0, "grok", "grok-4", 3, 1]]));
  const known = grokLimits("ok");

  const unread = grok({ ...known, state: ok({}), good: ok({}) }, usage);
  const failed = grok(grokLimits("error", NOW, NOW - HOUR_MS), usage);
  const off = grok({ ...known, switches: { grok_limits: "off" } }, usage);

  for (const row of [unread, failed]) {
    assert.ok(row !== undefined && "state" in row && "windows" in row);
    assert.deepEqual([row.state, row.windows, row.use_d30], ["unknown", [], inOut(3, 1)]);
  }
  assert.deepEqual(off, { id: "grok", has_limit: false, use_d30: inOut(3, 1) });
});
