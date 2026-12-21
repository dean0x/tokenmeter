import "./isolate.ts";

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { geminiAdapter } from "../src/gemini-limits.ts";
import { readProviderLimits, writeProviderLimits, type FetchCtx, type ProviderAdapter } from "../src/limits-store.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { AGY_CANARY, AGY_CANARY_REPLY, writeFakeAgy } from "./fixtures/fake-agy.mjs";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();
const posix = { skip: process.platform === "win32" };
const NOW = Date.parse("2026-12-08T13:20:00Z");
const WEEK_RESET = "2026-12-15T13:20:00Z";
const FIVE_RESET = "2026-12-08T18:20:00Z";
const VERSION = "1.5.26";
const bucket = (window = "weekly", reset_time = WEEK_RESET) => ({
  ...AGY_CANARY_REPLY.command.data.groups[0]?.buckets[0], window, reset_time, remaining_fraction: 0.75,
});
const group = (name = "Gemini Models", buckets = [bucket()]) => ({ name, description: AGY_CANARY, buckets });
function reply(groups = [group()]) {
  return { ...AGY_CANARY_REPLY, status: "SUCCESS", command: { name: "usage", data: { description: AGY_CANARY, groups } } };
}

function world(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "tokenmeter-gemini-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const path = (name: string) => join(dataDir, name);
  const bin = writeFakeAgy(path("bin"));
  const ctx: FetchCtx = { dataDir, homeDir: dataDir, env: { PATH: path("bin"), HOME: dataDir }, nowMs: NOW,
    signal: new AbortController().signal, mayContinue: () => true };
  const setReplies = (usage = JSON.stringify(reply()), version = `${VERSION}\n`, exitCode = 0) =>
    writeFileSync(path("agy-replies.json"), JSON.stringify({ usage, version, exitCode, stderr: AGY_CANARY }), { mode: 0o600 });
  setReplies();
  return { ctx, path, bin, setReplies };
}

const point = (pool: string, window: string, reset: string, pct = 25) =>
  ({ pool, window, unit: "percent", pct, resets_at: Date.parse(reset), at: NOW, over: false });
const reading = (...windows: ReturnType<typeof point>[]) => ({ ok: true, value: { plan: "other", windows } });
const failure = (error: string) => ({ ok: false, error });

// TP-12
for (const [label, version, exitCode] of [
  ["below the floor", "1.5.21", 0],
  ["a prerelease at the floor", "1.5.22-beta.1", 0],
  ["no version on the first line", `agy\n${VERSION}`, 0],
  ["two versions on the first line", `1.5.22 ${VERSION}`, 0],
  ["a leading zero", "1.05.22", 0],
  ["a numeric prerelease with a leading zero", "1.5.27-beta.01", 0],
  ["an empty prerelease identifier", "1.5.27-beta..1", 0],
  ["a failed version command", VERSION, 1],
] as const) {
  test(`the version gate returns old for ${label} and does not run usage`, posix, async (t) => {
    const { ctx, path, setReplies } = world(t);
    setReplies(JSON.stringify(reply()), version, exitCode);
    assert.deepEqual(await geminiAdapter.readLimits(ctx), failure("old"));
    assert.equal(existsSync(path("agy-usage-calls")), false);
    assert.equal(existsSync(path("agy-version.json")), false);
  });
}

for (const version of ["1.5.22", `tool 1.5.22+build.01\n${VERSION}\n`]) {
  test(`the version gate accepts ${JSON.stringify(version)}`, posix, async (t) => {
    const { ctx, path, setReplies } = world(t);
    setReplies(JSON.stringify(reply()), version);
    assert.deepEqual(await geminiAdapter.readLimits(ctx), reading(point("gemini", "week", WEEK_RESET)));
    assert.equal(readFileSync(path("agy-version-calls"), "utf8"), '["--version"]\n');
    assert.equal(readFileSync(path("agy-usage-calls"), "utf8"), '["usage","--json"]\n');
  });
}

test("the private version cache accepts only the current binary key", posix, async (t) => {
  const { ctx, path, bin, setReplies } = world(t);
  const adapter: ProviderAdapter = geminiAdapter;
  const cache = path("agy-version.json");
  const key = await adapter.holdKey(ctx);
  assert.equal(key.ok, true);
  assert.equal(existsSync(cache), false);
  assert.equal(existsSync(path("agy-version-calls")), false);

  assert.equal((await adapter.readLimits(ctx)).ok, true);
  assert.equal(statSync(cache).mode & 0o7777, 0o600);
  assert.equal(readFileSync(cache, "utf8"), JSON.stringify(key.ok ? key.value : null));

  setReplies(JSON.stringify(reply()), "1.5.21");
  assert.equal((await adapter.readLimits(ctx)).ok, true);
  assert.equal(readFileSync(path("agy-version-calls"), "utf8"), '["--version"]\n');
  utimesSync(bin, new Date(NOW), new Date(NOW - 60_000));
  assert.deepEqual(await adapter.readLimits(ctx), failure("old"));
  assert.equal(readFileSync(path("agy-usage-calls"), "utf8"), '["usage","--json"]\n'.repeat(2));
});

