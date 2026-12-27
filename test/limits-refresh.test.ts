import "./isolate.ts";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_APP_SERVER, readSwitches, writeSwitch } from "../src/config.ts";
import { PROVIDERS_REGISTRY, err, ok, type RefreshableId } from "../src/core.ts";
import { defaultDeps, type FsDeps } from "../src/fsafe.ts";
import type { HttpsRequest } from "../src/https.ts";
import { createKimiAdapter } from "../src/kimi-limits.ts";
import {
  judgeProvider, LIMIT_OUTCOMES, readLimitsState, readProviderLimits, writeLimitsState,
  type LimitAttempt, type LimitOutcome, type ProviderAdapter, type ProviderReading,
} from "../src/limits-store.ts";
import { storeCodexQuota } from "../src/quota.ts";
import { refresh } from "../src/refresh.ts";
import { grokCanaryReply, writeFakeGrok } from "./fixtures/fake-agy.mjs";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();
const AT = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const FLOOR = 5 * MINUTE;
const PROBE = 30 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const KEY = "a".repeat(64);
const NEXT_KEY = "b".repeat(64);
const READING = (at: number): ProviderReading => ({ plan: "other", windows: [
  { pool: "gemini", window: "week", unit: "percent", pct: 20, over: false, resets_at: at + DAY, at },
] });
const DEFERRED: ProviderAdapter = {
  holdKey: () => assert.fail("unexpected key check"),
  readLimits: async () => assert.fail("unexpected limits read"),
};
const SUCCESS: ProviderAdapter = { ...DEFERRED, readLimits: async (ctx) => ok(READING(ctx.nowMs)) };
const CURSOR_SUCCESS: ProviderAdapter = { ...DEFERRED, async readLimits({ nowMs: at }) {
  const base = { window: "month", over: false, resets_at: at + DAY, at } as const;
  return ok({ plan: "other", windows: [
    { ...base, pool: "included", unit: "percent", pct: 20 },
    { ...base, pool: "spend", unit: "usd", pct: 50, used_cents: 50, limit_cents: 100 },
  ] });
} };

function setup(t: TestContext, enabled = true, id: RefreshableId = "gemini") {
  const box = makeSandbox(t);
  mkdirSync(box.dataDir, { mode: 0o700 });
  const depsAt = (now: number) => ({ ...defaultDeps(), nowMs: () => now });
  const path = (name: string) => join(box.dataDir, name);
  const attempt = (now: number) => {
    const stored = readLimitsState(box.dataDir, depsAt(now));
    return stored.ok ? stored.value[id] : undefined;
  };
  const run = (adapter: ProviderAdapter, now = AT, deps: FsDeps = depsAt(now), monotonicNow?: () => number,
    signal?: AbortSignal) => refresh(box.dataDir, {
    homeDir: box.home, env: { ...box.env, PATH: box.path("empty") }, adapters: { [id]: adapter }, monotonicNow, signal,
  }, deps);
  const switchTo = (value: "on" | "off") => assert.ok(writeSwitch(box.dataDir, PROVIDERS_REGISTRY[id].limits.switchKey, value).ok);
  // Grok is on by default. A test of another provider stores it as off and leaves the other switches out.
  if (id !== "grok") {
    writeFileSync(path("config.json"), JSON.stringify({ version: 1, app_server: DEFAULT_APP_SERVER, grok_limits: "off" }), { mode: 0o600 });
  }
  if (enabled) switchTo("on");
  return { box, depsAt, path, attempt, run, switchTo };
}

function setupCursor(t: TestContext) {
  const s = setup(t, false, "cursor");
  writeFileSync(s.path("config.json"), JSON.stringify({ version: 1, cursor_limits: "on", grok_limits: "off" }), { mode: 0o600 });
  return s;
}

for (const outcome of ["auth", "expired"] as const) {
  for (const end of ["new key", "six hours"] as const) {
    test(`TP-67: Kimi ${outcome} holds until ${end}`, async (t) => {
      const s = setup(t, true, "kimi");
      const until = AT + 6 * 60 * MINUTE;
      let key = KEY;
      const reads: number[] = [];
      const adapter: ProviderAdapter = {
        readLimits: async (ctx) => { reads.push(ctx.nowMs); return err(outcome); },
        holdKey: () => ok(key),
      };
      await s.run(adapter);
      assert.deepEqual(s.attempt(AT), { attempt_at: AT, outcome, hold_until: until, key, next_at: AT + PROBE });
      await s.run(adapter, AT + PROBE);
      assert.deepEqual(reads, [AT]);
      if (end === "new key") key = NEXT_KEY;
      const due = end === "new key" ? AT + 2 * PROBE : until;
      await s.run(adapter, due);
      assert.deepEqual(reads, [AT, due]);
    });
  }
}

