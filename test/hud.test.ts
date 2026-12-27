import "./isolate.ts";

import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { USAGE_INTERVAL_MS, writeAccountFile } from "../src/account-usage.ts";
import { writeAppServerSetting, writeSwitch } from "../src/config.ts";
import { ACCOUNT_USAGE_VERSION } from "../src/account-usage.ts";
import { SCHEMA_ID, asRow, ok, parseJson } from "../src/core.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { LIMIT_OUTCOMES, type LimitOutcome } from "../src/limits-store.ts";
import { readRefreshState, writeRefreshState, type RefreshOutcome } from "../src/gate.ts";
import { readHud } from "../src/hud.ts";
import type { startRefresh } from "../src/spawn.ts";
import { storeAppServerReading, storeCodexQuota } from "../src/quota.ts";
import { refresh } from "../src/refresh.ts";
import { resolveCodex } from "../src/spawn.ts";
import { grokCanaryReply, writeFakeGrok } from "./fixtures/fake-agy.mjs";
import { writeFakeCodex } from "./fixtures/fake-codex.mjs";
import { installSuiteGuard, makeSandbox, type Sandbox } from "./helpers.ts";
import { observeStarts, probeStarts } from "./spawn-probe.ts";

installSuiteGuard();
const ROOT = resolve(import.meta.dirname, "..");
const BIN = join(ROOT, "bin", "tokenmeter.js");
const NOW = Date.now();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ROLLOUT_RESET = Math.floor((NOW + MINUTE) / 1000);
const POSIX = { skip: process.platform === "win32" };
const EMPTY = { schema: SCHEMA_ID, ok: true, data: { hud: 1, codex: null } };

