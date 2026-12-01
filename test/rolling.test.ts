import assert from "node:assert/strict";
import { test } from "node:test";
import { ROUTES } from "../src/core.ts";
import { DayRows, shiftDate } from "../src/days.ts";
import { zoneNamed } from "../src/periods.ts";
import type { LatestQuotas } from "../src/quota.ts";
import { PROVIDER_IDS, limitsOf, providerOf, rollingOf } from "../src/rolling.ts";
import type { StatusData } from "../src/status.ts";

const NOW = Date.parse("2026-12-02T02:00:00Z");
const TODAY = "2026-12-01";
const UTC = { offsetMs: () => 0 };
const IDS = ["claude", "codex", "cursor", "gemini", "kimi", "together", "proxy_other"] as const;
type Collect = Pick<StatusData["collect"], "state">;

function rolling(rows: DayRows, collect: Collect = { state: "ok" }) {
  const zone = zoneNamed("America/New_York");
  assert.ok(zone.ok);
  return rollingOf({ rows, zone: zone.value, nowMs: NOW, collect });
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
  assert.deepEqual(PROVIDER_IDS, IDS);
  const routes = new Set<string>(ROUTES);
  assert.deepEqual(PROVIDER_IDS.filter((id) => routes.has(id)), ["claude", "codex", "cursor"]);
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
  assert.deepEqual(window.providers.slice(3).map(({ id, raw, in: input, out }) => ({ id, raw, in: input, out })), [
    { id: "gemini", raw: raw(6, 2, 0, 0, 16, 88.5), ...inOut(8, 16) },
    { id: "kimi", raw: raw(4, 2, 1, 0, 0, 8.5), ...inOut(7) },
    { id: "together", raw: raw(1, 3, 2, 1, 0, 8.85), ...inOut(7) },
    { id: "proxy_other", raw: raw(5, 6, 11, 14, 4, 55.9), ...inOut(36, 4) },
  ]);
  assert.deepEqual(window.models.map(({ model }) => model), ["gemini-3", "model", "kimi-k3"]);
  assert.deepEqual([window.total.in, window.total.out], [56, 16]);
});

test("each cache hit rate uses all input columns and stays null for output-only use", () => {
  const rows = new DayRows();
  rows.add(TODAY, "claude", "opus", [1, 2, 3, 4, 5], 1);
  rows.add(TODAY, "codex", "gpt-5", [2, 0, 0, 8, 5], 1);
  rows.add(TODAY, "cursor", "model", [0, 0, 0, 0, 5], 1);
  const window = rolling(rows).d1;
  assert.deepEqual(window.providers.map(({ cache_hit_rate }) => cache_hit_rate), [0.4, 0.8, null, null, null, null, null]);
  assert.deepEqual(window.total, { raw: raw(3, 2, 3, 12, 15, 87.7), ...inOut(20, 15) });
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
  assert.deepEqual(window.providers.slice(4).map(({ in: input }) => input), [1, 6, 0]);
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

const CODEX_LIMIT = {
  id: "codex", has_limit: true, use_d30: inOut(0),
  five_hour: { ...FIVE_POINT, source: "appserver" }, seven_day: { ...WEEK_POINT, source: "rollouts" },
  unknown: { five_hour: null, seven_day: null },
  forecast: {
    five_hour: { burn_pct_per_h: 10, at_reset_pct: 50, runs_out_at: null, at: NOW, basis: "latest sample" },
    seven_day: WEEK_FORECAST,
  },
};

test("limits keep d30 use or a known quota in provider order, with the source of each window", () => {
  const rows = new DayRows();
  rows.add("2026-11-03", "claude", "haiku", [3, 0, 0, 0, 7], 1);
  rows.add(TODAY, "proxy", "kimi-k3", [0, 0, 0, 0, 6], 1);
  rows.add("2026-10-31", "cursor", "other", [10, 0, 0, 0, 0], 1);
  assert.deepEqual(limitsOf(SUBS, QUOTAS, rolling(rows)), [
    { id: "claude", has_limit: true, use_d30: inOut(3, 7), five_hour: null, seven_day: null,
      unknown: { five_hour: "absent", seven_day: "bad_shape" }, forecast: { five_hour: null, seven_day: null } },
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
  assert.deepEqual(limitsOf([SUBS[0], claude], quotas, null), [
    { id: "claude", has_limit: true, use_d30: null, five_hour: { ...FIVE_POINT, source: "record" }, seven_day: null,
      unknown: { five_hour: null, seven_day: "stale" }, forecast: { five_hour: null, seven_day: null } },
    { ...CODEX_LIMIT, use_d30: null },
  ]);
  assert.deepEqual(limitsOf(SUBS, QUOTAS, null), [{ ...CODEX_LIMIT, use_d30: null }]);
});