test("TP-67: a sign-in that changes during a request ends the hold at the next probe", async (t) => {
  const s = setup(t, true, "kimi");
  const dir = join(s.box.home, ".kimi-code", "credentials");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const path = join(dir, "kimi-code.json");
  const put = (target: string) => writeFileSync(target, JSON.stringify({ access_token: randomUUID(),
    expires_at: (AT + DAY) / 1_000 }), { mode: 0o600 });
  put(path);
  let calls = 0;
  const adapter = createKimiAdapter((_options, respond) => ({ on() {}, destroy() {}, end() {
    calls += 1;
    if (calls === 1) {
      const next = join(dir, "next");
      put(next);
      renameSync(next, path);
    }
    respond(Object.assign(Readable.from([]), { statusCode: calls === 1 ? 401 : 429, headers: {} }));
  } }));
  assert.ok((await s.run(adapter)).ok);
  assert.equal(s.attempt(AT)?.outcome, "auth");
  assert.ok((await s.run(adapter, AT + PROBE)).ok);
  assert.equal(calls, 2);
  assert.equal(s.attempt(AT + PROBE)?.outcome, "rate");
});

test("TP-67: an unchanged sign-in stays on hold at the next probe", async (t) => {
  const s = setup(t, true, "kimi");
  const dir = s.box.path("home", ".kimi-code", "credentials");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  writeFileSync(join(dir, "kimi-code.json"), JSON.stringify({ access_token: randomUUID(),
    expires_at: (AT + DAY) / 1_000 }), { mode: 0o600 });
  const transport = t.mock.fn<HttpsRequest>((_options, respond) => ({ on() {}, destroy() {}, end() {
    respond(Object.assign(Readable.from([]), { statusCode: 401, headers: {} }));
  } }));
  const adapter = createKimiAdapter(transport);

  assert.ok((await s.run(adapter)).ok);
  const held = s.attempt(AT);
  assert.equal(held?.outcome, "auth");
  assert.equal(held.hold_until, AT + 6 * 60 * MINUTE);
  assert.equal(held.next_at, AT + PROBE);

  assert.ok((await s.run(adapter, AT + PROBE)).ok);
  assert.equal(transport.mock.callCount(), 1);
  assert.deepEqual(s.attempt(AT + PROBE), { ...held, next_at: AT + 2 * PROBE });
});

test("TP-67: Kimi rate waits an hour without a hold key check", async (t) => {
  const s = setup(t, true, "kimi");
  const reads: number[] = [];
  const adapter: ProviderAdapter = { ...DEFERRED, readLimits: async (ctx) => { reads.push(ctx.nowMs); return err("rate"); } };
  await s.run(adapter);
  assert.deepEqual(s.attempt(AT), { attempt_at: AT, next_at: AT + 60 * MINUTE, outcome: "rate" });
  await s.run(adapter, AT + 60 * MINUTE - 1);
  assert.deepEqual(reads, [AT]);
  await s.run(adapter, AT + 60 * MINUTE);
  assert.deepEqual(reads, [AT, AT + 60 * MINUTE]);
});

function successAttempt(at: number): LimitAttempt {
  return { attempt_at: at, next_at: at + FLOOR, outcome: "ok" };
}

test("the reservation and the good write both give unknown until the outcome write", async (t) => {
  const s = setup(t);
  await s.run(SUCCESS);
  const now = AT + FLOOR;
  const deps = s.depsAt(now);
  const availability = () => judgeProvider(readLimitsState(s.box.dataDir, deps), readProviderLimits(s.box.dataDir, deps),
    { id: "gemini", setting: "on" }, now);
  const seen: unknown[] = [];
  const observe = () => {
    const { state, reason, last_good_at } = availability();
    seen.push([state, reason, last_good_at]);
  };
  const next: ProviderAdapter = { ...SUCCESS, async readLimits(ctx) {
    assert.deepEqual(s.attempt(now), { ...successAttempt(now), outcome: "error" });
    assert.equal(existsSync(s.path("refresh.lock")), true);
    observe();
    return SUCCESS.readLimits(ctx);
  } };
  const result = await s.run(next, now, { ...deps, suffix: () => {
    if (availability().last_good_at === now) { observe(); return ""; }
    return deps.suffix();
  } });
  assert.equal(result.ok, false);
  assert.deepEqual(seen, [["unknown", "error", AT], ["unknown", "error", now]]);
  assert.equal(availability().state, "unknown");
});

