import "./isolate.ts";

import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PROVIDERS_REGISTRY, ok } from "../src/core.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { grokAdapter } from "../src/grok-limits.ts";
import { readLimitsState, writeLimitsState, type FetchCtx } from "../src/limits-store.ts";
import { refresh } from "../src/refresh.ts";
import { GROK_CANARY, grokCanaryReply, writeFakeGrok, type FakeAgyMode } from "./fixtures/fake-agy.mjs";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();
const posix = { skip: process.platform === "win32" };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-08T13:20:00Z");
const PERCENT = 41.09589041095891;
const MONTH_RESET = "2026-12-20T13:20:00Z";
const WEEK_RESET = "2026-12-13T13:20:00Z";
const VERSION_LINE = "grok 2.0.25 (0a1b2c3) [stable]\n";
const USAGE_CALL = '["usage","--json"]\n';
const VERSION_CALL = '["--version"]\n';

const reply = (fields: Readonly<Record<string, unknown>> = {}) => JSON.stringify({ ...grokCanaryReply(NOW), ...fields });

function world(t: TestContext, mode?: FakeAgyMode, parent = tmpdir()) {
  const dataDir = mkdtempSync(join(parent, "tokenmeter-grok-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const path = (name: string) => join(dataDir, name);
  const bin = writeFakeGrok(path("bin"), dataDir, mode);
  const ctx: FetchCtx = { dataDir, homeDir: dataDir, env: { PATH: path("bin"), HOME: dataDir, TMPDIR: tmpdir() },
    nowMs: NOW, signal: new AbortController().signal, mayContinue: () => true };
  const setReplies = (usage = reply(), version = VERSION_LINE, exitCode = 0) =>
    writeFileSync(path("grok-replies.json"), JSON.stringify({ usage, version, exitCode, stderr: GROK_CANARY }), { mode: 0o600 });
  setReplies();
  const at = (nowMs: number): FetchCtx => ({ ...ctx, nowMs });
  const calls = (command: "version" | "usage") =>
    existsSync(path(`grok-${command}-calls`)) ? readFileSync(path(`grok-${command}-calls`), "utf8") : "";
  const record = () => readFileSync(path("grok-start.json"), "utf8");
  return { ctx, path, bin, setReplies, at, calls, record };
}

const recordOf = (startedAt: number) => JSON.stringify({ version: 1, started_at: startedAt });
const reading = (window: "week" | "month", reset: string, pct = PERCENT) => ({ ok: true, value: { plan: "other", windows: [
  { unit: "percent", pct, resets_at: Date.parse(reset), over: false, pool: "main", window, at: NOW },
] } });
const failure = (error: string) => ({ ok: false, error });

for (const [period, window, reset] of [["monthly", "month", MONTH_RESET], ["weekly", "week", WEEK_RESET]] as const) {
  test(`a ${period} reply gives the ${window} window with the percent as it was sent`, posix, async (t) => {
    const { ctx, setReplies, calls } = world(t);
    setReplies(reply({ period, resetsAt: reset }));
    assert.deepEqual(await grokAdapter.readLimits(ctx), reading(window, reset));
    assert.equal(calls("version"), VERSION_CALL);
    assert.equal(calls("usage"), USAGE_CALL);
  });
}

for (const version of [VERSION_LINE, "grok 2.0.0", "grok 2.0.0\nbuild 1.0.0\n", "grok 3.0.0 \n"]) {
  test(`the version gate accepts ${JSON.stringify(version)}`, posix, async (t) => {
    const { ctx, setReplies, calls } = world(t);
    setReplies(reply(), version);
    assert.equal((await grokAdapter.readLimits(ctx)).ok, true);
    assert.equal(calls("usage"), USAGE_CALL);
  });
}

for (const [label, version, exitCode, outcome] of [
  ["a version below the floor", "grok 1.9.9\n", 0, "old"],
  ["a bare version", "2.0.25\n", 0, "shape"],
  ["another program name", "grok-cli 2.0.25\n", 0, "shape"],
  ["a leading space", " grok 2.0.25\n", 0, "shape"],
  ["a pre-release", "grok 2.1.0-beta.1\n", 0, "shape"],
  ["a fourth number", "grok 2.0.25.1\n", 0, "shape"],
  ["a leading zero", "grok 02.0.0\n", 0, "shape"],
  ["an unsafe integer", "grok 2.0.9007199254740993\n", 0, "shape"],
  ["a match on the second line only", `${GROK_CANARY}\ngrok 2.0.25\n`, 0, "shape"],
  ["a failed version run", VERSION_LINE, 1, "error"],
  ["a version answer above 4 KiB", `grok 2.0.25 ${"x".repeat(4 * 1024)}`, 0, "too_large"],
] as const) {
  test(`${label} gives ${outcome} and usage never starts`, posix, async (t) => {
    const { ctx, path, setReplies, calls } = world(t);
    setReplies(reply(), version, exitCode);
    assert.deepEqual(await grokAdapter.readLimits(ctx), failure(outcome));
    assert.equal(calls("version"), VERSION_CALL);
    assert.equal(calls("usage"), "");
    assert.equal(existsSync(path("grok-version.json")), false);
  });
}

// The runner ends the version run after its own 5 s limit.
test("a version run that hangs gives timeout", posix, async (t) => {
  const { ctx, path, calls } = world(t, "hang");
  assert.deepEqual(await grokAdapter.readLimits(ctx), failure("timeout"));
  assert.equal(calls("usage"), "");
  assert.equal(existsSync(path("grok-version.json")), false);
});

for (const [label, usage, outcome] of [
  ["text that is not JSON", GROK_CANARY, "shape"],
  ["a list", "[]", "shape"],
  ["null", "null", "shape"],
  ...["managedByTeam", "selfMetered", "noBillingData", "apiKey", "modelEndpoint"]
    .map((status) => [`status ${status}`, reply({ status }), "unsupported"] as const),
  ["another status", reply({ status: GROK_CANARY }), "shape"],
  ["no status", reply({ status: undefined }), "shape"],
  ["a partial failure", reply({ partialFailure: GROK_CANARY }), "error"],
  ["another period", reply({ period: "daily" }), "shape"],
  ["no period", reply({ period: undefined }), "shape"],
  ["no percent", reply({ usedPercent: undefined }), "shape"],
  ["no reset time", reply({ resetsAt: undefined }), "shape"],
  ["a percent below zero", reply({ usedPercent: -1 }), "bad_percent"],
  ["a percent as text", reply({ usedPercent: "41" }), "bad_percent"],
  ["an infinite percent", reply().replace(String(PERCENT), "1e400"), "bad_percent"],
  ["a reset with a UTC offset", reply({ resetsAt: "2026-12-20T13:20:00+00:00" }), "bad_reset"],
  ["a reset with ten fraction digits", reply({ resetsAt: "2026-12-20T13:20:00.0000000001Z" }), "bad_reset"],
  ["a reset with a dot and no digit", reply({ resetsAt: "2026-12-20T13:20:00.Z" }), "bad_reset"],
  ["a normalized clock time", reply({ resetsAt: "2026-12-19T24:00:00Z" }), "bad_reset"],
  ["a reset as a number", reply({ resetsAt: NOW + DAY }), "bad_reset"],
  ["a reset at the attempt time", reply({ resetsAt: "2026-12-08T13:20:00Z" }), "bad_reset"],
  ["a weekly reset nine days ahead", reply({ period: "weekly", resetsAt: "2026-12-17T13:20:00Z" }), "bad_reset"],
  ["a monthly reset 32 days ahead", reply({ resetsAt: "2027-01-09T13:20:00Z" }), "bad_reset"],
  ["fields under a proto key", `{"__proto__":${reply()}}`, "shape"],
  ["a percent under a proto key", `{"__proto__":{"usedPercent":1},${reply({ usedPercent: undefined }).slice(1)}`, "shape"],
  ["a usage answer above 16 KiB", reply({ plan: "x".repeat(16 * 1024) }), "too_large"],
] as const) {
  test(`the adapter gives ${outcome} for ${label}`, posix, async (t) => {
    const { ctx, setReplies, calls } = world(t);
    setReplies(usage);
    assert.deepEqual(await grokAdapter.readLimits(ctx), failure(outcome));
    assert.equal(calls("usage"), USAGE_CALL);
  });
}

for (const usedPercent of [100, 100.4]) {
  test(`a percent of ${usedPercent} shows as 100`, posix, async (t) => {
    const { ctx, setReplies } = world(t);
    setReplies(reply({ usedPercent, resetsAt: MONTH_RESET }));
    assert.deepEqual(await grokAdapter.readLimits(ctx), reading("month", MONTH_RESET, 100));
  });
}

test("a reset time with a fraction of a second is accepted to the whole second", posix, async (t) => {
  const { ctx, setReplies } = world(t);
  setReplies(reply({ resetsAt: MONTH_RESET.replace("Z", ".123456789Z"), partialFailure: undefined }));
  assert.deepEqual(await grokAdapter.readLimits(ctx), reading("month", MONTH_RESET));
});

test("both grok runs start in / when the data folder is in a repo with Grok settings", posix, async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "tokenmeter-repo-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, ".grok"));
  writeFileSync(join(repo, ".grok", "config.toml"), "");
  const { ctx, path, calls } = world(t, undefined, repo);
  assert.deepEqual(await grokAdapter.readLimits(ctx), reading("month", MONTH_RESET));
  assert.equal(calls("version") + calls("usage"), VERSION_CALL + USAGE_CALL);
  assert.equal(readFileSync(path("grok-cwds"), "utf8"), "/\n/\n");
});

test("a usage run that ends with an error gives error", posix, async (t) => {
  const { ctx, at, setReplies, calls } = world(t);
  assert.equal((await grokAdapter.readLimits(ctx)).ok, true);
  setReplies(reply(), VERSION_LINE, 1);
  assert.deepEqual(await grokAdapter.readLimits(at(NOW + HOUR)), failure("error"));
  assert.equal(calls("usage"), USAGE_CALL.repeat(2));
});

test("the attempt time is saved before the first program start", posix, async (t) => {
  const { ctx, path, calls, record } = world(t);
  const untilSaved: FetchCtx = { ...ctx, mayContinue: () => !existsSync(path("grok-start.json")) };
  assert.deepEqual(await grokAdapter.readLimits(untilSaved), failure("off"));
  assert.equal(record(), recordOf(NOW));
  assert.equal(statSync(path("grok-start.json")).mode & 0o7777, 0o600);
  assert.equal(calls("version"), "");
});

// Root ignores the mode of the folder.
test("a start record that cannot be saved starts no program", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async (t) => {
  const { ctx, path, calls } = world(t);
  // The file exists, so a program that starts in the read-only folder can still add its call.
  writeFileSync(path("grok-version-calls"), "", { mode: 0o600 });
  chmodSync(ctx.dataDir, 0o500);
  // Restore the mode here: the cleanup of the folder runs before a later after() hook.
  const result = await grokAdapter.readLimits(ctx).finally(() => chmodSync(ctx.dataDir, 0o700));
  assert.deepEqual(result, failure("error"));
  assert.equal(calls("version"), "");
});

test("a data folder path that is not absolute starts no program", posix, async (t) => {
  const { ctx, calls } = world(t);
  assert.deepEqual(await grokAdapter.readLimits({ ...ctx, dataDir: "relative" }), failure("error"));
  assert.equal(calls("version"), "");
});

test("a second attempt within the hour starts no program, and one hour after the first it starts", posix, async (t) => {
  const { ctx, at, calls, record } = world(t);
  assert.equal((await grokAdapter.readLimits(ctx)).ok, true);
  for (const later of [0, HOUR / 2, HOUR - 1]) {
    assert.deepEqual(await grokAdapter.readLimits(at(NOW + later)), failure("rate"));
  }
  assert.equal(record(), recordOf(NOW));
  assert.equal(calls("version") + calls("usage"), VERSION_CALL + USAGE_CALL);
  assert.equal((await grokAdapter.readLimits(at(NOW + HOUR))).ok, true);
  assert.equal(record(), recordOf(NOW + HOUR));
  assert.equal(calls("usage"), USAGE_CALL.repeat(2));
});

for (const [kind, outcome] of [["a link", "unsafe"], ["a wrong mode", "unsafe"], ["a size over the cap", "too_large"]] as const) {
  test(`a start record with ${kind} gives ${outcome}, starts no program and stays as it is`, posix, async (t) => {
    const { ctx, path, calls, record } = world(t);
    const body = recordOf(NOW - DAY) + (kind === "a size over the cap" ? " ".repeat(128) : "");
    if (kind === "a link") {
      writeFileSync(path("sentinel"), body, { mode: 0o600 });
      symlinkSync(path("sentinel"), path("grok-start.json"));
    } else {
      writeFileSync(path("grok-start.json"), body, { mode: kind === "a wrong mode" ? 0o644 : 0o600 });
    }
    assert.deepEqual(await grokAdapter.readLimits(ctx), failure(outcome));
    assert.equal(record(), body);
    assert.equal(calls("version") + calls("usage"), "");
  });
}

for (const [label, body] of [
  ["text that is not JSON", "{"],
  ["another record version", JSON.stringify({ version: 2, started_at: NOW - DAY })],
  ["a time as text", JSON.stringify({ version: 1, started_at: String(NOW - DAY) })],
  ["a time that is not a whole number", recordOf(NOW - DAY + 0.5)],
  ["a time in the future", recordOf(NOW + 1)],
] as const) {
  test(`a start record with ${label} restarts the hour and starts no program`, posix, async (t) => {
    const { ctx, path, at, calls, record } = world(t);
    writeFileSync(path("grok-start.json"), body, { mode: 0o600 });
    assert.deepEqual(await grokAdapter.readLimits(ctx), failure("rate"));
    assert.equal(record(), recordOf(NOW));
    assert.equal(calls("version") + calls("usage"), "");
    assert.equal((await grokAdapter.readLimits(at(NOW + HOUR))).ok, true);
  });
}

test("after the clock moves back three hours, a start follows one hour later", posix, async (t) => {
  const { ctx, at, calls } = world(t);
  assert.equal((await grokAdapter.readLimits(ctx)).ok, true);
  assert.deepEqual(await grokAdapter.readLimits(at(NOW - 3 * HOUR)), failure("rate"));
  assert.equal((await grokAdapter.readLimits(at(NOW - 2 * HOUR))).ok, true);
  assert.equal(calls("usage"), USAGE_CALL.repeat(2));
});

test("a changed program file has a new key and a new version check", posix, async (t) => {
  const { ctx, at, path, bin, setReplies, calls } = world(t);
  const first = await grokAdapter.holdKey(ctx);
  assert.equal(first.ok, true);
  assert.equal(existsSync(path("grok-start.json")), false);
  assert.equal((await grokAdapter.readLimits(ctx)).ok, true);
  assert.equal(readFileSync(path("grok-version.json"), "utf8"), JSON.stringify(first.ok ? first.value : null));
  assert.equal(statSync(path("grok-version.json")).mode & 0o7777, 0o600);

  setReplies(reply(), "grok 1.9.9\n");
  assert.equal((await grokAdapter.readLimits(at(NOW + HOUR))).ok, true);
  assert.equal(calls("version"), VERSION_CALL);
  utimesSync(bin, new Date(NOW), new Date(NOW - 60_000));
  assert.notDeepEqual(await grokAdapter.holdKey(ctx), first);
  assert.deepEqual(await grokAdapter.readLimits(at(NOW + 2 * HOUR)), failure("old"));
  assert.equal(calls("version"), VERSION_CALL.repeat(2));
  assert.equal(calls("usage"), USAGE_CALL.repeat(2));
});

test("a read reports the key of the program before the hourly rule", posix, async (t) => {
  const { ctx } = world(t);
  const key = await grokAdapter.holdKey(ctx);
  const seen: string[] = [];
  await grokAdapter.readLimits(ctx, (value) => seen.push(value));
  await grokAdapter.readLimits(ctx, (value) => seen.push(value));
  assert.deepEqual(seen, key.ok ? [key.value, key.value] : []);
  assert.equal(seen.length, 2);
});

test("a version cache with a wrong mode starts no program", posix, async (t) => {
  const { ctx, path, calls } = world(t);
  writeFileSync(path("grok-version.json"), '""', { mode: 0o644 });
  assert.deepEqual(await grokAdapter.readLimits(ctx), failure("unsafe"));
  assert.equal(calls("version") + calls("usage"), "");
});

test("a path without a usable program gives missing and saves no start record", posix, async (t) => {
  const { ctx, path } = world(t);
  const noBin = { ...ctx, env: { PATH: ctx.dataDir } };
  assert.deepEqual(await grokAdapter.holdKey(noBin), failure("missing"));
  assert.deepEqual(await grokAdapter.readLimits(noBin), failure("missing"));
  assert.equal(existsSync(path("grok-start.json")), false);
});

test("a refusal or cancellation before lookup stops without access to paths", posix, async (t) => {
  const { ctx, path } = world(t);
  const off: FetchCtx = { ...ctx, mayContinue: () => false, get env() { return assert.fail("reads env after refusal"); } };
  assert.deepEqual(await grokAdapter.holdKey(off), failure("off"));
  assert.deepEqual(await grokAdapter.readLimits(off), failure("off"));
  const cancelled = { ...ctx, signal: AbortSignal.abort(), mayContinue: () => assert.fail("checks switch after cancellation") };
  assert.deepEqual(await grokAdapter.readLimits(cancelled), failure("timeout"));
  assert.equal(existsSync(path("grok-start.json")), false);
});

test("a switch that goes off before the claim saves no start record", posix, async (t) => {
  const { ctx, path, calls } = world(t);
  let on = true;
  assert.deepEqual(await grokAdapter.readLimits({ ...ctx, mayContinue: () => on }, () => { on = false; }), failure("off"));
  assert.equal(existsSync(path("grok-start.json")), false);
  assert.equal(calls("version"), "");
});

for (const [label, marker] of [["the version run", "grok-version-calls"], ["the cache write", "grok-version.json"]] as const) {
  test(`a switch that goes off after ${label} stops the usage start`, posix, async (t) => {
    const { ctx, path, calls } = world(t);
    assert.deepEqual(await grokAdapter.readLimits({ ...ctx, mayContinue: () => !existsSync(path(marker)) }), failure("off"));
    assert.equal(calls("version"), VERSION_CALL);
    assert.equal(calls("usage"), "");
  });
}

test("the hour of the start record is the registry interval", posix, async (t) => {
  const { ctx, at } = world(t);
  const interval = PROVIDERS_REGISTRY.grok.limits.intervalMs;
  assert.equal((await grokAdapter.readLimits(ctx)).ok, true);
  assert.deepEqual(await grokAdapter.readLimits(at(NOW + interval - 1)), failure("rate"));
  assert.equal((await grokAdapter.readLimits(at(NOW + interval))).ok, true);
});

const depsAt = (now: number) => ({ ...defaultDeps(), nowMs: () => now });

// Full refresh passes: the state file and the start record work together.
function passWorld(t: TestContext) {
  const s = world(t);
  const pass = async (now: number) => assert.deepEqual(
    await refresh(s.ctx.dataDir, { homeDir: s.ctx.homeDir, env: s.ctx.env }, depsAt(now)), ok(null));
  const attempt = (now: number) => {
    const state = readLimitsState(s.ctx.dataDir, depsAt(now));
    assert.ok(state.ok, "the state file is readable");
    return state.value.grok;
  };
  return { ...s, pass, attempt };
}

test("after the state file loses the Grok entry, only a pass one hour later starts grok", posix, async (t) => {
  const { ctx, pass, attempt, calls } = passWorld(t);
  // An older release writes the state file without the entry.
  const erase = (now: number) => assert.ok(writeLimitsState(ctx.dataDir, {}, depsAt(now)).ok);
  await pass(NOW);
  for (const now of [NOW + 60_000, NOW + HOUR / 2, NOW + HOUR - 1]) {
    erase(now);
    await pass(now);
    assert.deepEqual(attempt(now), { attempt_at: now, next_at: now + HOUR, outcome: "rate" });
  }
  assert.equal(calls("version") + calls("usage"), VERSION_CALL + USAGE_CALL);
  erase(NOW + HOUR);
  await pass(NOW + HOUR);
  assert.equal(attempt(NOW + HOUR)?.outcome, "ok");
  assert.equal(calls("usage"), USAGE_CALL.repeat(2));
});

test("after the clock moves back three hours, a pass starts grok within two hours and the state stays readable", posix, async (t) => {
  const { ctx, pass, attempt, calls } = passWorld(t);
  await pass(NOW);
  const back = NOW - 3 * HOUR;
  // The saved times are ahead of the clock now, so the first pass must repair the state file.
  assert.deepEqual(readLimitsState(ctx.dataDir, depsAt(back)), { ok: false, error: "shape" });
  const seen: unknown[] = [];
  for (let half = 0; half <= 4; half += 1) {
    const now = back + half * HOUR / 2;
    await pass(now);
    attempt(now);
    seen.push(calls("usage").length / USAGE_CALL.length);
  }
  assert.deepEqual(seen, [1, 1, 1, 1, 2]);
  // The saved limit is also ahead of the clock. It takes new values again when the clock reaches its time.
  await pass(NOW);
  assert.equal(attempt(NOW)?.outcome, "ok");
  assert.equal(calls("usage"), USAGE_CALL.repeat(3));
});

test("a hold after an old version starts no program until the program file changes", posix, async (t) => {
  const { pass, attempt, calls, bin, setReplies } = passWorld(t);
  setReplies(reply(), "grok 1.9.9\n");
  await pass(NOW);
  assert.equal(attempt(NOW)?.outcome, "old");
  setReplies();
  await pass(NOW + HOUR);
  assert.equal(attempt(NOW + HOUR)?.outcome, "old");
  assert.equal(calls("version") + calls("usage"), VERSION_CALL);

  utimesSync(bin, new Date(NOW), new Date(NOW - 60_000));
  await pass(NOW + 1.5 * HOUR);
  assert.equal(attempt(NOW + 1.5 * HOUR)?.outcome, "ok");
  assert.equal(calls("version") + calls("usage"), VERSION_CALL.repeat(2) + USAGE_CALL);
});
