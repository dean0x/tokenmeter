import "./isolate.ts";

import assert from "node:assert/strict";
import { chmodSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeSwitch } from "../src/config.ts";
import { PROVIDERS_REGISTRY, ok, refreshableIds, type RefreshableId, type Result } from "../src/core.ts";
import { defaultDeps, prepareDataDir } from "../src/fsafe.ts";
import * as store from "../src/limits-store.ts";
import { readLatestQuotas } from "../src/quota.ts";
import { refresh } from "../src/refresh.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-03T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const STATE = "limits-state.json";
const GOOD = "provider-limits.json";
const LOG = "limits-gemini-2026-11.jsonl";
const LOST = ["off", "missing", "unsafe", "too_large", "bad_token", "expired", "auth", "rate", "timeout",
  "moved", "shape", "old", "unsupported", "bad_percent", "bad_reset", "error", "stale"] as const;

function value<T, E>(result: Result<T, E>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

function failure<T, E>(result: Result<T, E>): E {
  assert.ok(!result.ok);
  return result.error;
}

function world(t: TestContext) {
  const { dataDir, tmp } = makeSandbox(t);
  value(prepareDataDir(dataDir));
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const path = (name: string) => join(dataDir, name);
  return { dataDir, deps, path, tmp };
}

function point(at = NOW, pct = 12) {
  return { pool: "gemini", window: "week", unit: "percent", over: false, pct, at, resets_at: NOW + DAY } as const;
}

function update(at = NOW, windows: readonly unknown[] = [point(at)]) {
  return { gemini: { good_at: at, plan: "other", windows } };
}

function attempt(outcome: (typeof LOST)[number] | "ok" = "ok", at = NOW) {
  return { gemini: { attempt_at: at, outcome, next_at: at + 5 * MIN } };
}

const on = { id: "gemini", setting: "on" } as const;

function file(providers: unknown) {
  return JSON.stringify({ version: 1, providers });
}

test("TP-8: a failed attempt gives its fixed code without a write to the last good file", (t) => {
  const { writeProviderLimits, writeLimitsState, readLimitsState, readProviderLimits, judgeProvider } = store;
  const { dataDir, deps, path } = world(t);
  assert.deepEqual(value(writeProviderLimits(dataDir, update(), deps)), { gemini: "ok" });
  const before = readFileSync(path(GOOD));
  for (const outcome of LOST) {
    value(writeLimitsState(dataDir, attempt(outcome, NOW + MIN), deps));
    const judged = judgeProvider(readLimitsState(dataDir, deps), readProviderLimits(dataDir, deps), on, NOW + MIN);
    assert.deepEqual(judged, {
      state: "unknown", reason: outcome, outcome, last_good_at: NOW, last_attempt_at: NOW + MIN, windows: [],
    });
    assert.deepEqual(readFileSync(path(GOOD)), before);
  }
});

test("the good file has the registry order of providers for each order of the writes", (t) => {
  const { writeProviderLimits } = store;
  const month = { pool: "main", window: "month", unit: "percent", over: false, pct: 35, at: NOW, resets_at: NOW + DAY };
  const kimi = { kimi: { good_at: NOW, plan: "other", windows: [month] } };
  const bytesAfter = (...updates: readonly unknown[]) => {
    const { dataDir, deps, path } = world(t);
    for (const one of updates) value(writeProviderLimits(dataDir, one, deps));
    return readFileSync(path(GOOD), "utf8");
  };

  assert.equal(bytesAfter(update(), kimi), bytesAfter(kimi, update()));
});

test("a Cursor entry of an earlier version is ignored and goes away at the next write of each file", (t) => {
  const { writeProviderLimits, writeLimitsState, readLimitsState, readProviderLimits } = store;
  const { dataDir, deps, path } = world(t);
  const month = { window: "month", over: false, at: NOW, resets_at: NOW + DAY };
  const windows = [
    { ...month, pool: "included", unit: "percent", pct: 35 },
    { ...month, pool: "spend", unit: "usd", pct: 50, used_cents: 50, limit_cents: 100 },
  ];
  value(writeProviderLimits(dataDir, update(), deps));
  value(writeLimitsState(dataDir, attempt(), deps));
  const good = value(readProviderLimits(dataDir, deps));
  const state = value(readLimitsState(dataDir, deps));
  const [goodBytes, stateBytes] = [readFileSync(path(GOOD), "utf8"), readFileSync(path(STATE), "utf8")];
  const cursor = { good_at: NOW, plan: "other", windows };
  writeFileSync(path(GOOD), file({ cursor, ...good }), { mode: 0o600 });
  writeFileSync(path(STATE), file({ cursor: { attempt_at: NOW, next_at: NOW + 5 * MIN, outcome: "zero_limit" }, ...state }), { mode: 0o600 });

  assert.deepEqual(value(readProviderLimits(dataDir, deps)), good);
  assert.deepEqual(value(readLimitsState(dataDir, deps)), state);
  assert.deepEqual(value(writeProviderLimits(dataDir, update(), deps)), { gemini: "ok" });
  value(writeLimitsState(dataDir, state, deps));
  assert.equal(readFileSync(path(GOOD), "utf8"), goodBytes);
  assert.equal(readFileSync(path(STATE), "utf8"), stateBytes);
});

test("TP-9 and TP-55: stamp mismatch, age and switch each make an ok attempt unknown", (t) => {
  const { writeProviderLimits, writeLimitsState, readLimitsState, readProviderLimits, judgeProvider } = store;
  const { dataDir, deps } = world(t);
  value(writeProviderLimits(dataDir, update(), deps));
  value(writeLimitsState(dataDir, attempt(), deps));
  const good = readProviderLimits(dataDir, deps);
  const state = readLimitsState(dataDir, deps);
  assert.equal(judgeProvider(state, good, on, NOW + 10 * MIN - 1).state, "known");
  assert.equal(judgeProvider(state, good, on, NOW + 10 * MIN).reason, "stale");
  assert.equal(judgeProvider(state, good, { ...on, setting: "off" }, NOW).reason, "off");
  value(writeLimitsState(dataDir, attempt("ok", NOW + 1), deps));
  assert.deepEqual(judgeProvider(readLimitsState(dataDir, deps), good, on, NOW + 1), {
    state: "unknown", reason: "error", outcome: "ok", last_good_at: NOW, last_attempt_at: NOW + 1, windows: [],
  });
});

test("a malformed stored anchor, previous point or reset marker makes the provider unknown", (t) => {
  const { writeLimitsState, readLimitsState, readProviderLimits, judgeProvider } = store;
  const { dataDir, deps, path } = world(t);
  const anchor = { at: NOW, pct: 12, resets_at: NOW + DAY, unit: "percent", over: false };
  const prev = { ...anchor, at: NOW - 10 * MIN, pct: 10 };
  const withPrev = { ...point(), anchor, prev };
  const withReset = { ...withPrev, pool: "claude_gpt", prev: null, reset_between: true };
  const save = (windows: readonly unknown[]) => writeFileSync(path(GOOD), file(update(NOW, windows)), { mode: 0o600 });
  value(writeLimitsState(dataDir, attempt(), deps));
  const state = readLimitsState(dataDir, deps);
  save([withPrev, withReset]);
  const base = readProviderLimits(dataDir, deps);
  assert.ok(base.ok);
  assert.equal(judgeProvider(state, base, on, NOW).state, "known");

  const cases = [
    ["previous point too close", [{ ...withPrev, prev: { ...prev, at: prev.at + 1 } }, withReset]],
    ["previous point from another reset period", [{ ...withPrev, prev: { ...prev, resets_at: prev.resets_at - MIN - 1 } }, withReset]],
    ["previous point with another unit", [{ ...withPrev, prev: { ...prev, unit: "usd" } }, withReset]],
    ["false reset marker", [withPrev, { ...withReset, reset_between: false }]],
    ["reset marker with a previous point", [{ ...withPrev, reset_between: true }, withReset]],
    ["anchor after the latest point", [{ ...withPrev, anchor: { ...anchor, at: NOW + 1 } }, withReset]],
  ] as const;
  for (const [name, windows] of cases) {
    save(windows);
    const good = readProviderLimits(dataDir, deps);
    assert.deepEqual(good, { ok: false, error: "shape" }, name);
    assert.deepEqual(judgeProvider(state, good, on, NOW), {
      state: "unknown", reason: "shape", outcome: "ok", last_good_at: null, last_attempt_at: NOW, windows: [],
    }, name);
  }
});

test("TP-100: each window expires at its own reset without a new attempt", (t) => {
  const { writeProviderLimits, writeLimitsState, readLimitsState, readProviderLimits, judgeProvider } = store;
  const { dataDir, deps } = world(t);
  const early = { ...point(), resets_at: NOW + MIN };
  const late = { ...point(), pool: "claude_gpt", resets_at: NOW + 3 * MIN };
  value(writeProviderLimits(dataDir, update(NOW, [early, late]), deps));
  value(writeLimitsState(dataDir, attempt(), deps));
  const state = readLimitsState(dataDir, deps);
  const good = readProviderLimits(dataDir, deps);
  const mixed = judgeProvider(state, good, on, NOW + MIN);
  assert.equal(mixed.state, "known");
  assert.deepEqual(mixed.windows[0], { state: "unknown", pool: "gemini", window: "week", reason: "reset" });
  assert.equal(mixed.windows[1]?.state, "known");
  const ended = judgeProvider(state, good, on, NOW + 3 * MIN);
  assert.equal(ended.state, "unknown");
  assert.equal(ended.reason, "reset");
});

test("TP-25: invalid state times and codes are refused on read and write", (t) => {
  const { writeLimitsState, readLimitsState } = store;
  const { dataDir, deps, path } = world(t);
  const base = attempt().gemini;
  const invalid = [
    { ...base, attempt_at: NOW + MIN + 1 }, { ...base, next_at: NOW + DAY + 1 },
    { ...base, hold_until: NOW + DAY + 1 }, { ...base, next_at: NOW + 5 * MIN - 1 },
    { ...base, outcome: "sample-text" }, { ...base, key: "sample-text" },
  ];
  for (const gemini of invalid) {
    writeFileSync(path(STATE), file({ gemini }), { mode: 0o600 });
    assert.equal(failure(readLimitsState(dataDir, deps)), "shape");
    assert.equal(failure(writeLimitsState(dataDir, { gemini }, deps)), "shape");
    assert.equal(readFileSync(path(STATE), "utf8"), file({ gemini }));
  }
  writeFileSync(path(STATE), "x".repeat(4097));
  assert.equal(failure(readLimitsState(dataDir, deps)), "too_large");
  const valid = { ...base, hold_until: NOW + DAY, key: "a".repeat(64) };
  value(writeLimitsState(dataDir, { gemini: valid }, deps));
  assert.deepEqual(value(readLimitsState(dataDir, deps)), { gemini: valid });
});

test("TP-29 and TP-81: a provider write leaves the legacy quota file byte equal", (t) => {
  const { writeProviderLimits, writeLimitsState } = store;
  const { dataDir, deps, path } = world(t);
  const quota = { usedPercent: 12, resetsAt: NOW + DAY, at: NOW };
  const legacy = JSON.stringify({ version: 1, claude: { week: quota }, codex: { week: quota } });
  writeFileSync(path("quota-latest.json"), legacy, { mode: 0o600 });
  const before = readLatestQuotas(dataDir, NOW, deps);
  value(writeLimitsState(dataDir, attempt("error"), deps));
  value(writeProviderLimits(dataDir, update(), deps));
  value(writeLimitsState(dataDir, attempt(), deps));
  assert.equal(readFileSync(path("quota-latest.json"), "utf8"), legacy);
  assert.equal(before.claude.week.known && before.codex.week.known, true);
  assert.deepEqual(readLatestQuotas(dataDir, NOW, deps), before);
});

test("TP-31: a file above 16 KiB stays byte equal and does not affect legacy quotas", (t) => {
  const { writeProviderLimits, readProviderLimits } = store;
  const { dataDir, deps, path } = world(t);
  const full = `{"version":1,"providers":{}}${" ".repeat(16 * 1024)}`;
  writeFileSync(path(GOOD), full, { mode: 0o600 });
  writeFileSync(path("quota-latest.json"), JSON.stringify({ version: 1, claude: {
    week: { usedPercent: 10, at: NOW, resetsAt: NOW + DAY },
  } }), { mode: 0o600 });
  assert.equal(failure(readProviderLimits(dataDir, deps)), "too_large");
  assert.equal(failure(writeProviderLimits(dataDir, update(), deps)), "too_large");
  assert.equal(readFileSync(path(GOOD), "utf8"), full);
  assert.equal(readLatestQuotas(dataDir, NOW, deps).claude.week.known, true);
});

test("TP-32: a repeat does not add a log line, and growth past 1 MiB keeps both files unchanged", (t) => {
  const { writeProviderLimits, readProviderSamples } = store;
  const { dataDir, deps, path } = world(t);
  value(writeProviderLimits(dataDir, update(), deps));
  const log = readFileSync(path(LOG), "utf8");
  const later = NOW + 5 * MIN;
  value(writeProviderLimits(dataDir, update(later), { ...deps, nowMs: () => later }));
  assert.equal(readFileSync(path(LOG), "utf8"), log);
  const before = readFileSync(path(GOOD), "utf8");
  const almostFull = log.padEnd(1024 * 1024 - 2, " ");
  writeFileSync(path(LOG), almostFull);
  assert.deepEqual(value(writeProviderLimits(dataDir, update(later + 1, [point(later + 1, 15)]), { ...deps, nowMs: () => later })),
    { gemini: "too_large" });
  assert.equal(readFileSync(path(LOG), "utf8"), almostFull);
  assert.equal(readFileSync(path(GOOD), "utf8"), before);
  assert.deepEqual(readProviderSamples(dataDir, "gemini", ["2026-11", "../outside"], deps), [point()]);
});

test("an older good write leaves the good file and month log unchanged", (t) => {
  const { writeProviderLimits } = store;
  const { dataDir, deps, path } = world(t);
  assert.deepEqual(value(writeProviderLimits(dataDir, update(), deps)), { gemini: "ok" });
  const good = readFileSync(path(GOOD));
  const log = readFileSync(path(LOG));
  const older = NOW - MIN;

  assert.deepEqual(value(writeProviderLimits(dataDir, update(older, [point(older, 15)]), deps)), { gemini: "error" });
  assert.deepEqual(readFileSync(path(GOOD)), good);
  assert.deepEqual(readFileSync(path(LOG)), log);
});

test("a change back to an earlier percent keeps its new sample time", (t) => {
  const { dataDir, deps, path } = world(t);
  const expected = [12, 25, 12].map((pct, index) => point(NOW + index * 5 * MIN, pct));
  for (const sample of expected) {
    const clock = { ...deps, nowMs: () => sample.at };
    value(store.writeProviderLimits(dataDir, update(sample.at, [sample]), clock));
  }
  const clock = { ...deps, nowMs: () => NOW + 10 * MIN };
  assert.deepEqual(store.readProviderSamples(dataDir, "gemini", ["2026-11"], clock), expected);
  const { anchor } = JSON.parse(readFileSync(path(GOOD), "utf8")).providers.gemini.windows[0];
  assert.deepEqual(anchor, { at: NOW + 10 * MIN, pct: 12, resets_at: NOW + DAY, unit: "percent", over: false });
});

test("TP-32: a full log for an inactive provider does not block the Gemini log", (t) => {
  const { writeProviderLimits } = store;
  const { dataDir, deps, path } = world(t);
  const full = " ".repeat(1024 * 1024);
  writeFileSync(path("limits-kimi-2026-11.jsonl"), full, { mode: 0o600 });
  assert.deepEqual(value(writeProviderLimits(dataDir, update(), deps)), { gemini: "ok" });
  assert.equal(readFileSync(path("limits-kimi-2026-11.jsonl"), "utf8"), full);
});

test("TP-33: the store files have mode 0600 and reject an unsafe owner, mode or link", (t) => {
  const { writeProviderLimits, writeLimitsState, readLimitsState, readProviderLimits, readProviderSamples } = store;
  const { dataDir, deps, path } = world(t);
  value(writeLimitsState(dataDir, attempt(), deps));
  value(writeProviderLimits(dataDir, update(), deps));
  for (const name of [STATE, GOOD, LOG]) assert.equal(statSync(path(name)).mode & 0o777, 0o600);
  const foreign = { ...deps, uid: deps.uid + 1 };
  assert.equal(failure(readLimitsState(dataDir, foreign)), "unsafe");
  assert.equal(failure(readProviderLimits(dataDir, foreign)), "unsafe");
  assert.deepEqual(readProviderSamples(dataDir, "gemini", ["2026-11"], foreign), []);
  chmodSync(path(STATE), 0o620);
  chmodSync(path(LOG), 0o620);
  assert.equal(failure(readLimitsState(dataDir, deps)), "unsafe");
  assert.equal(failure(writeLimitsState(dataDir, attempt(), deps)), "unsafe");
  assert.deepEqual(value(writeProviderLimits(dataDir, update(NOW + 1), deps)), { gemini: "unsafe" });
  const other = makeSandbox(t);
  value(prepareDataDir(other.dataDir));
  symlinkSync(path(GOOD), join(other.dataDir, GOOD));
  assert.equal(failure(readProviderLimits(other.dataDir, deps)), "unsafe");
  assert.equal(failure(writeProviderLimits(other.dataDir, update(), deps)), "unsafe");
});

test("a linked month log rejects writes and gives no samples", (t) => {
  const { writeProviderLimits, readProviderSamples } = store;
  const { dataDir, deps, path, tmp } = world(t);
  assert.deepEqual(value(writeProviderLimits(dataDir, update(), deps)), { gemini: "ok" });
  const before = readFileSync(path(LOG));
  const target = join(tmp, LOG);
  renameSync(path(LOG), target);
  symlinkSync(target, path(LOG));
  const later = NOW + 1;

  assert.deepEqual(value(writeProviderLimits(dataDir, update(later, [point(later, 15)]), deps)), { gemini: "unsafe" });
  assert.deepEqual(readFileSync(target), before);
  assert.deepEqual(readProviderSamples(dataDir, "gemini", ["2026-11"], deps), []);
});

test("TP-39: the anchor advances at ten minutes and a new reset drops the previous point", (t) => {
  const { writeProviderLimits, readProviderLimits } = store;
  const { dataDir, deps } = world(t);
  for (const offset of [0, 5, 10, 15, 20]) {
    const at = NOW + offset * MIN;
    const clock = { ...deps, nowMs: () => at };
    const next = { ...point(at, 10 + offset), resets_at: NOW + DAY + (offset === 20 ? MIN + 1 : 0) };
    assert.deepEqual(value(writeProviderLimits(dataDir, update(at, [next]), clock)), { gemini: "ok" });
    const latest = value(readProviderLimits(dataDir, clock)).gemini?.windows[0];
    assert.equal(latest?.pct, next.pct);
    assert.equal(latest?.anchor.at, NOW + (offset === 20 ? 20 : offset >= 10 ? 10 : 0) * MIN);
    assert.equal(latest?.prev?.at ?? null, offset >= 10 && offset < 20 ? NOW : null);
  }
});

test("TP-56: the store copies fixed fields and refuses invalid points without replacing the last good", (t) => {
  const { writeProviderLimits, readProviderLimits } = store;
  const { dataDir, deps, path } = world(t);
  const input: unknown = JSON.parse('{"gemini":{"good_at":' + NOW + ',"plan":"sample-text","windows":[' +
    JSON.stringify(point()).replace(/}$/, ',"__proto__":{"sample-text":1}}') + ']}}');
  value(writeProviderLimits(dataDir, input, deps));
  const before = readFileSync(path(GOOD), "utf8");
  assert.ok(!before.includes("sample-text"));
  const at = NOW + 1;
  for (const [windows, reason] of [
    [[{ ...point(at), pct: Infinity }], "bad_percent"], [[{ ...point(at), pct: 101 }], "bad_percent"],
    [[{ ...point(at), pool: "x".repeat(65) }], "shape"], [[{ ...point(at), pool: "x\n" }], "shape"],
    [Array.from({ length: 9 }, () => point(at)), "shape"], [[Object.create(point(at))], "shape"],
    [[{ ...point(at), resets_at: at + 8 * DAY + 1 }], "bad_reset"],
  ] as const) {
    assert.deepEqual(value(writeProviderLimits(dataDir, update(at, windows), deps)), { gemini: reason });
    assert.equal(readFileSync(path(GOOD), "utf8"), before);
  }
  assert.equal(value(readProviderLimits(dataDir, deps)).gemini?.plan, "other");
});