test("a linked state refuses repair and protects the link target", async (t) => {
  const s = setup(t);
  const target = s.path("unrelated");
  writeFileSync(target, "untouched", { mode: 0o600 });
  symlinkSync(target, s.path("limits-state.json"));
  const calls: string[] = [];
  const adapter: ProviderAdapter = { ...DEFERRED, async readLimits(ctx) {
    calls.push("read");
    return SUCCESS.readLimits(ctx);
  } };
  assert.deepEqual(await s.run(adapter), err("unsafe"));
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("a failed reservation write starts no adapter and preserves the prior schedule", async (t) => {
  const s = setup(t);
  const deps = s.depsAt(AT);
  assert.ok(storeCodexQuota(s.box.dataDir, [{ at: AT, window: "five_hour", usedPercent: 12,
    reached: false, resetsAt: AT + MINUTE }], deps).ok);
  assert.ok(writeLimitsState(s.box.dataDir, { gemini: successAttempt(AT - FLOOR) }, deps).ok);
  const file = s.path("limits-state.json");
  const before = readFileSync(file, "utf8");
  let starts = 0;
  const adapter: ProviderAdapter = { ...SUCCESS, async readLimits(ctx) { starts += 1; return SUCCESS.readLimits(ctx); } };
  assert.deepEqual(await s.run(adapter, AT, { ...deps, suffix: () => "" }), err("error"));
  assert.equal(starts, 0);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a refused good write preserves the old file and records error instead of ok", async (t) => {
  const s = setup(t);
  await s.run(SUCCESS);
  const file = s.path("provider-limits.json");
  assert.equal(existsSync(file), true);
  const before = readFileSync(file, "utf8");
  chmodSync(file, 0o644);
  const now = AT + FLOOR;
  await s.run(SUCCESS, now);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(s.attempt(now), { attempt_at: now, next_at: now + 15 * MINUTE, outcome: "error" });
});

test("a refused sample write keeps the snapshot and records an error", async (t) => {
  const s = setup(t);
  await s.run(SUCCESS);
  const good = s.path("provider-limits.json");
  const samples = s.path("limits-gemini-2026-01.jsonl");
  assert.equal(existsSync(good) && existsSync(samples), true);
  const before = readFileSync(good, "utf8");
  chmodSync(samples, 0o644);
  const now = AT + FLOOR;
  await s.run(SUCCESS, now);
  assert.equal(readFileSync(good, "utf8"), before);
  assert.deepEqual(s.attempt(now), { attempt_at: now, next_at: now + 15 * MINUTE, outcome: "error" });
});

test("a failed provider read preserves the last good snapshot", async (t) => {
  const s = setup(t);
  await s.run(SUCCESS);
  const file = s.path("provider-limits.json");
  assert.equal(existsSync(file), true);
  const before = readFileSync(file, "utf8");
  const now = AT + FLOOR;
  await s.run({ ...DEFERRED, readLimits: async () => err("rate") }, now);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(s.attempt(now)?.outcome, "rate");
});

test("twenty half-minute passes obey the floor, also after a reserved start is lost", async (t) => {
  const s = setup(t);
  assert.ok(writeLimitsState(s.box.dataDir, { gemini: { ...successAttempt(AT), outcome: "error" } }, s.depsAt(AT)).ok);
  const starts: number[] = [];
  const adapter: ProviderAdapter = { ...DEFERRED, async readLimits(ctx) {
    starts.push(ctx.nowMs);
    return SUCCESS.readLimits(ctx);
  } };
  for (let i = 0; i < 20; i += 1) await s.run(adapter, AT + i * 30_000);
  assert.deepEqual(starts, [AT + FLOOR]);
});

test("simultaneous refreshes share one reservation and one good result", async (t) => {
  const s = setup(t);
  let starts = 0;
  const adapter: ProviderAdapter = { ...DEFERRED, async readLimits(ctx) {
    starts += 1;
    return SUCCESS.readLimits(ctx);
  } };
  await Promise.all([s.run(adapter), s.run(adapter)]);
  await s.run(adapter, AT + FLOOR - 1);
  assert.equal(starts, 1);
  assert.deepEqual(s.attempt(AT), successAttempt(AT));
});

test("a config without the provider switch starts no adapter and gives reason off", async (t) => {
  const s = setup(t, false);
  let starts = 0;
  await s.run({ ...DEFERRED, async readLimits(ctx) { starts += 1; return SUCCESS.readLimits(ctx); } });
  assert.equal(starts, 0);
  assert.equal(existsSync(s.path("limits-state.json")), false);
  assert.equal(judgeProvider(ok({}), ok({}), { id: "gemini", setting: "off" }, AT).reason, "off");
});

test("Cursor starts no read when its switch is absent or off", async (t) => {
  const s = setup(t, false, "cursor");
  const readLimits = t.mock.fn(DEFERRED.readLimits);
  assert.equal(readSwitches(s.box.dataDir)["cursor_limits"], "off");
  assert.ok((await s.run({ ...DEFERRED, readLimits })).ok);
  s.switchTo("on");
  assert.equal(readSwitches(s.box.dataDir)["cursor_limits"], "on");
  s.switchTo("off");
  assert.equal(readSwitches(s.box.dataDir)["cursor_limits"], "off");
  assert.ok((await s.run({ ...DEFERRED, readLimits })).ok);
  assert.equal(readLimits.mock.callCount(), 0);
  assert.equal(s.attempt(AT), undefined);
});

test("a switch change at reservation prevents the adapter call", async (t) => {
  const s = setup(t);
  let starts = 0;
  const deps = s.depsAt(AT);
  assert.ok(storeCodexQuota(s.box.dataDir, [{ at: AT, window: "five_hour", usedPercent: 12,
    reached: false, resetsAt: AT + MINUTE }], deps).ok);
  await s.run({ ...DEFERRED, async readLimits(ctx) { starts += 1; return SUCCESS.readLimits(ctx); } }, AT, {
    ...deps, suffix: () => {
      if (!existsSync(s.path("limits-state.json"))) s.switchTo("off");
      return deps.suffix();
    },
  });
  assert.equal(starts, 0);
  assert.equal(s.attempt(AT)?.outcome, "off");
});

test("a switch change during the read prevents more adapter work and the good write", async (t) => {
  const s = setup(t);
  let continued: boolean | undefined;
  await s.run({ ...DEFERRED, async readLimits(ctx) {
    s.switchTo("off");
    continued = ctx.mayContinue();
    return SUCCESS.readLimits(ctx);
  } });
  assert.equal(continued, false);
  assert.equal(existsSync(s.path("provider-limits.json")), false);
  assert.equal(s.attempt(AT)?.outcome, "off");
});

test("a switch change at the sample write stops the good snapshot write", async (t) => {
  const s = setup(t);
  const deps = s.depsAt(AT);
  let sampleWrite = false;
  const adapter: ProviderAdapter = { ...SUCCESS, async readLimits(ctx) {
    sampleWrite = true;
    return SUCCESS.readLimits(ctx);
  } };
  // The first atomic write after the read creates the sample log.
  await s.run(adapter, AT, { ...deps, suffix: () => {
    if (sampleWrite) {
      sampleWrite = false;
      s.switchTo("off");
    }
    return deps.suffix();
  } });
  assert.equal(existsSync(s.path("provider-limits.json")), false);
  assert.equal(s.attempt(AT)?.outcome, "off");
});

const GEMINI_DELAYS: Record<LimitOutcome, number> = {
  ok: FLOOR, off: FLOOR, timeout: 15 * MINUTE, error: 15 * MINUTE, missing: 60 * MINUTE,
  rate: 60 * MINUTE, auth: 6 * 60 * MINUTE, shape: PROBE, old: PROBE, bad_percent: PROBE, bad_reset: PROBE,
  unsafe: 15 * MINUTE, too_large: 15 * MINUTE, bad_token: 15 * MINUTE, expired: 15 * MINUTE,
  moved: 15 * MINUTE, unsupported: 15 * MINUTE, zero_limit: 15 * MINUTE, stale: 15 * MINUTE,
};
for (const outcome of LIMIT_OUTCOMES) {
  test(`the Gemini ${outcome} outcome has a bounded delay`, async (t) => {
    const s = setup(t);
    const called: string[] = [];
    await s.run({ holdKey: () => ok(KEY), async readLimits(ctx) {
      called.push("read");
      return outcome === "ok" ? SUCCESS.readLimits(ctx) : err(outcome);
    } });
    assert.deepEqual(called, ["read"]);
    const hold = GEMINI_DELAYS[outcome] === PROBE;
    assert.deepEqual(s.attempt(AT), { attempt_at: AT, next_at: AT + GEMINI_DELAYS[outcome], outcome,
      ...(hold ? { hold_until: AT + DAY, key: KEY } : {}) });
  });
}

const CURSOR_DELAYS: Record<LimitOutcome, number> = {
  ok: FLOOR, off: FLOOR, timeout: 15 * MINUTE, error: 60 * MINUTE, missing: 60 * MINUTE,
  rate: 60 * MINUTE, auth: 6 * 60 * MINUTE, shape: DAY, old: 15 * MINUTE, bad_percent: DAY, bad_reset: DAY,
  unsafe: DAY, too_large: DAY, bad_token: 6 * 60 * MINUTE, expired: 60 * MINUTE,
  moved: DAY, unsupported: DAY, zero_limit: 60 * MINUTE, stale: 15 * MINUTE,
};
for (const outcome of LIMIT_OUTCOMES) {
  test(`TP-37: the Cursor ${outcome} outcome uses a delay with no hold`, async (t) => {
    const s = setupCursor(t);
    const holdKey = t.mock.fn(DEFERRED.holdKey);
    await s.run({ holdKey, async readLimits(ctx) {
      return outcome === "ok" ? CURSOR_SUCCESS.readLimits(ctx) : err(outcome);
    } });
    assert.deepEqual(s.attempt(AT), { attempt_at: AT, next_at: AT + CURSOR_DELAYS[outcome], outcome });
    assert.equal(holdKey.mock.callCount(), 0);
  });
}

for (const text of ["{", JSON.stringify({ version: 1, providers: { gemini: { ...successAttempt(AT), next_at: AT + DAY + 1 } } })]) {
  test(`bad provider state waits one floor: ${text === "{" ? "malformed" : "outside the time bound"}`, async (t) => {
    const s = setup(t);
    writeFileSync(s.path("limits-state.json"), text, { mode: 0o600 });
    let starts = 0;
    const adapter: ProviderAdapter = { ...SUCCESS, async readLimits(ctx) { starts += 1; return SUCCESS.readLimits(ctx); } };
    await s.run(adapter);
    await s.run(adapter, AT + FLOOR - 1);
    assert.equal(starts, 0);
    assert.deepEqual(s.attempt(AT), { ...successAttempt(AT), outcome: "error" });
    await s.run(adapter, AT + FLOOR);
    assert.equal(starts, 1);
  });
}

test("a hold waits for an async key check and starts again only after the key changes", async (t) => {
  const s = setup(t);
  let key = KEY;
  const probes: number[] = [];
  const reads: number[] = [];
  const adapter: ProviderAdapter = {
    async holdKey(ctx) { await Promise.resolve(); probes.push(ctx.nowMs); return ok(key); },
    async readLimits(ctx) { reads.push(ctx.nowMs); return err("old"); },
  };
  await s.run(adapter);
  await s.run(adapter, AT + PROBE - 1);
  await s.run(adapter, AT + PROBE);
  assert.deepEqual(s.attempt(AT + PROBE), { attempt_at: AT, outcome: "old", hold_until: AT + DAY, key: KEY, next_at: AT + 2 * PROBE });
  s.switchTo("off");
  await s.run(adapter, AT + 2 * PROBE);
  assert.deepEqual(probes, [AT, AT + PROBE]);
  assert.deepEqual(reads, [AT]);
  s.switchTo("on");
  key = NEXT_KEY;
  await s.run(adapter, AT + 2 * PROBE);
  assert.deepEqual(reads, [AT, AT + 2 * PROBE]);
  assert.equal(s.attempt(AT + 2 * PROBE)?.key, NEXT_KEY);
});

test("a switch change during a hold check records off without another read", async (t) => {
  const s = setup(t);
  let reads = 0;
  const adapter: ProviderAdapter = {
    async holdKey(ctx) {
      await Promise.resolve();
      if (ctx.nowMs > AT) s.switchTo("off");
      return ok(KEY);
    },
    async readLimits() { reads += 1; return err("old"); },
  };
  await s.run(adapter);
  await s.run(adapter, AT + PROBE);
  assert.equal(reads, 1);
  assert.equal(s.attempt(AT + PROBE)?.outcome, "off");
});

test("an unsupported outcome never starts a hold key check", async (t) => {
  const s = setup(t);
  const due = AT + PROBE;
  assert.ok(writeLimitsState(s.box.dataDir, { gemini: {
    attempt_at: AT, outcome: "unsupported", next_at: due, hold_until: AT + DAY, key: KEY,
  } }, s.depsAt(AT)).ok);
  let checks = 0;
  await s.run({ ...SUCCESS, holdKey() { checks += 1; return ok(KEY); } }, due);
  assert.equal(checks, 0);
  assert.deepEqual(s.attempt(due), successAttempt(due));
});

test("an unchanged key permits a fresh attempt at the end of a hold", async (t) => {
  const s = setup(t);
  const reads: number[] = [];
  const adapter: ProviderAdapter = { holdKey: () => ok(KEY), async readLimits(ctx) {
    reads.push(ctx.nowMs);
    return err("shape");
  } };
  await s.run(adapter);
  await s.run(adapter, AT + DAY);
  assert.deepEqual(reads, [AT, AT + DAY]);
});

test("a provider budget that does not fit leaves the due time and starts nothing", async (t) => {
  const s = setup(t);
  const prior = { ...successAttempt(AT - FLOOR), outcome: "error" };
  assert.ok(writeLimitsState(s.box.dataDir, { gemini: prior }, s.depsAt(AT)).ok);
  let clockCalls = 0;
  let starts = 0;
  await s.run({ ...DEFERRED, async readLimits(ctx) { starts += 1; return SUCCESS.readLimits(ctx); } }, AT, s.depsAt(AT),
    () => clockCalls++ === 0 ? 0 : 14_001);
  assert.equal(starts, 0);
  assert.deepEqual(s.attempt(AT), prior);
});

for (const [name, elapsed, expectedStarts] of [
  ["Cursor skips the read with 8,999 ms left", 11_001, 0],
  ["Cursor starts the read with 9,000 ms left", 11_000, 1],
] as const) {
  test(name, async (t) => {
    const s = setupCursor(t);
    const prior = { ...successAttempt(AT - FLOOR), outcome: "error" };
    assert.ok(writeLimitsState(s.box.dataDir, { cursor: prior }, s.depsAt(AT)).ok);
    let clockCalls = 0;
    let starts = 0;
    await s.run({ ...DEFERRED, async readLimits(ctx) { starts += 1; return CURSOR_SUCCESS.readLimits(ctx); } }, AT, s.depsAt(AT),
      () => clockCalls++ === 0 ? 0 : elapsed);
    assert.equal(starts, expectedStarts);
    assert.deepEqual(s.attempt(AT), expectedStarts === 0 ? prior : successAttempt(AT));
  });
}

for (const [id, budget, start, success] of [
  ["Gemini", 6_000, setup, SUCCESS], ["Cursor", 9_000, setupCursor, CURSOR_SUCCESS],
] as const) {
  test(`${id} has its own ${budget / 1_000} s timeout and does not save a late success`, async (t) => {
    const s = start(t);
    const elapsed: number[] = [];
    const providerTimeout = new AbortController();
    const pass = new AbortController();
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      elapsed.push(ms);
      return ms === budget ? providerTimeout.signal : pass.signal;
    });
    await s.run({ ...DEFERRED, async readLimits(ctx) {
      providerTimeout.abort();
      assert.equal(ctx.mayContinue(), false);
      return success.readLimits(ctx);
    } });
    assert.deepEqual(elapsed, [20_000, budget]);
    assert.equal(pass.signal.aborted, false);
    assert.equal(existsSync(s.path("provider-limits.json")), false);
    assert.equal(s.attempt(AT)?.outcome, "timeout");
  });
}