for (const kind of ["link", "wrong mode", "over cap"] as const) {
  test(`the version gate refuses a cache with ${kind} before any child starts`, posix, async (t) => {
    const { ctx, path } = world(t);
    const key = await geminiAdapter.holdKey(ctx);
    const body = JSON.stringify(key.ok ? key.value : null);
    const cache = path("agy-version.json");
    if (kind === "link") {
      writeFileSync(path("sentinel"), body, { mode: 0o600 });
      symlinkSync(path("sentinel"), cache);
    } else {
      writeFileSync(cache, kind === "over cap" ? body + "x" : body, { mode: kind === "wrong mode" ? 0o644 : 0o600 });
    }
    assert.deepEqual(await geminiAdapter.readLimits(ctx), failure(kind === "over cap" ? "too_large" : "unsafe"));
    assert.equal(existsSync(path("agy-version-calls")), false);
    assert.equal(existsSync(path("agy-usage-calls")), false);
    if (kind === "link") assert.equal(readFileSync(path("sentinel"), "utf8"), body);
  });
}

test("the adapter contract accepts an asynchronous key check", posix, async (t) => {
  const { ctx } = world(t);
  const underlying = await geminiAdapter.holdKey(ctx);
  const adapter: ProviderAdapter = {
    ...geminiAdapter,
    holdKey: async (input) => geminiAdapter.holdKey(input),
  };
  assert.equal(underlying.ok, true);
  assert.deepEqual(await adapter.holdKey(ctx), underlying);
});

test("a refusal or cancellation before lookup stops without access to paths", posix, async (t) => {
  const { ctx } = world(t);
  const off: FetchCtx = { ...ctx, mayContinue: () => false, get env() { return assert.fail("reads env after refusal"); } };
  assert.deepEqual(await geminiAdapter.holdKey(off), failure("off"));
  assert.deepEqual(await geminiAdapter.readLimits(off), failure("off"));
  const cancelled = { ...ctx, signal: AbortSignal.abort(), mayContinue: () => assert.fail("checks switch after cancellation") };
  assert.deepEqual(await geminiAdapter.readLimits(cancelled), failure("timeout"));
});

test("a refusal after the version run stops before cache writes and usage starts", posix, async (t) => {
  const { ctx, path } = world(t);
  assert.deepEqual(await geminiAdapter.readLimits({ ...ctx, mayContinue: () => !existsSync(path("agy-version-calls")) }), failure("off"));
  assert.equal(existsSync(path("agy-version.json")), false);
  assert.equal(existsSync(path("agy-usage-calls")), false);
});

test("a refusal after the cache write stops before usage starts", posix, async (t) => {
  const { ctx, path } = world(t);
  assert.deepEqual(await geminiAdapter.readLimits({ ...ctx, mayContinue: () => !existsSync(path("agy-version.json")) }), failure("off"));
  assert.equal(existsSync(path("agy-usage-calls")), false);
});

test("a path without a usable binary gives missing for both operations", posix, async (t) => {
  const { ctx } = world(t);
  const noBin = { ...ctx, env: { PATH: ctx.dataDir } };
  assert.deepEqual(await geminiAdapter.holdKey(noBin), failure("missing"));
  assert.deepEqual(await geminiAdapter.readLimits(noBin), failure("missing"));
});