function preload(source: string): string {
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

const CLOCK = preload(`Date.now = () => ${NOW};`);

// With no config file the Grok switch is on.
function setupGrok(t: TestContext) {
  const box = makeSandbox(t);
  mkdirSync(box.dataDir, { mode: 0o700 });
  return { box, env: { ...box.env, PATH: box.path("bin") } };
}

// Grok is on by default and due at once, so a test that is not about Grok stores it as off.
function setup(t: TestContext) {
  const s = setupGrok(t);
  assert.ok(writeSwitch(s.box.dataDir, "grok_limits", "off").ok);
  return s;
}

function envelope(stdout: string): Record<string, unknown> {
  const parsed = parseJson(stdout);
  const value = parsed.ok ? asRow(parsed.value) : null;
  assert.ok(value !== null, stdout);
  assert.equal(value.schema, SCHEMA_ID);
  assert.equal(value.ok, true, stdout);
  return value;
}

function legacyEnvelope(stdout: string): Record<string, unknown> {
  const value = envelope(stdout);
  const data = asRow(value.data);
  return { ...value, data: { hud: data?.hud, codex: data?.codex } };
}

function runHud(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const child = spawnSync(process.execPath, [CLOCK, BIN, "hud"], { env, encoding: "utf8", timeout: 2_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.equal(child.stderr, "");
  return legacyEnvelope(child.stdout);
}

function deferRefresh(box: Sandbox, outcome: RefreshOutcome, codexFound: boolean, now = NOW): void {
  assert.ok(writeRefreshState(box.dataDir, {
    lastAttemptAt: now, nextRefreshAt: now + MINUTE, nextAppServerAt: now + MINUTE,
    outcome, binKey: null, codexFound,
  }).ok);
}

function storeRollout(box: Sandbox, at: number, reached = false): void {
  assert.ok(storeCodexQuota(box.dataDir, [{
    window: "five_hour", at, usedPercent: 24, resetsAt: at + MINUTE, reached,
  }]).ok);
}

function expectedRollout(at: number, limit_reached = false, resets_at = at + MINUTE) {
  return { schema: SCHEMA_ID, ok: true, data: { hud: 1, codex: {
    at, limit_reached, windows: [{ window_minutes: 300, pct: 24, resets_at, at, source: "rollouts" }],
  } } };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 8_000;
  for (let i = 0; i < 800 && performance.now() < deadline; i += 1) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("The detached refresh did not reach the expected state");
}

function finished(box: Sandbox, outcome: RefreshOutcome): boolean {
  const state = readRefreshState(box.dataDir);
  return state.ok && state.value?.outcome === outcome && !existsSync(join(box.dataDir, "refresh.lock"));
}

const STATE = "limits-state.json";
const GOOD = "provider-limits.json";
const CANARY = "hud-input-canary";
const WEEK_POINT = { pool: "gemini", window: "week", unit: "percent", pct: 100, over: false, at: NOW, resets_at: NOW + DAY };
const FIVE_POINT = { ...WEEK_POINT, window: "five_hour", resets_at: NOW + MINUTE };
const CODEX_EMPTY = { id: "codex", state: "unknown", reason: "missing", last_good_at: null, stale_after_s: 691200, plan: "other", windows: [] };
const GEMINI_EMPTY = { id: "gemini", state: "unknown", reason: "off", last_good_at: null, stale_after_s: 600, plan: "other", windows: [] };
const CURSOR_EMPTY = { ...GEMINI_EMPTY, id: "cursor" };
const KIMI_EMPTY = { ...GEMINI_EMPTY, id: "kimi" };

function geminiFile(box: Sandbox, file: string, gemini: object): string {
  const path = join(box.dataDir, file);
  writeFileSync(path, JSON.stringify({ version: 1, providers: { gemini } }), { mode: 0o600 });
  return path;
}

function readInProcess(env: NodeJS.ProcessEnv, now = NOW) {
  const starts: Parameters<typeof startRefresh>[] = [];
  const launch: typeof startRefresh = (...args) => { starts.push(args); return ok(null); };
  const data = readHud(BIN, launch, { env, deps: { ...defaultDeps(), nowMs: () => now } });
  return { data, starts };
}

test("TP-2 and TP-35: hud shows the off Cursor row and keeps the Codex object byte equal", (t) => {
  const { box, env } = setup(t);
  storeRollout(box, NOW, true);
  const { stdout, starts } = probeStarts(box, "hud", env);
  const data = asRow(envelope(stdout).data);
  const old = expectedRollout(NOW, true).data.codex;
  assert.ok(stdout.includes(`"codex":${JSON.stringify(old)}`));
  assert.deepEqual(data?.providers, [{ ...CODEX_EMPTY, state: "known", reason: null, last_good_at: NOW, windows: [
    { pool: "main", window: "five_hour", window_minutes: 300, unit: "percent", pct: 24, over: false, resets_at: NOW + MINUTE, at: NOW },
  ] }, CURSOR_EMPTY, GEMINI_EMPTY, KIMI_EMPTY]);
  assert.deepEqual(starts, []);
});

test("TP-7 and TP-35: hud shows Gemini with no Codex reading and gives no row to a use-only provider", (t) => {
  const { box, env } = setup(t);
  assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on").ok);
  geminiFile(box, STATE, { attempt_at: NOW, outcome: "ok", next_at: NOW + 5 * MINUTE });
  geminiFile(box, GOOD, { good_at: NOW, plan: CANARY, windows: [{ ...WEEK_POINT, extra: CANARY }] });
  assert.deepEqual(readInProcess(env).data, { hud: 1, codex: null, providers: [
    CODEX_EMPTY,
    CURSOR_EMPTY,
    { ...GEMINI_EMPTY, state: "known", reason: null, last_good_at: NOW, windows: [{ ...WEEK_POINT, window_minutes: 10080 }] },
    KIMI_EMPTY,
  ] });
});

for (const [label, outcome, setting, age, reason] of [
  ["stale", "ok", "on", 10 * MINUTE, "stale"],
  ["failure", "timeout", "on", 0, "timeout"],
  ["off", "ok", "off", 0, "off"],
  ["tool absent", "missing", "on", 0, "missing"],
] as const) {
  test(`TP-7: hud hides all Gemini values when the state is ${label}`, (t) => {
    const { box, env } = setup(t);
    const at = NOW - age;
    assert.ok(writeSwitch(box.dataDir, "gemini_limits", setting).ok);
    geminiFile(box, STATE, { attempt_at: at, outcome, next_at: at + 5 * MINUTE });
    geminiFile(box, GOOD, { good_at: at, windows: [{ ...FIVE_POINT, at }, { ...WEEK_POINT, at }] });
    assert.deepEqual(readInProcess(env).data.providers, [CODEX_EMPTY, CURSOR_EMPTY, { ...GEMINI_EMPTY, reason, last_good_at: at }, KIMI_EMPTY]);
  });
}

test("TP-100: hud omits only the expired window between two resets without a new fetch", (t) => {
  const { box, env } = setup(t);
  assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on").ok);
  geminiFile(box, STATE, { attempt_at: NOW, outcome: "ok", next_at: NOW + 5 * MINUTE });
  geminiFile(box, GOOD, { good_at: NOW, windows: [FIVE_POINT, WEEK_POINT] });
  storeRollout(box, NOW);
  deferRefresh(box, "missing", false, NOW + 2 * MINUTE);
  const before = readInProcess(env);
  const after = readInProcess(env, NOW + 2 * MINUTE);
  const beforeGemini = before.data.providers.find(({ id }) => id === "gemini");
  const afterGemini = after.data.providers.find(({ id }) => id === "gemini");
  assert.deepEqual(beforeGemini?.windows.map(({ window }) => window), ["five_hour", "week"]);
  assert.deepEqual(afterGemini?.windows.map(({ window }) => window), ["week"]);
  assert.equal(afterGemini?.state, "known");
  assert.deepEqual([before.starts, after.starts], [[], []]);
});

test("hud hides values from an invalid pool", (t) => {
  const { box, env } = setup(t);
  assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on").ok);
  geminiFile(box, STATE, { attempt_at: NOW, outcome: "ok", next_at: NOW + 5 * MINUTE });
  geminiFile(box, GOOD, { good_at: NOW, windows: [{ ...WEEK_POINT, pool: CANARY }] });
  assert.deepEqual(readInProcess(env).data.providers.find(({ id }) => id === "gemini"), { ...GEMINI_EMPTY, reason: "shape" });
});

for (const kind of ["symlink", "0644 file"]) {
  test(`repeated HUD calls do not start a refresh when the provider state is a ${kind}`, POSIX, (t) => {
    const { box, env } = setup(t);
    deferRefresh(box, "missing", false);
    assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on").ok);
    const state = geminiFile(box, kind === "symlink" ? `${STATE}.target` : STATE,
      { attempt_at: NOW, outcome: "ok", next_at: NOW + 5 * MINUTE });
    if (kind === "symlink") symlinkSync(state, join(box.dataDir, STATE));
    else chmodSync(state, 0o644);
    const good = geminiFile(box, GOOD, { good_at: NOW, windows: [WEEK_POINT] });
    const before = readFileSync(good, "utf8");
    const calls = [readInProcess(env), readInProcess(env)];
    assert.deepEqual(calls.map(({ starts }) => starts.length), [0, 0]);
    for (const { data } of calls) {
      assert.deepEqual(data.providers.find(({ id }) => id === "gemini"), { ...GEMINI_EMPTY, reason: "unsafe", last_good_at: NOW });
    }
    assert.equal(readFileSync(good, "utf8"), before);
  });
}

test("TP-36 and TP-96: hud requests one detached refresh for a due hold and uses only local limit files", POSIX, async (t) => {
  const { box, env } = setup(t);
  storeRollout(box, NOW);
  assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on").ok);
  geminiFile(box, STATE, { attempt_at: NOW - 30 * MINUTE, outcome: "old", next_at: NOW, hold_until: NOW + DAY - 30 * MINUTE, key: "a".repeat(64) });
  const paths = new Set([box.dataDir, ...[STATE, GOOD, "config.json", "quota-latest.json", "refresh-state.json", "refresh.lock"].map((file) => join(box.dataDir, file))]);
  const outside: unknown[] = [];
  const checked = (path: unknown): void => {
    if (typeof path === "string" && paths.has(path)) return;
    outside.push(path);
    assert.fail("Unexpected HUD file access");
  };
  const { accessSync, openSync, lstatSync, statSync: stat } = fs;
  t.mock.method(fs, "accessSync", (...args: Parameters<typeof accessSync>) => { checked(args[0]); return accessSync(...args); });
  t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => { checked(args[0]); return openSync(...args); });
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstatSync>) => { checked(args[0]); return lstatSync(...args); });
  t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
    if (args[0] !== box.root) checked(args[0]);
    return stat(...args);
  });
  const startsDirectly = (["spawn", "spawnSync", "execFile", "execFileSync"] as const).map((method) =>
    t.mock.method(childProcess, method, () => assert.fail("Unexpected child process")));
  syncBuiltinESMExports();
  try {
    const { data, starts } = readInProcess(env);
    assert.deepEqual(data.codex, expectedRollout(NOW).data.codex);
    assert.deepEqual(starts, [[BIN, box.dataDir, env, true]]);
    assert.deepEqual(startsDirectly.map((start) => start.mock.callCount()), [0, 0, 0, 0]);
    assert.deepEqual(outside, []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  const refreshed = await refresh(box.dataDir, { homeDir: box.home, env, adapters: { gemini: {
    holdKey: () => ok("a".repeat(64)),
    readLimits: async () => assert.fail("the hold key did not change"),
  } } }, { ...defaultDeps(), nowMs: () => NOW });
  assert.ok(refreshed.ok);
  assert.deepEqual(readInProcess(env).starts, []);
});