test("a provider writes one good file per pass", async (t) => {
  const s = setup(t);
  const deps = s.depsAt(AT);
  const counts: number[] = [];
  await s.run(SUCCESS, AT, { ...deps, suffix: () => {
    if (existsSync(s.path("provider-limits.json"))) counts.push(1);
    return deps.suffix();
  } });
  assert.deepEqual(counts, [1]);
  assert.deepEqual(s.attempt(AT), successAttempt(AT));
});

const KIMI_INTERVAL = PROVIDERS_REGISTRY.kimi.limits.intervalMs;
const KIMI_READING = (at: number): ProviderReading => ({ plan: "other", windows: [
  { pool: "main", window: "week", unit: "percent", pct: 30, over: false, resets_at: at + DAY, at },
] });
const kimiAttempt = (at: number, outcome: LimitOutcome): LimitAttempt =>
  ({ attempt_at: at, next_at: at + KIMI_INTERVAL, outcome });

// Gemini and Kimi run in one pass.
function setupPair(t: TestContext) {
  const s = setup(t);
  assert.ok(writeSwitch(s.box.dataDir, "kimi_limits", "on").ok);
  const run = (gemini: ProviderAdapter, kimi: ProviderAdapter, deps: FsDeps = s.depsAt(AT), signal?: AbortSignal) =>
    refresh(s.box.dataDir, {
      homeDir: s.box.home, env: { ...s.box.env, PATH: s.box.path("empty") }, adapters: { gemini, kimi }, signal,
    }, deps);
  const state = () => {
    const stored = readLimitsState(s.box.dataDir, s.depsAt(AT));
    assert.ok(stored.ok);
    return stored.value;
  };
  const good = () => {
    const stored = readProviderLimits(s.box.dataDir, s.depsAt(AT));
    assert.ok(stored.ok);
    return Object.fromEntries(Object.entries(stored.value).map(([id, row]) => [id, row.windows[0]?.pct]));
  };
  return { ...s, run, state, good };
}