// TP-14, TP-17 and TP-56
const good = reply();
const noTokens = good.usage;
for (const [label, text, outcome] of [
  ["an agent turn", JSON.stringify({ ...good, num_turns: 1 }), "shape"],
  ["an agent reply with no usage command", JSON.stringify({ status: "SUCCESS", response: AGY_CANARY }), "shape"],
  ["tokens in a known counter", JSON.stringify({ ...good, usage: { ...noTokens, total_tokens: 1 } }), "shape"],
  ["tokens in an unknown counter", JSON.stringify({ ...good, usage: { ...noTokens, extra_tokens: 1 } }), "shape"],
  ["a missing token record", JSON.stringify({ ...good, usage: undefined }), "shape"],
  ["an invalid envelope", "{", "shape"],
  ["a group list under a proto key", JSON.stringify({ ...good, command: { name: "usage", data: {
    ["__proto__"]: { groups: [group()] },
  } } }), "shape"],
  ["nine groups", JSON.stringify(reply(Array.from({ length: 9 }, () => group()))), "shape"],
  ["nine windows", JSON.stringify(reply([group("Gemini Models", Array.from({ length: 9 }, () => bucket()))])), "shape"],
  ["a repeated pool and window", JSON.stringify(reply([group("Gemini Models", [bucket(), bucket()])])), "shape"],
  ["an unknown window", JSON.stringify(reply([group("Gemini Models", [bucket(AGY_CANARY)])])), "shape"],
  ["a fraction above one", JSON.stringify(reply([group("Gemini Models", [{ ...bucket(), remaining_fraction: 1.01 }])])), "bad_percent"],
  ["a fraction below zero", JSON.stringify(reply([group("Gemini Models", [{ ...bucket(), remaining_fraction: -0.01 }])])), "bad_percent"],
  ["an infinite fraction", JSON.stringify(good).replace('"remaining_fraction":0.75', '"remaining_fraction":1e400'), "bad_percent"],
  ["a reset with a UTC offset", JSON.stringify(reply([group("Gemini Models", [bucket("weekly", "2026-12-15T13:20:00+00:00")])])), "bad_reset"],
  ["a normalized clock time", JSON.stringify(reply([group("Gemini Models", [bucket("weekly", "2026-12-08T24:00:00Z")])])), "bad_reset"],
  ["a five-hour reset one week later", JSON.stringify(reply([group("Gemini Models", [bucket("five_hour")])])), "bad_reset"],
  ["a reset at the sample time", JSON.stringify(reply([group("Gemini Models", [bucket("weekly", "2026-12-08T13:20:00Z")])])), "bad_reset"],
  ["a sign-in status", JSON.stringify({ ...good, status: "NOT_SIGNED_IN" }), "auth"],
  ["a sign-in prompt in the response", JSON.stringify({ status: "ERROR", response: "Please sign in to continue." }), "auth"],
  ["a plain sign-in prompt", "Please sign in to continue.\n", "auth"],
] as const) {
  test(`the adapter gives ${outcome} for ${label}`, posix, async (t) => {
    const { ctx, setReplies } = world(t);
    setReplies(text);
    assert.deepEqual(await geminiAdapter.readLimits(ctx), failure(outcome));
  });
}

test("the captured weekly shape maps to a fixed pool and discards all reply text", posix, async (t) => {
  const { ctx, setReplies, path } = world(t);
  setReplies(JSON.stringify(reply([group("Gemini Models", [{ ...bucket(), remaining_fraction: 1 }])])));
  const result = await geminiAdapter.readLimits(ctx);
  assert.deepEqual(result, reading(point("gemini", "week", WEEK_RESET, 0)));
  assert.ok(result.ok);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  assert.deepEqual(writeProviderLimits(ctx.dataDir, { gemini: { ...result.value, good_at: NOW } }, deps),
    { ok: true, value: { gemini: "ok" } });
  for (const name of ["provider-limits.json", "limits-gemini-2026-12.jsonl", "agy-version.json"]) {
    assert.equal(readFileSync(path(name), "utf8").includes(AGY_CANARY), false);
  }
  const before = readProviderLimits(ctx.dataDir, deps);
  setReplies(JSON.stringify(reply([group(), group("Claude/GPT Models", [bucket("bad-window")])])));
  assert.deepEqual(await geminiAdapter.readLimits(ctx), failure("shape"));
  assert.deepEqual(readProviderLimits(ctx.dataDir, deps), before);
});

test("the two known group names and the two window lengths map without a fixed group count", posix, async (t) => {
  const { ctx, setReplies } = world(t);
  setReplies(JSON.stringify(reply([group(), group("Claude/GPT Models", [bucket("five_hour", FIVE_RESET), bucket("week")])])));
  assert.deepEqual(await geminiAdapter.readLimits(ctx), reading(
    point("gemini", "week", WEEK_RESET), point("claude_gpt", "five_hour", FIVE_RESET), point("claude_gpt", "week", WEEK_RESET),
  ));
});

for (const name of [AGY_CANARY, "a".repeat(65), "Gemini Models\u0000", "__proto__"]) {
  test(`the adapter maps ${JSON.stringify(name)} to other without echoing the name`, posix, async (t) => {
    const { ctx, setReplies } = world(t);
    setReplies(JSON.stringify(reply([group(name)])));
    assert.deepEqual(await geminiAdapter.readLimits(ctx), reading(point("other", "week", WEEK_RESET)));
  });
}

test("the adapter reports a shape failure when no group has a window", posix, async (t) => {
  const { ctx, setReplies } = world(t);
  for (const groups of [[], [group("Gemini Models", [])]]) {
    setReplies(JSON.stringify(reply(groups)));
    assert.deepEqual(await geminiAdapter.readLimits(ctx), failure("shape"));
  }
});