test("hud starts one refresher but does not create the missing data folder itself", (t) => {
  const box = makeSandbox(t);
  const { stdout, starts } = probeStarts(box, "hud", { ...box.env, PATH: box.path("bin"), NODE_OPTIONS: "--no-warnings" });
  const bin = realpathSync.native(BIN);
  assert.deepEqual(legacyEnvelope(stdout), EMPTY);
  assert.equal(existsSync(box.dataDir), false);
  assert.deepEqual(starts, [
    ["spawn", process.execPath, [bin, "refresh"], dirname(bin), true, "ignore", "",
      ["HOME", "PATH", "TMPDIR", "TOKENMETER_DATA_DIR"]],
  ]);
});

test("hud can start a refresher when several parent folders are missing", POSIX, (t) => {
  const box = makeSandbox(t);
  const env = { ...box.env, PATH: box.path("bin"), TOKENMETER_DATA_DIR: box.path("new", "parent", "data") };
  const { stdout, starts } = probeStarts(box, "hud", env);
  assert.deepEqual(legacyEnvelope(stdout), EMPTY);
  assert.equal(starts.length, 1);
  assert.equal(existsSync(box.path("new")), false);
});

test("repeated HUD calls start no refresher when the data folder has a group-writable parent", POSIX, (t) => {
  const box = makeSandbox(t);
  const parent = box.path("shared");
  mkdirSync(parent);
  chmodSync(parent, 0o770);
  const env = { ...box.env, PATH: box.path("bin"), TOKENMETER_DATA_DIR: join(parent, "data") };
  const first = probeStarts(box, "hud", env);
  const second = probeStarts(box, "hud", env);
  assert.deepEqual(legacyEnvelope(first.stdout), EMPTY);
  assert.deepEqual(legacyEnvelope(second.stdout), EMPTY);
  assert.deepEqual([first.starts.length, second.starts.length], [0, 0]);
  assert.equal(existsSync(env.TOKENMETER_DATA_DIR), false);
});