// A Kimi read that ends after every other read of the pass is saved.
function slowKimi(during: () => void): ProviderAdapter {
  return { ...DEFERRED, async readLimits(ctx) {
    await new Promise((done) => setImmediate(done));
    during();
    return ok(KIMI_READING(ctx.nowMs));
  } };
}

test("a finished provider is on disk while another provider still runs", async (t) => {
  const s = setupPair(t);
  let seen: unknown;
  assert.deepEqual(await s.run(SUCCESS, slowKimi(() => { seen = { good: s.good(), state: s.state() }; })), ok(null));
  assert.deepEqual(seen, { good: { gemini: 20 }, state: { gemini: successAttempt(AT), kimi: kimiAttempt(AT, "error") } });
  assert.deepEqual(s.good(), { gemini: 20, kimi: 30 });
  assert.deepEqual(s.state(), { gemini: successAttempt(AT), kimi: kimiAttempt(AT, "ok") });
});

test("a pass that ends during a read keeps the finished provider and the reservation of the other", async (t) => {
  const s = setupPair(t);
  const pass = new AbortController();
  await s.run(SUCCESS, slowKimi(() => pass.abort()), s.depsAt(AT), pass.signal);
  assert.deepEqual(s.good(), { gemini: 20 });
  assert.deepEqual(s.state(), { gemini: successAttempt(AT), kimi: kimiAttempt(AT, "error") });
});