// Each window of each pool in the registry, with long numbers.
function largestWindows(id: RefreshableId, at: number) {
  return PROVIDERS_REGISTRY[id].limits.pools.flatMap((pool) => pool.windows.map(({ key, unit }) => ({
    pool: pool.id, window: key, unit, over: false, pct: 100 / 3, at, resets_at: NOW + 4 * 60 * MIN,
  })));
}

test("TP-37: with each provider at its largest window set, both limit files stay under their caps and read back", (t) => {
  const { writeProviderLimits, writeLimitsState, readLimitsState, readProviderLimits } = store;
  const { dataDir, deps, path } = world(t);
  // Two writes ten minutes apart, so that each window also holds a previous point.
  for (const at of [NOW - 10 * MIN, NOW]) {
    for (const id of refreshableIds) {
      const update = { [id]: { good_at: at, plan: "other", windows: largestWindows(id, at) } };
      assert.deepEqual(value(writeProviderLimits(dataDir, update, { ...deps, nowMs: () => at })), { [id]: "ok" });
    }
  }
  const longest = { attempt_at: NOW, next_at: NOW + DAY, outcome: "unsupported", hold_until: NOW + DAY, key: "f".repeat(64) } as const;
  const attempts = Object.fromEntries(refreshableIds.map((id) => [id, longest]));
  value(writeLimitsState(dataDir, attempts, deps));

  assert.ok(statSync(path(GOOD)).size <= 16 * 1024);
  assert.ok(statSync(path(STATE)).size <= 4 * 1024);
  const good = value(readProviderLimits(dataDir, deps));
  assert.deepEqual(refreshableIds.map((id) => good[id]?.windows.filter((window) => window.prev !== null).length),
    refreshableIds.map((id) => largestWindows(id, NOW).length));
  assert.deepEqual(value(readLimitsState(dataDir, deps)), attempts);
});