for (const kind of ["data folder", "nearest existing ancestor"] as const) {
  test(`hud starts no refresher when the ${kind} is read-only`, {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, (t) => {
    const { box, env } = setup(t);
    const path = kind === "data folder" ? box.dataDir : box.path("ancestor");
    if (kind === "nearest existing ancestor") mkdirSync(path, { mode: 0o700 });
    const dataDir = kind === "data folder" ? path : join(path, "missing", "data");
    chmodSync(path, 0o500);
    try {
      const { stdout, starts } = probeStarts(box, "hud", { ...env, TOKENMETER_DATA_DIR: dataDir });
      assert.deepEqual(legacyEnvelope(stdout), EMPTY);
      assert.deepEqual(starts, []);
    } finally {
      chmodSync(path, 0o700);
    }
  });
}

test("hud returns an error envelope when its main function throws", (t) => {
  const box = makeSandbox(t);
  const failHome = preload(`
    import os from 'node:os';
    import { syncBuiltinESMExports } from 'node:module';
    os.homedir = () => { throw new Error('No home folder'); };
    syncBuiltinESMExports();
  `);
  const child = spawnSync(process.execPath, [failHome, BIN, "hud"], { env: box.env, encoding: "utf8", timeout: 2_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.deepEqual(parseJson(child.stdout), { ok: true, value: {
    schema: SCHEMA_ID, ok: false, error: { code: "internal_error", hint: "An internal error occurred." },
  } });
  assert.equal(child.stderr, "");
});

test("hud rejects extra arguments instead of starting a refresh", (t) => {
  const box = makeSandbox(t);
  const child = spawnSync(process.execPath, [BIN, "hud", "--unknown"], {
    env: { ...box.env, PATH: box.path("bin") }, encoding: "utf8", timeout: 2_000,
  });
  assert.equal(child.status, 2);
  const parsed = parseJson(child.stdout);
  assert.ok(parsed.ok);
  assert.equal(asRow(asRow(parsed.value)?.error)?.code, "usage_error");
  assert.equal(existsSync(box.dataDir), false);
});

test("hud --help prints the help instead of the limits", (t) => {
  const box = makeSandbox(t);
  const child = spawnSync(process.execPath, [BIN, "hud", "--help"], {
    env: { ...box.env, PATH: box.path("bin") }, encoding: "utf8", timeout: 2_000,
  });
  assert.equal(child.status, 0);
  assert.match(child.stdout, /^Usage: tokenmeter hud\n/);
  assert.equal(existsSync(box.dataDir), false);
});

test("hud ignores a linked data folder and starts no refresher", POSIX, (t) => {
  const { box, env } = setup(t);
  storeRollout(box, NOW - MINUTE);
  const linked = box.path("linked-data");
  symlinkSync(box.dataDir, linked);
  const { stdout, starts } = probeStarts(box, "hud", { ...env, TOKENMETER_DATA_DIR: linked });
  assert.deepEqual(envelope(stdout), { ...EMPTY, data: { ...EMPTY.data, providers: [] } });
  assert.deepEqual(starts, []);
});

test("hud keeps a nine-minute rollout and drops it at ten minutes when Codex is missing", (t) => {
  const { box, env } = setup(t);
  const boundary = NOW - 10 * MINUTE;
  deferRefresh(box, "missing", false);
  storeRollout(box, boundary);
  assert.deepEqual(runHud(env), EMPTY);
  storeRollout(box, NOW - 9 * MINUTE);
  assert.deepEqual(runHud(env), expectedRollout(NOW - 9 * MINUTE));
});

test("hud drops a ten-minute rollout with the switch off and Codex missing", (t) => {
  const { box, env } = setup(t);
  assert.ok(writeAppServerSetting(box.dataDir, "off").ok);
  deferRefresh(box, "off", false);
  storeRollout(box, NOW - 10 * MINUTE);
  assert.deepEqual(runHud(env), EMPTY);
});

for (const outcome of ["ok", "auth", "old", "shape", "timeout", "error", "off"] as const) {
  test(`hud keeps a ten-minute rollout when Codex is found and the outcome is ${outcome}`, (t) => {
    const { box, env } = setup(t);
    if (outcome === "off") assert.ok(writeAppServerSetting(box.dataDir, "off").ok);
    deferRefresh(box, outcome, true);
    const at = NOW - 10 * MINUTE;
    storeRollout(box, at);
    assert.deepEqual(runHud(env), expectedRollout(at));
    assert.equal(existsSync(join(box.dataDir, "refresh.lock")), false);
  });
}

for (const [age, starts] of [[MINUTE, 1], [0, 0]] as const) {
  test(`hud starts ${starts} refresh when usage is due and limits are ${age === 0 ? "fresh" : "due"}`, POSIX, (t) => {
    const { box, env } = setup(t);
    assert.ok(writeAccountFile(box.dataDir, {
      version: ACCOUNT_USAGE_VERSION, fetched_at: null, attempt_at: NOW - USAGE_INTERVAL_MS,
      attempt: "error", bin_key: null, rows: [],
    }).ok);
    assert.ok(storeAppServerReading(box.dataDir, [{
      window: "week", at: NOW - age, usedPercent: 82, resetsAt: NOW + DAY, reached: false,
    }]).ok);
    const observed = observeStarts(box, "hud", (observer) =>
      spawnSync(process.execPath, [observer, CLOCK, BIN, "hud"], { env, encoding: "utf8", timeout: 2_000 }));
    assert.ifError(observed.result.error);
    assert.equal(observed.result.status, 0, observed.result.stderr);
    assert.equal(observed.starts.length, starts);
  });
}

test("hud omits a window older than eight days and keeps a reached flag from the rollouts", (t) => {
  const { box, env } = setup(t);
  const old = NOW - 8 * DAY - 1;
  assert.ok(storeAppServerReading(box.dataDir, [{
    window: "week", at: old, usedPercent: 82, resetsAt: old + DAY, reached: false,
  }]).ok);
  storeRollout(box, NOW, true);
  assert.deepEqual(runHud(env), expectedRollout(NOW, true));
});

test("hud keeps both sources in window order and uses only the newest time for the reached flag", (t) => {
  const { box, env } = setup(t);
  storeRollout(box, NOW - MINUTE, true);
  const base = { window: "week", at: NOW, usedPercent: 82, resetsAt: NOW + DAY } as const;
  const windows = [
    { window_minutes: 300, pct: 24, resets_at: NOW, at: NOW - MINUTE, source: "rollouts" },
    { window_minutes: 10080, pct: 82, resets_at: NOW + DAY, at: NOW, source: "appserver" },
  ];
  for (const reached of [false, true]) {
    assert.ok(storeAppServerReading(box.dataDir, [{ ...base, reached }]).ok);
    const { stdout } = probeStarts(box, "hud", env);
    const codex = { at: NOW, limit_reached: reached, windows };
    assert.ok(stdout.includes(`"codex":${JSON.stringify(codex)}`));
    const data = asRow(envelope(stdout).data);
    assert.deepEqual(data?.providers, [{ ...CODEX_EMPTY, state: "known", reason: null, last_good_at: NOW, windows: [
      { pool: "main", window: "week", window_minutes: 10080, unit: "percent", pct: 82, over: false, resets_at: NOW + DAY, at: NOW },
    ] }, CURSOR_EMPTY, GEMINI_EMPTY, KIMI_EMPTY]);
  }
});

function writeRollout(box: Sandbox): void {
  const day = new Date(NOW).toISOString().slice(0, 10).split("-");
  const sessions = join(box.home, ".codex", "sessions", ...day);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "rollout-test.jsonl"), JSON.stringify({
    timestamp: new Date(NOW).toISOString(), type: "event_msg",
    payload: { type: "token_count", rate_limits: { primary: {
      used_percent: 24, window_minutes: 300, resets_at: ROLLOUT_RESET,
    } } },
  }) + "\n");
}

test("the first detached refresh creates a private data folder and stores the rollout reading", POSIX, async (t) => {
  const box = makeSandbox(t);
  const env = { ...box.env, PATH: box.path("bin") };
  writeRollout(box);
  assert.deepEqual(runHud(env), EMPTY);
  await waitFor(() => finished(box, "missing"));
  assert.equal(statSync(box.dataDir).mode & 0o777, 0o700);
  assert.deepEqual(runHud(env), expectedRollout(NOW, false, ROLLOUT_RESET * 1000));
});

test("hud returns stored data and refreshes rollouts without starting Codex when the switch is off", POSIX, async (t) => {
  const { box, env } = setup(t);
  const fake = writeFakeCodex(env.PATH, "rpc");
  assert.equal(resolveCodexPath(env), fake);
  assert.ok(writeAppServerSetting(box.dataDir, "off").ok);
  writeRollout(box);
  assert.deepEqual(runHud(env), EMPTY);
  await waitFor(() => finished(box, "off"));
  assert.equal(existsSync(join(box.dataDir, "version-calls")), false);
  assert.deepEqual(runHud(env), expectedRollout(NOW, false, ROLLOUT_RESET * 1000));
});

function resolveCodexPath(env: NodeJS.ProcessEnv): string | null {
  const binary = resolveCodex(env);
  return binary.ok ? binary.value.path : null;
}

test("hud closes stdout within 300 ms with stdin open and a detached refresh still active", POSIX, async (t) => {
  const { box, env } = setup(t);
  const fake = writeFakeCodex(env.PATH, "rpc");
  assert.equal(resolveCodexPath(env), fake);
  writeFileSync(join(box.dataDir, "rpc-replies.json"), JSON.stringify({
    initialize: [JSON.stringify({ id: 1, result: {} })], limits: [],
  }));
  const start = performance.now();
  const child = spawn(process.execPath, [BIN, "hud"], { env, stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(2_000) });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (bytes: Buffer) => { stdout += bytes.toString("utf8", 0, 4_097 - stdout.length); });
  child.stderr.on("data", (bytes: Buffer) => { stderr += bytes.toString("utf8", 0, 4_097 - stderr.length); });
  const [code, signal] = await once(child, "close");
  const elapsed = performance.now() - start;
  try {
    assert.deepEqual({ code, signal, stderr }, { code: 0, signal: null, stderr: "" });
    assert.ok(elapsed < 300, `HUD stdout took ${elapsed.toFixed(0)} ms to close`);
    assert.ok(Buffer.byteLength(stdout) < 8_192);
    assert.deepEqual(legacyEnvelope(stdout), EMPTY);
    await waitFor(() => existsSync(join(box.dataDir, "rpc-pid")));
    assert.equal(existsSync(join(box.dataDir, "refresh.lock")), true);
  } finally {
    if (existsSync(join(box.dataDir, "refresh.lock"))) await waitFor(() => finished(box, "timeout"));
  }
});