for (const failure of ["throws", "fails"] as const) {
  test(`a state write that ${failure} for one provider keeps the lock until the others end`, async (t) => {
    const s = setupPair(t);
    const deps = s.depsAt(AT);
    let armed = false;
    let lockHeld: boolean | undefined;
    const gemini: ProviderAdapter = { ...SUCCESS, async readLimits(ctx) {
      armed = true;
      return SUCCESS.readLimits(ctx);
    } };
    // The first write after the good file is the state write of the same provider.
    const suffix = () => {
      if (!armed || !existsSync(s.path("provider-limits.json"))) return deps.suffix();
      armed = false;
      if (failure === "throws") throw new Error("broken write");
      return "";
    };
    const kimi = slowKimi(() => { lockHeld = existsSync(s.path("refresh.lock")); });
    assert.deepEqual(await s.run(gemini, kimi, { ...deps, suffix }), err("error"));
    assert.equal(lockHeld, true);
    assert.deepEqual(s.good(), { gemini: 20, kimi: 30 });
    assert.deepEqual(s.state().kimi, kimiAttempt(AT, "ok"));
  });
}

test("a pass that ends after the reservation and before the reads puts the earlier entries back", async (t) => {
  const s = setupPair(t);
  const prior = successAttempt(AT - FLOOR);
  assert.ok(writeLimitsState(s.box.dataDir, { gemini: prior }, s.depsAt(AT)).ok);
  const pass = new AbortController();
  // The Gemini time budget starts after the reservation write and before the read.
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms === 6_000) pass.abort();
    return new AbortController().signal;
  });
  await s.run(DEFERRED, DEFERRED, s.depsAt(AT), pass.signal);
  assert.equal(pass.signal.aborted, true);
  assert.deepEqual(s.state(), { gemini: prior });
});