// The registry can not fill the good file to its cap. So this adds pools with the longest names for one test.
// A control character takes six bytes in the file.
function addWidePools(t: TestContext, id: RefreshableId): readonly string[] {
  const pools = PROVIDERS_REGISTRY[id].limits.pools as unknown as { id: string; windows: { key: string; unit: string }[] }[];
  const real = pools.length;
  const names = Array.from({ length: store.MAX_PROVIDER_WINDOWS }, (_, index) => `${"\u0001".repeat(63)}${index}`);
  pools.push(...names.map((name) => ({ id: name, windows: [{ key: "month", unit: "percent" }] })));
  t.after(() => { pools.splice(real); });
  return names;
}

test("in a refresh pass, only the provider that takes the good file over its cap gets too_large", async (t) => {
  const { writeProviderLimits, readLimitsState, readProviderLimits } = store;
  const box = makeSandbox(t);
  value(prepareDataDir(box.dataDir));
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const earlier = NOW - 60 * MIN;
  const seed = { pool: "main", window: "week", unit: "percent", over: false, pct: 7, at: earlier, resets_at: NOW + DAY };
  value(writeProviderLimits(box.dataDir, { grok: { good_at: earlier, plan: "other", windows: [seed] } }, deps));
  for (const id of refreshableIds) value(writeSwitch(box.dataDir, PROVIDERS_REGISTRY[id].limits.switchKey, "on"));
  const readingOf = (names: readonly string[], at: number): store.ProviderReading => ({ plan: "other", windows: names.map((pool) =>
    ({ pool, window: "month", unit: "percent", over: false, pct: 100 / 3, at, resets_at: NOW + DAY })) });
  const adapterOf = (id: RefreshableId, wait: () => Promise<unknown> = async () => null): store.ProviderAdapter => {
    const names = addWidePools(t, id);
    if (id !== "grok") {
      // An earlier reading gives each window a previous point.
      const at = NOW - 10 * MIN;
      value(writeProviderLimits(box.dataDir, { [id]: { good_at: at, ...readingOf(names, at) } }, deps));
    }
    return {
      holdKey: () => assert.fail("unexpected key check"),
      readLimits: async ({ nowMs: at }) => {
        await wait();
        return ok(readingOf(names, at));
      },
    };
  };
  // Grok finishes last, after the two other providers are in the file.
  const adapters = {
    gemini: adapterOf("gemini"), kimi: adapterOf("kimi"),
    grok: adapterOf("grok", () => new Promise((resolve) => setImmediate(resolve))),
  };

  assert.deepEqual(await refresh(box.dataDir,
    { homeDir: box.home, env: { ...box.env, PATH: box.path("empty") }, adapters }, deps), ok(null));

  const state = value(readLimitsState(box.dataDir, deps));
  assert.deepEqual(refreshableIds.map((id) => [id, state[id]?.outcome]),
    refreshableIds.map((id) => [id, id === "grok" ? "too_large" : "ok"]));
  const good = value(readProviderLimits(box.dataDir, deps));
  assert.deepEqual(refreshableIds.map((id) => [id, good[id]?.good_at, good[id]?.windows.length]),
    refreshableIds.map((id) => (id === "grok" ? [id, earlier, 1] : [id, NOW, store.MAX_PROVIDER_WINDOWS])));
});