test("doctor, status and hud emit envelopes from the installed tarball", POSIX, (t) => {
  const { box } = setup(t);
  // This fixture is already due on the wall clock. Use its own clock for the packed binary.
  const packedNow = NOW - 2 * MINUTE;
  const packedClock = preload(`Date.now = () => ${packedNow};`);
  deferRefresh(box, "missing", false, packedNow);
  const env = { ...box.env, npm_config_cache: box.path("npm-cache"), npm_config_offline: "true" };
  const npm = (args: string[], cwd: string): void => {
    const result = spawnSync("npm", args, { cwd, env, encoding: "utf8", timeout: 8_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  npm(["pack", "--ignore-scripts", "--pack-destination", box.tmp], ROOT);
  const archives = readdirSync(box.tmp).filter((name) => name.endsWith(".tgz"));
  const archive = archives[0];
  assert.ok(archives.length === 1 && archive !== undefined);
  const install = box.path("install");
  mkdirSync(install);
  npm(["install", "--prefix", install, "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", join(box.tmp, archive)], install);
  const bin = join(install, "node_modules", ".bin", "tokenmeter");
  const expected = [
    ["doctor", 0, true, undefined],
    ["status", 1, false, "not_collected"],
    ["hud", 0, true, undefined],
  ] as const;
  for (const [command, code, okValue, errorCode] of expected) {
    const { result: child, starts } = observeStarts(box, command, (observer) =>
      spawnSync(process.execPath, [observer, packedClock, bin, command], {
        cwd: install, env: { ...box.env, PATH: box.path("bin") }, encoding: "utf8", timeout: 2_000,
      }));
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.stderr, "");
    const parsed = parseJson(child.stdout);
    assert.ok(parsed.ok, child.stdout);
    const value = asRow(parsed.value);
    assert.deepEqual(
      [child.status, value?.schema, value?.ok, asRow(value?.error)?.code],
      [code, SCHEMA_ID, okValue, errorCode],
      command,
    );
    if (command === "hud") {
      assert.deepEqual(value, { ...EMPTY, data: { ...EMPTY.data, providers: [CODEX_EMPTY, CURSOR_EMPTY, GEMINI_EMPTY, KIMI_EMPTY] } });
      assert.equal(starts.length, 0, "The installed HUD must not start a refresher");
    }
  }
});

const HOUR = 60 * MINUTE;
const GROK_POINT = { pool: "main", window: "month", unit: "percent", pct: 40, over: false, at: NOW, resets_at: NOW + DAY };
const OTHER_ROWS = [CODEX_EMPTY, CURSOR_EMPTY, GEMINI_EMPTY, KIMI_EMPTY];

function grokFile(box: Sandbox, file: string, grok: object): void {
  writeFileSync(join(box.dataDir, file), JSON.stringify({ version: 1, providers: { grok } }), { mode: 0o600 });
}

// Saves one attempt and the good reading of an attempt at `goodAt`.
function saveGrok(box: Sandbox, outcome: LimitOutcome, at = NOW, goodAt = at): void {
  grokFile(box, STATE, { attempt_at: at, outcome, next_at: at + HOUR });
  grokFile(box, GOOD, { good_at: goodAt, windows: [{ ...GROK_POINT, at: goodAt }] });
}

function grokRow(env: NodeJS.ProcessEnv, now = NOW) {
  return readInProcess(env, now).data.providers.find(({ id }) => id === "grok");
}

for (const [period, window] of [["monthly", "month"], ["weekly", "week"]] as const) {
  test(`hud shows the Grok ${window} limit after a refresh with no config file`, POSIX, async (t) => {
    const { box, env } = setupGrok(t);
    writeFakeGrok(box.path("grok-bin"), box.dataDir);
    const resetsAt = new Date(NOW + DAY);
    resetsAt.setUTCMilliseconds(0);
    const usage = JSON.stringify({ ...grokCanaryReply(NOW), period, resetsAt: resetsAt.toISOString().replace(".000Z", "Z") });
    writeFileSync(join(box.dataDir, "grok-replies.json"),
      JSON.stringify({ usage, version: "grok 2.0.25\n", exitCode: 0, stderr: "" }), { mode: 0o600 });
    const refreshed = await refresh(box.dataDir, { homeDir: box.home, env: { ...env, PATH: box.path("grok-bin") } },
      { ...defaultDeps(), nowMs: () => NOW });
    assert.ok(refreshed.ok);
    assert.partialDeepStrictEqual(grokRow(env), {
      id: "grok", state: "known", reason: null, last_good_at: NOW, stale_after_s: 7200, plan: "other",
      windows: [{ pool: "main", window, unit: "percent", pct: 41.09589041095891, resets_at: resetsAt.getTime(), at: NOW }],
    });
  });
}

test("with a saved Grok off, hud has no Grok row for a saved reading", (t) => {
  const { box, env } = setupGrok(t);
  saveGrok(box, "ok");
  assert.equal(grokRow(env)?.state, "known");
  assert.ok(writeSwitch(box.dataDir, "grok_limits", "off").ok);
  assert.deepEqual(readInProcess(env).data.providers, OTHER_ROWS);
});

test("hud has no Grok row before the first attempt", (t) => {
  const { env } = setupGrok(t);
  assert.deepEqual(readInProcess(env).data.providers, OTHER_ROWS);
});

// The Codex reading is fresh, so only Grok can be due.
for (const [label, count, arrange] of [
  ["with no config file and no attempt", 1, () => {}],
  ["after an attempt less than one hour ago", 0, (box: Sandbox) => saveGrok(box, "ok", NOW - HOUR + MINUTE)],
  ["with a saved Grok off", 0, (box: Sandbox) => assert.ok(writeSwitch(box.dataDir, "grok_limits", "off").ok)],
] as const) {
  test(`hud starts ${count} refresh for Grok alone ${label}`, (t) => {
    const { box, env } = setupGrok(t);
    storeRollout(box, NOW);
    arrange(box);
    assert.deepEqual(readInProcess(env).starts, count === 0 ? [] : [[BIN, box.dataDir, env, true]]);
  });
}

for (const outcome of LIMIT_OUTCOMES.filter((value) => value !== "ok")) {
  test(`hud has no Grok row after the outcome ${outcome}`, (t) => {
    const { box, env } = setupGrok(t);
    saveGrok(box, outcome);
    assert.deepEqual(readInProcess(env).data.providers, OTHER_ROWS);
  });
}

for (const [label, spoil] of [
  ["a stale value", (box: Sandbox) => saveGrok(box, "ok", NOW - 2 * HOUR)],
  ["a damaged state file", (box: Sandbox) => writeFileSync(join(box.dataDir, STATE), "{", { mode: 0o600 })],
  ["a damaged good file", (box: Sandbox) => writeFileSync(join(box.dataDir, GOOD), "{", { mode: 0o600 })],
  ["a state file with a wrong mode", (box: Sandbox) => chmodSync(join(box.dataDir, STATE), 0o644)],
] as const) {
  test(`hud has no Grok row with ${label}`, POSIX, (t) => {
    const { box, env } = setupGrok(t);
    saveGrok(box, "ok");
    spoil(box);
    assert.equal(grokRow(env), undefined);
  });
}

test("a failed call or a removed program takes the Grok row away, and the next good call brings it back", (t) => {
  const { box, env } = setupGrok(t);
  saveGrok(box, "ok");
  const seen = [grokRow(env)?.state];
  for (const [index, outcome] of (["error", "missing", "ok"] as const).entries()) {
    const at = NOW + (index + 1) * HOUR;
    saveGrok(box, outcome, at, outcome === "ok" ? at : NOW);
    seen.push(grokRow(env, at)?.state);
  }
  assert.deepEqual(seen, ["known", undefined, undefined, "known"]);
});