for (const [name, prior] of [
  ["its earlier entry returns", kimiAttempt(AT - KIMI_INTERVAL, "ok")],
  ["no entry stays", undefined],
] as const) {
  test(`when one provider stops before its read, ${name} and the other keeps its result`, async (t) => {
    const s = setupPair(t);
    if (prior !== undefined) assert.ok(writeLimitsState(s.box.dataDir, { kimi: prior }, s.depsAt(AT)).ok);
    // The Kimi time budget is over before its read starts.
    t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 5_000 ? AbortSignal.abort() : new AbortController().signal);
    await s.run(SUCCESS, DEFERRED);
    assert.deepEqual(s.good(), { gemini: 20 });
    assert.deepEqual(s.state(), { gemini: successAttempt(AT), ...(prior === undefined ? {} : { kimi: prior }) });
  });
}

const HOUR = 60 * MINUTE;
const GROK_FAILS: ProviderAdapter = { ...DEFERRED, readLimits: async () => err("error") };

test("the pass has 20 s, Grok has 15 s, and Cursor, Gemini and Kimi keep their limits", async (t) => {
  const s = setup(t, true, "grok");
  for (const key of ["cursor_limits", "gemini_limits", "kimi_limits"] as const) assert.ok(writeSwitch(s.box.dataDir, key, "on").ok);
  const budgets: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => { budgets.push(ms); return new AbortController().signal; });
  await refresh(s.box.dataDir, {
    homeDir: s.box.home, env: { ...s.box.env, PATH: s.box.path("empty") },
    adapters: { cursor: GROK_FAILS, gemini: GROK_FAILS, kimi: GROK_FAILS, grok: GROK_FAILS },
  }, s.depsAt(AT));
  assert.deepEqual(budgets, [20_000, 9_000, 6_000, 5_000, 15_000]);
});

const GROK_DELAYS: Record<LimitOutcome, number> = {
  ok: HOUR, off: HOUR, timeout: HOUR, error: HOUR, missing: HOUR, rate: HOUR, auth: HOUR,
  shape: DAY, old: DAY, bad_percent: DAY, bad_reset: HOUR, unsafe: HOUR, too_large: HOUR, bad_token: HOUR,
  expired: HOUR, moved: HOUR, unsupported: DAY, zero_limit: HOUR, stale: HOUR,
};
const GROK_HOLDS: ReadonlySet<LimitOutcome> = new Set(["shape", "old", "bad_percent"]);
for (const outcome of LIMIT_OUTCOMES) {
  test(`the Grok ${outcome} outcome has its fixed wait`, async (t) => {
    const s = setup(t, true, "grok");
    await s.run({ holdKey: () => ok(KEY), readLimits: async (ctx) => outcome === "ok" ? ok(KIMI_READING(ctx.nowMs)) : err(outcome) });
    // A held outcome looks for a new program file each hour.
    assert.deepEqual(s.attempt(AT), GROK_HOLDS.has(outcome)
      ? { attempt_at: AT, outcome, next_at: AT + HOUR, hold_until: AT + GROK_DELAYS[outcome], key: KEY }
      : { attempt_at: AT, outcome, next_at: AT + GROK_DELAYS[outcome] });
  });
}

for (const [name, elapsed, expectedStarts] of [
  ["Grok does not start with 14,999 ms left and keeps its due time", 5_001, 0],
  ["Grok starts with 15,000 ms left", 5_000, 1],
] as const) {
  test(name, async (t) => {
    const s = setup(t, true, "grok");
    const prior: LimitAttempt = { attempt_at: AT - HOUR, next_at: AT, outcome: "error" };
    assert.ok(writeLimitsState(s.box.dataDir, { grok: prior }, s.depsAt(AT)).ok);
    let clockCalls = 0;
    let starts = 0;
    await s.run({ ...DEFERRED, async readLimits() { starts += 1; return err("error"); } }, AT, s.depsAt(AT),
      () => clockCalls++ === 0 ? 0 : elapsed);
    assert.equal(starts, expectedStarts);
    assert.deepEqual(s.attempt(AT), expectedStarts === 0 ? prior : { attempt_at: AT, next_at: AT + HOUR, outcome: "error" });
  });
}

// The real readers run in one pass, with a fake grok as the only program on PATH.
function grokPass(t: TestContext) {
  const s = setup(t, false, "grok");
  writeFakeGrok(s.box.path("grok-bin"), s.box.dataDir);
  const replies = { usage: JSON.stringify(grokCanaryReply(AT)), version: "grok 2.0.25\n", exitCode: 0, stderr: "" };
  writeFileSync(s.path("grok-replies.json"), JSON.stringify(replies), { mode: 0o600 });
  const pass = (path = s.box.path("grok-bin")) =>
    refresh(s.box.dataDir, { homeDir: s.box.home, env: { ...s.box.env, PATH: path } }, s.depsAt(AT));
  const started = () => ["grok-version-calls", "grok-usage-calls", "grok-start.json"].filter((name) => existsSync(s.path(name)));
  return { ...s, pass, started };
}
const posix = { skip: process.platform === "win32" };

test("with no config file, a pass starts grok and saves its limit", posix, async (t) => {
  const s = grokPass(t);
  assert.deepEqual(await s.pass(), ok(null));
  assert.deepEqual(s.started(), ["grok-version-calls", "grok-usage-calls", "grok-start.json"]);
  assert.deepEqual(s.attempt(AT), { attempt_at: AT, next_at: AT + HOUR, outcome: "ok" });
  const good = readProviderLimits(s.box.dataDir, s.depsAt(AT));
  assert.ok(good.ok);
  assert.equal(good.value.grok?.windows[0]?.window, "month");
});

test("with a saved Grok off, a pass starts no grok and records nothing for it", posix, async (t) => {
  const s = grokPass(t);
  s.switchTo("off");
  assert.deepEqual(await s.pass(), ok(null));
  assert.deepEqual(s.started(), []);
  assert.equal(s.attempt(AT), undefined);
});

test("with no grok on PATH, a pass records missing and waits one hour", posix, async (t) => {
  const s = grokPass(t);
  assert.deepEqual(await s.pass(s.box.path("empty")), ok(null));
  assert.deepEqual(s.started(), []);
  assert.deepEqual(s.attempt(AT), { attempt_at: AT, next_at: AT + HOUR, outcome: "missing" });
});
