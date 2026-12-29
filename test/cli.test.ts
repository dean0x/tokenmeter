import "./isolate.ts";

// Tests for the commands (plan 3.5, 3.6, 3.10). TP-1 (the status side), TP-14,
// TP-17 (flags and the data folder) and TP-18 (the error and empty states). The
// estimate log and the self-check in collect: TP-19 to TP-22, TP-27 to TP-29,
// TP-44, TP-47, TP-48, TP-67 and TP-69.
//
// Most tests call runCli in this process, with a fixed clock, a sandbox for the
// data folder and the source roots, and fake streams. The bin tests start a
// child process with the sandbox env and the real clock, so the data they make
// is relative to the real now. No test reads or writes the real home.

import { test, type TestContext } from "node:test";
import * as zlib from "node:zlib";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, relative } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { ACCOUNT_DAY_TOKENS_MAX, ACCOUNT_KEEP_DAYS, ACCOUNT_MAX_AGE_MS, ACCOUNT_READ_CAP_BYTES, ACCOUNT_USAGE_FILE, ACCOUNT_USAGE_VERSION } from "../src/account-usage.ts";
import type { AccountFile, AccountRow } from "../src/account-usage.ts";
import { DAYS_HORIZON_DAYS, DAYS_MAX_MODELS, LOCK_STALE_MS, MADE_TASKS_FILE, MAX_ENTRIES_PER_FOLDER, PROVIDERS_REGISTRY, ROUTE_MAX_MODELS_PER_MONTH, SCHEMA_ID, STATUS_OUTPUT_MAX_BYTES, SYNC_MAX_BYTES, SYNC_MAX_OPEN_ITEMS, TASK_HISTORY_MAX, TASK_HISTORY_TOTAL_MAX, asRow, errorRecord, folderKey } from "../src/core.ts";
import { loadBucketRows } from "../src/analysis.ts";
import { type CliIo, parseArgs, runCli } from "../src/cli.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { DEFAULT_APP_SERVER } from "../src/config.ts";
import { DayRows, cutoffDateOf, localDateOf, shiftDate } from "../src/days.ts";
import { ESTIMATE_LOG_CAP_BYTES, logLineText } from "../src/estimate-log.ts";
import { ESTIMATOR_VERSION, type EstimateLogLine, type RangedLogLine } from "../src/estimator.ts";
import { type FsDeps, acquireLock, defaultDeps, prepareDataDir, releaseLock } from "../src/fsafe.ts";
import type { Zone } from "../src/periods.ts";
import {
  QUOTA_LATEST_FILE,
  QUOTA_MONTH_CAP_BYTES,
  type QuotaReading,
  type StatuslineQuota,
  readQuotaSamples,
  recordStatuslineQuota,
  storeAppServerReading,
} from "../src/quota.ts";
import { writeProviderLimits } from "../src/limits-store.ts";
import { refresh } from "../src/refresh.ts";
import { loadMadeRecords, madeTasksText } from "../src/made-tasks.ts";
import { FILE_CAPS, LEDGER_FILE, bucketKey, fileKeyOf, horizonStartMs, loadDayRows, slotOf } from "../src/store.ts";
import { TASK_ARCHIVE_FILE, TASK_HISTORY_FILE, TASK_WINDOWS_FILE, loadTaskHistory } from "../src/tasks.ts";
import { RECORD_DEADLINE_MS, type RecordIo, runRecord } from "../src/record.ts";
import type { LimitJson, RollingJson } from "../src/rolling.ts";
import { DEVIN_NOTE, type PeriodsJson } from "../src/rollup.ts";
import { shortIdOf } from "../src/sessions.ts";
import { STATUS_FILE, readSnapshot, type PeriodTotalJson, type PricesJson, type StatusData, type StatusOutputData } from "../src/status.ts";
import { NO_DATA_LINE, renderStatusline, runStatusline } from "../src/statusline.ts";
import { type Sandbox, assertGuarded, installSuiteGuard, makeSandbox, refusedHistories, runGuardedBin } from "./helpers.ts";
import { TIMING_RUNS, judgeTiming, measurePaired, writeBaselineScript } from "./timing.ts";
import { grokCanaryReply, writeFakeGrok } from "./fixtures/fake-agy.mjs";

installSuiteGuard();

const NOW = Date.parse("2026-11-03T12:00:00Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MIB = 1024 * 1024;
const FIXTURES = join(import.meta.dirname, "fixtures");
const BIN = join(import.meta.dirname, "..", "bin", "tokenmeter.js");
const CANARY = "CANARY-7f3e";
const UTC: Zone = { offsetMs: () => 0 };
const DEPS: FsDeps = { ...defaultDeps(), nowMs: () => NOW };

const FIVE_RESET = NOW + 2 * HOUR_MS;
const WEEK_RESET = NOW + 3 * DAY_MS;
// The Codex week reset in the codex-basic fixture, and its 5 hour reset that is
// already over at NOW.
const CODEX_WEEK_RESET = Date.parse("2026-11-07T00:00:00Z");
const CODEX_WEEK_AT = Date.parse("2026-11-03T08:05:00Z");
const CODEX_WEEK_PCT = 42;

// Weighted tokens at the Sonnet 5.5 and Opus 4.5 rates.
const SONNET_ALPHA_WEIGHTED = 320;
const OPUS_BETA_WEIGHTED = 2515;
const CLAUDE_FIXTURE_WEIGHTED = SONNET_ALPHA_WEIGHTED + OPUS_BETA_WEIGHTED;
// The same two tasks in raw tokens: the five columns added with no weight.
// Alpha: 100 + 200 + 0 + 300 + 55. Beta: 12 + 520 + 600 + 50 + 29.
const SONNET_ALPHA_RAW = 655;
const OPUS_BETA_RAW = 1211;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Envelope {
  readonly schema: string;
  readonly ok: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly data: any;
  readonly error: { readonly code: string; readonly hint: string };
}

interface TextRun {
  readonly code: number;
  readonly text: string;
  readonly stderr: string;
}

interface Run extends TextRun {
  readonly env: Envelope;
}

function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  assert.ok(value !== undefined, `no element at ${index}`);
  return value;
}

// help.test.ts checks which fault gives which hint.
function assertUsageError({ env }: Run, message: string): void {
  const { hint } = errorRecord("usage_error");
  const expected = env.error.hint === hint ? hint : `${hint} Run tokenmeter --help.`;
  assert.deepEqual(env, { schema: SCHEMA_ID, ok: false, error: { code: "usage_error", hint: expected } }, message);
}

interface World {
  readonly sb: Sandbox;
  readonly claude: string;
  readonly codex: string;
}

function makeWorld(t: TestContext): World {
  const sb = makeSandbox(t);
  const claude = sb.path("src-claude");
  const codex = sb.path("src-codex");
  mkdirSync(claude);
  mkdirSync(codex);
  return { sb, claude, codex };
}

interface CliOptions {
  readonly stdin?: string;
  readonly io?: Partial<CliIo>;
  readonly runCli?: typeof runCli;
}

async function cliText(sb: Sandbox, args: readonly string[], options: CliOptions = {}): Promise<TextRun> {
  const out: string[] = [];
  const errs: string[] = [];
  const io: CliIo = {
    stdin: Readable.from(options.stdin === undefined ? [] : [Buffer.from(options.stdin, "utf8")]),
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => errs.push(text) },
    env: sb.env,
    platform: "linux",
    homeDir: sb.home,
    deps: DEPS,
    zone: UTC,
    budget: DEFAULT_BUDGET,
    ...options.io,
  };
  const code = await (options.runCli ?? runCli)(args, io);
  return { code, text: out.join(""), stderr: errs.join("") };
}

async function cli(w: World, args: readonly string[], options?: CliOptions): Promise<Run> {
  const run = await cliText(w.sb, args, options);
  return { ...run, env: JSON.parse(run.text) as Envelope };
}

const KIMI_SWITCH = PROVIDERS_REGISTRY.kimi.limits.switchKey;
const KIMI_CONFIG_OFF = { [KIMI_SWITCH]: "off" } as const;
const KIMI_DOCTOR_OFF = { switch: "off", last_attempt_at: null, outcome: null, state: "unknown" } as const;
const GROK_SWITCH = PROVIDERS_REGISTRY.grok.limits.switchKey;
// Grok is on when a valid config, or no config, has no key for it.
const GROK_CONFIG_ON = { [GROK_SWITCH]: "on" } as const;
const GROK_CONFIG_OFF = { [GROK_SWITCH]: "off" } as const;
const GROK_DOCTOR_NEW = { switch: "on", last_attempt_at: null, outcome: null, state: "unknown" } as const;

test("config reports all defaults without creation of a data folder", async (t) => {
  const w = makeWorld(t);
  const run = await cli(w, ["config"]);
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data, { app_server: DEFAULT_APP_SERVER, gemini_limits: "off", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on" });
  assert.equal(existsSync(w.sb.dataDir), false);
});

test("config writes to the selected folder, reports it, and reads the saved value", async (t) => {
  const w = makeWorld(t);
  const dataDir = w.sb.path("selected-data");
  for (const app_server of ["off", "on"]) {
    const set = await cli(w, ["config", "app_server", app_server, "--data-dir", dataDir]);
    assert.equal(set.code, 0, set.text);
    assert.deepEqual(set.env.data, { app_server, data_dir: dataDir });
    const read = await cli(w, ["config", "--data-dir", dataDir]);
    assert.deepEqual(read.env.data, { app_server, gemini_limits: "off", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on" });
  }
  assert.equal(existsSync(w.sb.dataDir), false);
});

test("config saves and reports each Kimi switch value", async (t) => {
  const w = makeWorld(t);
  for (const setting of ["on", "off"]) {
    const set = await cli(w, ["config", KIMI_SWITCH, setting]);
    assert.equal(set.code, 0, set.text);
    assert.deepEqual(set.env.data, { [KIMI_SWITCH]: setting, data_dir: w.sb.dataDir });
    const saved = JSON.parse(readFileSync(join(w.sb.dataDir, "config.json"), "utf8"));
    assert.deepEqual(saved, { version: 1, app_server: "on", [KIMI_SWITCH]: setting, gemini_limits: "off", ...GROK_CONFIG_ON, repo_tags: "on" });
    const read = await cli(w, ["config"]);
    assert.equal(read.code, 0, read.text);
    assert.deepEqual(read.env.data, { app_server: "on", [KIMI_SWITCH]: setting, gemini_limits: "off", ...GROK_CONFIG_ON, repo_tags: "on" });
  }
});

test("a Gemini write to a missing config keeps app_server on", async (t) => {
  const w = makeWorld(t);
  const set = await cli(w, ["config", "gemini_limits", "on"]);
  assert.equal(set.code, 0, set.text);
  assert.deepEqual(set.env.data, { gemini_limits: "on", data_dir: w.sb.dataDir });
  assert.deepEqual(JSON.parse(readFileSync(join(w.sb.dataDir, "config.json"), "utf8")), {
    version: 1, app_server: "on", gemini_limits: "on", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on",
  });
});

test("a Gemini write keeps app_server off in an old config", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  const path = join(w.sb.dataDir, "config.json");
  writeFileSync(path, '{"version":1,"app_server":"off"}', { mode: 0o600 });
  const set = await cli(w, ["config", "gemini_limits", "on"]);
  assert.equal(set.code, 0, set.text);
  assert.deepEqual((await cli(w, ["config"])).env.data, { app_server: "off", gemini_limits: "on", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on" });
});

test("config reports Gemini off when an old writer omits its key", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  writeFileSync(join(w.sb.dataDir, "config.json"), '{"version":1,"app_server":"on"}', { mode: 0o600 });
  assert.deepEqual((await cli(w, ["config"])).env.data, { app_server: "on", gemini_limits: "off", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on" });
});

test("a valid config without app_server keeps it off", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  writeFileSync(join(w.sb.dataDir, "config.json"), '{"version":1,"gemini_limits":"on"}', { mode: 0o600 });
  assert.deepEqual((await cli(w, ["config"])).env.data, { app_server: "off", gemini_limits: "on", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on" });
});

test("config sets repo_tags and keeps it off after another switch changes", async (t) => {
  const w = makeWorld(t);
  const off = await cli(w, ["config", "repo_tags", "off"]);
  assert.equal(off.code, 0, off.text);
  assert.deepEqual(off.env.data, { repo_tags: "off", data_dir: w.sb.dataDir });
  assert.equal((await cli(w, ["config", "app_server", "off"])).code, 0);
  assert.equal((await cli(w, ["config"])).env.data.repo_tags, "off");
  assert.equal((await cli(w, ["config", "repo_tags", "on"])).code, 0);
  assert.equal((await cli(w, ["config"])).env.data.repo_tags, "on");
});

test("a write over a damaged config does not enable repo tags", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  writeFileSync(join(w.sb.dataDir, "config.json"), "{", { mode: 0o600 });
  assert.equal((await cli(w, ["config", "app_server", "on"])).code, 0);
  assert.equal((await cli(w, ["config"])).env.data.repo_tags, "off");
});

test("config rejects invalid keys and values without creation of a data folder", async (t) => {
  const w = makeWorld(t);
  const inputs = [
    ["other", "off"], ["app_server"],
    ["app_server", "true"], ["gemini_limits", "enabled"], ["app_server", "off", "on"],
  ];
  for (const args of inputs) {
    const run = await cli(w, ["config", ...args]);
    assert.equal(run.code, 2, run.text);
    assert.equal(run.env.error?.code, "usage_error", run.text);
  }
  assert.equal(existsSync(w.sb.dataDir), false);
});

test("config rejects a held write lock but still reads all saved switches", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  const path = join(w.sb.dataDir, "config.json");
  const text = '{"version":1,"app_server":"off","gemini_limits":"on"}';
  writeFileSync(path, text, { mode: 0o600 });
  const lock = acquireLock(join(w.sb.dataDir, "config.lock"), DEPS);
  assert.ok(lock.ok);
  t.after(() => { releaseLock(lock.value, DEPS); });
  const set = await cli(w, ["config", "app_server", "on"]);
  assert.equal(set.code, 1, set.text);
  assert.deepEqual(set.env, { schema: SCHEMA_ID, ok: false, error: errorRecord("lock_held") });
  assert.equal(readFileSync(path, "utf8"), text);
  assert.deepEqual((await cli(w, ["config"])).env.data, { app_server: "off", gemini_limits: "on", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on" });
});

test("config reports all switches off for an invalid version or setting", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  const path = join(w.sb.dataDir, "config.json");
  for (const text of [
    '{"version":2,"app_server":"on","gemini_limits":"on"}',
    '{"version":1,"app_server":true,"gemini_limits":"on"}',
    '{"version":1,"app_server":"on","gemini_limits":true}',
    '{"version":1,"app_server":"on","repo_tags":true}',
  ]) {
    writeFileSync(path, text, { mode: 0o600 });
    assert.deepEqual((await cli(w, ["config"])).env.data, { app_server: "off", gemini_limits: "off", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_OFF, repo_tags: "off" });
  }
});

test("config reports off for a damaged, group-readable, or linked file", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  const config = join(w.sb.dataDir, "config.json");
  writeFileSync(config, "{", { mode: 0o600 });
  const expectOff = async () => {
    const run = await cli(w, ["config"]);
    assert.equal(run.code, 0, run.text);
    assert.deepEqual(run.env.data, { app_server: "off", gemini_limits: "off", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_OFF, repo_tags: "off" });
  };
  await expectOff();
  writeFileSync(config, '{"version":1,"app_server":"on"}');
  chmodSync(config, 0o640);
  await expectOff();
  if (process.platform !== "win32") {
    const other = w.sb.path("other-config.json");
    writeFileSync(other, '{"version":1,"app_server":"on"}', { mode: 0o600 });
    fs.unlinkSync(config);
    symlinkSync(other, config);
    await expectOff();
  }
});

test("TP-48: app_server off with no Grok key gives Grok on, and another write keeps a saved Grok off", async (t) => {
  const w = makeWorld(t);
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  writeFileSync(join(w.sb.dataDir, "config.json"), '{"version":1,"app_server":"off"}', { mode: 0o600 });
  const saved = { app_server: "off", gemini_limits: "off", ...KIMI_CONFIG_OFF, repo_tags: "on" };
  assert.deepEqual((await cli(w, ["config"])).env.data, { ...saved, ...GROK_CONFIG_ON });
  assert.equal((await cli(w, ["config", GROK_SWITCH, "off"])).code, 0);
  assert.equal((await cli(w, ["config", "gemini_limits", "on"])).code, 0);
  assert.deepEqual((await cli(w, ["config"])).env.data, { ...saved, gemini_limits: "on", ...GROK_CONFIG_OFF });
});

function collectArgs(w: World): string[] {
  return ["collect", "--claude-root", w.claude, "--codex-root", w.codex];
}

async function collectOk(w: World, options: CliOptions = {}): Promise<Envelope> {
  const run = await cli(w, collectArgs(w), options);
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.ok, true);
  return run.env;
}

async function dataOf(w: World, command: string, options: CliOptions = {}): Promise<Envelope["data"]> {
  const run = await cli(w, [command], options);
  assert.equal(run.code, 0, run.text);
  return run.env.data;
}

// The self_check of a log that was read, with `n` scored tasks and no number to show,
// and no line of any stage. The keys are in the order of the output.
function unscored(n: number | null, stages: object | null = {}): object {
  return { n, hit_rate: null, error_factor: null, bias: null, band_low: null, band_high: null, width: null, useful_rate: null, under_floor: n === null ? null : 0, stages, projects: n === null ? null : {} };
}

// The queue of a status with no open item. The keys are in the order of the output.
const ZERO_QUEUE = { count: 0, expected_pct: 0, low_pct: 0, high_pct: 0, likely_low_pct: 0, likely_high_pct: 0, spent_pct: 0 };

function failureOf(run: Run): string {
  assert.equal(run.env.ok, false, run.text);
  assert.equal(run.env.schema, SCHEMA_ID);
  return run.env.error.code;
}

function put(path: string, text: string | Buffer, mtimeMs: number = NOW - HOUR_MS): void {
  assertGuarded(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

function claudeFile(w: World, name: string): string {
  return join(w.claude, "-work-proj", `${name}.jsonl`);
}

function codexFile(w: World, name: string): string {
  return join(w.codex, "2026", "11", "03", `rollout-${name}.jsonl`);
}

function seedClaude(w: World): void {
  put(claudeFile(w, "sess-a"), fixtureText("claude-basic.jsonl"));
}

function seedFixtures(w: World): void {
  seedClaude(w);
  put(codexFile(w, "a-parent"), fixtureText("codex-basic.jsonl"), NOW - 5 * MINUTE_MS);
}

function dataDir(w: World): string {
  return w.sb.dataDir;
}

function point(pct: number, resetsAt: number): { usedPercent: number; resetsAt: number } {
  return { usedPercent: pct, resetsAt };
}

// The record side: the same call that `record` makes, at the fixed clock.
// Each call has a new API response of one session.
let apiMs = 0;
function recordQuota(w: World, quota: Omit<StatuslineQuota, "session">, nowMs: number = NOW): void {
  const dir = prepareDataDir(dataDir(w), DEPS);
  assert.ok(dir.ok);
  apiMs += 1000;
  const stored = recordStatuslineQuota(dir.value, { ...quota, session: { key: "live", apiMs } }, nowMs, DEPS);
  assert.ok(stored.ok);
}

function recordPoints(w: World, five: number, week: number): void {
  recordQuota(w, { five_hour: point(five, FIVE_RESET), week: point(week, WEEK_RESET) });
}

// Every file of the data folder with a digest of its content and mode.
function folderState(dir: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const info = lstatSync(path);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    out.set(name, `${info.mode & 0o777}:${digest}`);
  }
  return out;
}

function sameExcept(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, except: string): void {
  const strip = (map: ReadonlyMap<string, string>): [string, string][] => [...map].filter(([name]) => name !== except);
  assert.deepEqual(strip(after), strip(before));
}

const BUCKET_FILE = /^buckets-\d{4}-\d{2}\.json$/;

// How often each bucket month file is opened while `run` runs. The count comes
// from the open calls that the loader makes, so it holds for any caller.
async function bucketOpens(t: TestContext, run: () => Promise<void>): Promise<ReadonlyMap<string, number>> {
  const opens = new Map<string, number>();
  const original = fs.openSync;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const name = basename(String(args[0]));
    if (BUCKET_FILE.test(name)) opens.set(name, (opens.get(name) ?? 0) + 1);
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  return opens;
}

interface ClaudeRow {
  readonly id: string;
  readonly at: string;
  readonly model: string;
  readonly cwd?: string;
  readonly input?: number;
  readonly output?: number;
}

function claudeLine(row: ClaudeRow): string {
  const usage = {
    input_tokens: row.input ?? 1,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: row.output ?? 1,
  };
  return `${JSON.stringify({
    type: "assistant",
    timestamp: row.at,
    cwd: row.cwd ?? "/work/alpha",
    requestId: `req_${row.id}`,
    message: { id: `msg_${row.id}`, model: row.model, usage },
  })}\n`;
}

// --- the bin, as a child process ---

interface ChildRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

function runBin(args: readonly string[], env: Readonly<Record<string, string>>, input = "", bin: string = BIN): Promise<ChildRun> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const out: Buffer[] = [];
    const errs: Buffer[] = [];
    const child = spawn(bin, [...args], { env, stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGKILL" });
    child.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errs.push(chunk));
    child.stdin.on("error", () => undefined);
    child.on("close", (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(errs).toString("utf8"),
        ms: performance.now() - start,
      }),
    );
    child.stdin.end(input);
  });
}

function envelopeOf(run: ChildRun): Envelope {
  assert.equal(run.stderr, "");
  assert.equal(run.stdout.split("\n").length, 2, "one line of JSON");
  return JSON.parse(run.stdout) as Envelope;
}

// ---------------------------------------------------------------------------
// Arguments (TP-17)
// ---------------------------------------------------------------------------

test("arguments: flags in both forms, before or after the command, are accepted", () => {
  const a = parseArgs(["status", "--data-dir=/a"]);
  assert.ok(a.ok);
  assert.equal(a.value.command, "status");
  assert.equal(a.value.flags.get("--data-dir"), "/a");
  const b = parseArgs(["--data-dir", "/a", "tasks", "sync"]);
  assert.ok(b.ok);
  assert.equal(b.value.command, "tasks sync");
  const c = parseArgs(["doctor", "--claude-root", "/c", "--codex-root=/x"]);
  assert.ok(c.ok);
  assert.equal(c.value.flags.size, 2);
  for (const command of ["collect", "status", "usage", "tasks", "estimate", "doctor", "record", "statusline", "sessions"]) {
    assert.ok(parseArgs([command]).ok, command);
  }
});

test("tasks sync-source accepts --data-dir before and after the command", () => {
  const args = ["tasks", "sync-source", "alpha"];
  const flag = ["--data-dir", "/a"];
  for (const argv of [[...flag, ...args], [...args, ...flag]]) {
    const parsed = parseArgs(argv);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.command, "tasks sync-source");
    assert.equal(parsed.value.source, "alpha");
    assert.equal(parsed.value.flags.get("--data-dir"), "/a");
  }
});

test("tasks sync-source refuses a known flag as the source and makes no data folder", async (t) => {
  const w = makeWorld(t);
  const args = ["tasks", "sync-source", "--data-dir"];
  const run = await cli(w, args, { stdin: '{"windows":[],"open":[]}' });
  assert.equal(run.code, 2, run.text);
  assert.equal(run.env.error.code, "usage_error");
  assert.equal(existsSync(dataDir(w)), false);
});

test("sessions (TP-1): the default is one JSON envelope and needs no data folder", async (t) => {
  const w = makeWorld(t);
  const run = await cli(w, ["sessions"]);
  assert.equal(run.code, 0, run.text);
  assert.equal(run.stderr, "");
  assert.match(run.text, /^[^\n]+\n$/);
  assert.deepEqual(run.env, { schema: SCHEMA_ID, ok: true, data: {
    at: NOW, live_window_ms: 30 * MINUTE_MS, providers: [
      { id: "claude", state: "absent" }, { id: "codex", state: "absent" }, { id: "cursor", state: "no_local_figure" },
      { id: "gemini", state: "no_local_figure" }, { id: "kimi", state: "absent" },
    ], sessions: [],
  } });
  assert.equal(existsSync(w.sb.dataDir), false);
});

test("sessions (TP-2): explicit JSON matches the default byte for byte", async (t) => {
  const sb = makeSandbox(t);
  const standard = await cliText(sb, ["sessions"]);
  const explicit = await cliText(sb, ["--format=json", "sessions"]);
  assert.equal(explicit.code, 0, explicit.text);
  assert.deepEqual(explicit, standard);
});

test("sessions (TP-2): table mode prints printable text and a recent session", async (t) => {
  const sb = makeSandbox(t);
  put(sb.path("home", ".codex", "sessions", "2026", "11", "03", "rollout-test.jsonl"),
    '{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":50},"model_context_window":100}}}\n', NOW);
  const run = await cliText(sb, ["sessions", "--format", "table"]);
  assert.equal(run.code, 0, run.text);
  assert.equal(run.stderr, "");
  assert.match(run.text, /^Source .*\nCodex +[-] +<1m +50 +100 +50\.0% +[-]\n/);
  assert.match(run.text, /^[\x20-\x7E\n]+\n$/);
  assert.equal(existsSync(sb.dataDir), false);
});

test("sessions (TP-3): invalid flags and extra words give a fixed JSON error", async (t) => {
  const w = makeWorld(t);
  const cases = [
    ["--format", CANARY], ["--format"], ["--format="], ["--format=json", "--format=table"], ["--json"],
    ["--data-dir", w.sb.dataDir], ["--cursor-root", w.sb.path("cursor")], ["--kimi-root", w.sb.home],
    ["--week-start=mon"], ["--backfill-ms=10"], [CANARY],
  ];
  for (const args of cases) {
    const run = await cli(w, ["sessions", ...args]);
    assert.equal(run.code, 2, JSON.stringify(args));
    assert.equal(run.stderr, "");
    assertUsageError(run, JSON.stringify(args));
  }
  assert.equal(existsSync(w.sb.dataDir), false);
});

test("sessions: a reader error in table mode still gives a JSON error", async (t) => {
  const w = makeWorld(t);
  const run = await cli(w, ["sessions", "--format=table"], { io: { deps: { ...DEPS, nowMs: () => Number.NaN } } });
  assert.equal(run.code, 1, run.text);
  assert.equal(run.stderr, "");
  assert.deepEqual(run.env, { schema: SCHEMA_ID, ok: false, error: errorRecord("internal_error") });
});

test("sessions (TP-18): a relative override is unsafe without loss of the other provider", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "recent"), fixtureText("claude-basic.jsonl"), NOW);
  put(codexFile(w, "recent"), fixtureText("codex-basic.jsonl"), NOW);
  for (const [unsafe, scanned] of [["claude", "codex"], ["codex", "claude"]] as const) {
    const run = await cli(w, ["sessions", `--${unsafe}-root`, relative(process.cwd(), w[unsafe]), `--${scanned}-root=${w[scanned]}`]);
    assert.equal(run.code, 0, run.text);
    assert.equal(run.stderr, "");
    const data = asRow(run.env.data);
    assert.ok(Array.isArray(data?.providers) && Array.isArray(data.sessions));
    assert.deepEqual(data.providers.slice(0, 2), ["claude", "codex"].map((id) => ({
      id, state: id === unsafe ? "unsafe" : "scanned",
    })));
    assert.deepEqual(data.sessions.map((row: unknown) => asRow(row)?.provider), [scanned]);
  }
});

test("sessions (TP-18): a non-directory root and a capped walk give a partial result", async (t) => {
  const w = makeWorld(t);
  const notDirectory = w.sb.path("file");
  writeFileSync(notDirectory, "");
  for (let day = 1; day <= 15; day += 1) {
    mkdirSync(join(w.codex, "2026", "10", String(day).padStart(2, "0")), { recursive: true });
  }
  const run = await cli(w, ["sessions", "--claude-root", notDirectory, "--codex-root", w.codex]);
  assert.equal(run.code, 0, run.text);
  assert.equal(run.stderr, "");
  const data = asRow(run.env.data);
  assert.ok(Array.isArray(data?.providers));
  assert.deepEqual(data.providers.slice(0, 2), [{ id: "claude", state: "unsafe" }, { id: "codex", state: "incomplete" }]);
  assert.deepEqual(data.sessions, []);
});

test("arguments: an unknown command or flag, or a bad shape, gives usage_error with the fixed hint and no input text", async (t) => {
  const w = makeWorld(t);
  const cases: readonly (readonly string[])[] = [
    [],
    ["bogus"],
    ["status", "extra"],
    ["tasks", "bogus"],
    ["tasks", "sync", "more"],
    ["tasks", "sync-source", "alpha", "extra"],
    ["status", "--bogus"],
    ["status", "--data-dir"],
    ["status", "--data-dir="],
    ["status", "--data-dir", "--data-dir", "x"],
    ["status", "--data-dir", "a", "--data-dir", "b"],
    ["status", "--claude-root", "/x"],
    ["usage", "--codex-root", "/x"],
    ["tasks", "sync", "--claude-root", "/x"],
    ["estimate", "--codex-root=/x"],
    ["record", "--data-dir", "/x"],
    ["statusline", "--data-dir", "/x"],
    ["statusline", "extra"],
    ["collect", "-x"],
    ["status", "--now", "5"],
    ["status", "--out", "x"],
    [`${CANARY}-command`],
    ["status", `--${CANARY}-flag`],
    ["status", `--${CANARY}-flag=1`],
    ["status", `--data-dir=${CANARY}`, `--data-dir=${CANARY}`],
    Array.from({ length: 17 }, () => "status"),
  ];
  for (const args of cases) {
    const run = await cli(w, args);
    assert.equal(run.code, 2, JSON.stringify(args));
    assertUsageError(run, JSON.stringify(args));
    assert.equal(run.text.includes(CANARY), false, "the input is not echoed");
  }
  assert.equal(existsSync(dataDir(w)), false, "a refused command makes no folder");
});

// ---------------------------------------------------------------------------
// The data folder (TP-17)
// ---------------------------------------------------------------------------

test("data folder: a symlink is refused by every command, and nothing is written through it", async (t) => {
  const w = makeWorld(t);
  const real = w.sb.path("real");
  mkdirSync(real, { mode: 0o700 });
  const link = w.sb.path("link");
  symlinkSync(real, link);
  const commands: readonly (readonly string[])[] = [
    [...collectArgs(w)],
    ["status"],
    ["usage"],
    ["tasks"],
    ["tasks", "sync"],
    ["estimate"],
    ["doctor"],
  ];
  for (const args of commands) {
    const run = await cli(w, [...args, "--data-dir", link], { stdin: '{"windows":[],"items":[]}' });
    assert.equal(run.code, 1, JSON.stringify(args));
    assert.equal(failureOf(run), "data_dir_unsafe", JSON.stringify(args));
  }
  assert.deepEqual(readdirSync(real), []);
});

test("data folder: a folder that others can write to, or that another user owns, is refused", async (t) => {
  const w = makeWorld(t);
  const open = w.sb.path("open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  assert.equal(failureOf(await cli(w, ["collect", "--data-dir", open, "--claude-root", w.claude, "--codex-root", w.codex])), "data_dir_unsafe");
  const mine = w.sb.path("mine");
  mkdirSync(mine, { mode: 0o700 });
  const foreign = { ...DEPS, uid: DEPS.uid + 1 };
  assert.equal(failureOf(await cli(w, ["status", "--data-dir", mine], { io: { deps: foreign } })), "data_dir_unsafe");
  assert.deepEqual(readdirSync(open), []);
  assert.deepEqual(readdirSync(mine), []);
});

test("data folder: collect makes the folder 0700 and writes its files 0600", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  assert.equal(lstatSync(dataDir(w)).mode & 0o777, 0o700);
  for (const name of readdirSync(dataDir(w))) {
    assert.equal(lstatSync(join(dataDir(w), name)).mode & 0o077, 0, name);
  }
  assert.ok(existsSync(join(dataDir(w), "status.json")));
});

test("data folder: the flag wins over the environment", async (t) => {
  const w = makeWorld(t);
  const other = w.sb.path("other");
  const run = await cli(w, [...collectArgs(w), "--data-dir", other]);
  assert.equal(run.code, 0, run.text);
  assert.ok(existsSync(join(other, "status.json")));
  assert.equal(existsSync(dataDir(w)), false);
});

// ---------------------------------------------------------------------------
// Never collected (TP-18)
// ---------------------------------------------------------------------------

test("not collected: the read commands say not_collected and do not make the data folder", async (t) => {
  const w = makeWorld(t);
  const reads: readonly [readonly string[], string | undefined][] = [
    [["status"], undefined],
    [["usage"], undefined],
    [["tasks"], undefined],
    [["doctor"], undefined],
    [["estimate"], '{"items":[]}'],
  ];
  for (const [args, stdin] of reads) {
    const run = await cli(w, args, stdin === undefined ? {} : { stdin });
    assert.equal(run.code, 1, JSON.stringify(args));
    assert.deepEqual(run.env, { schema: SCHEMA_ID, ok: false, error: errorRecord("not_collected") });
  }
  assert.equal(existsSync(dataDir(w)), false);
});

test("not collected: an empty data folder says the same", async (t) => {
  const w = makeWorld(t);
  mkdirSync(dataDir(w), { mode: 0o700 });
  assert.equal(failureOf(await cli(w, ["status"])), "not_collected");
});

// ---------------------------------------------------------------------------
// TP-1: the quota in the status
// ---------------------------------------------------------------------------

test("TP-1: status shows the Claude and Codex week and 5 hour percent with the reset time", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  recordPoints(w, 12.5, 40);
  const status = await dataOf(w, "status");
  const [claude, codex] = status.subscriptions;
  assert.equal(claude.id, "claude");
  assert.deepEqual(claude.quota, {
    five_hour: { pct: 12.5, resets_at: FIVE_RESET, at: NOW },
    seven_day: { pct: 40, resets_at: WEEK_RESET, at: NOW },
    source: "record",
    unknown: { five_hour: null, seven_day: null },
  });
  assert.equal(codex.id, "codex");
  // The 5 hour window of the rollout ended at 11:00; the week is still open.
  assert.deepEqual(codex.quota, {
    five_hour: null,
    seven_day: { pct: CODEX_WEEK_PCT, resets_at: CODEX_WEEK_RESET, at: CODEX_WEEK_AT },
    source: "rollouts",
    unknown: { five_hour: "stale", seven_day: null },
  });
});

const PROVIDER_STATE_FILE = "limits-state.json";
const PROVIDER_GOOD_FILE = "provider-limits.json";
const PROVIDER_WINDOW = { pool: "gemini", window: "week", unit: "percent", over: false, pct: 100, at: NOW, resets_at: FIVE_RESET };

function providerFile(w: World, file: string, value: object, id: "gemini" | "kimi" | "grok" | "cursor" = "gemini"): void {
  writeFileSync(join(dataDir(w), file), JSON.stringify({ version: 1, providers: { [id]: value } }), { mode: 0o600 });
}

async function limitRow(w: World, id: "gemini" | "grok", command: string) {
  const data = await dataOf(w, command);
  assert.equal(data.version, 2);
  const limits: readonly LimitJson[] = data.limits;
  return limits.find((row) => row.id === id);
}

function geminiLimit(w: World, command = "status") {
  return limitRow(w, "gemini", command);
}

const GEMINI_UNKNOWN = { id: "gemini", has_limit: true, use_d30: { in: 0, out: 0 }, state: "unknown", plan: "other", windows: [] };

async function providerStatusWorld(t: TestContext) {
  const w = makeWorld(t);
  await collectOk(w);
  const config = await cli(w, ["config", "gemini_limits", "on"]);
  assert.equal(config.code, 0, config.text);
  return w;
}

test("doctor reports only the switch, last attempt, outcome and state for Kimi", async (t) => {
  const w = makeWorld(t);
  const set = await cli(w, ["config", KIMI_SWITCH, "on"]);
  assert.equal(set.code, 0, set.text);
  const window = { ...PROVIDER_WINDOW, pool: "main", window: "month" };
  providerFile(w, PROVIDER_STATE_FILE, { attempt_at: NOW, next_at: NOW + 5 * MINUTE_MS, outcome: "ok" }, "kimi");
  providerFile(w, PROVIDER_GOOD_FILE, { good_at: NOW, windows: [window] }, "kimi");
  const run = await cli(w, ["doctor"]);
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data.limits.kimi, { switch: "on", last_attempt_at: NOW, outcome: "ok", state: "known" });
});

test("a data folder of an earlier version with Cursor limits on loads and shows no Cursor limit", async (t) => {
  const w = makeWorld(t);
  const config = JSON.stringify({ version: 1, app_server: "on", cursor_limits: "on", gemini_limits: "off", ...KIMI_CONFIG_OFF, repo_tags: "on" });
  mkdirSync(w.sb.dataDir, { mode: 0o700 });
  writeFileSync(join(w.sb.dataDir, "config.json"), config, { mode: 0o600 });
  const window = { ...PROVIDER_WINDOW, pool: "included", window: "month" };
  providerFile(w, PROVIDER_STATE_FILE, { attempt_at: NOW, next_at: NOW + 5 * MINUTE_MS, outcome: "ok" }, "cursor");
  providerFile(w, PROVIDER_GOOD_FILE, { good_at: NOW, plan: "other", windows: [window] }, "cursor");
  await collectOk(w);
  for (const command of ["config", "doctor", "status", "usage"]) {
    const run = await cli(w, [command]);
    assert.deepEqual([run.code, run.stderr], [0, ""], run.text);
    if (command === "config") {
      assert.deepEqual(run.env.data, { app_server: "on", gemini_limits: "off", ...KIMI_CONFIG_OFF, ...GROK_CONFIG_ON, repo_tags: "on" });
    } else if (command === "doctor") {
      assert.deepEqual(Object.keys(run.env.data.limits), ["gemini", "kimi", "grok"]);
    } else {
      assert.equal(run.env.data.limits.some(({ id }: LimitJson) => id === "cursor"), false, command);
    }
  }
  const set = await cli(w, ["config", "cursor_limits", "off"]);
  assert.deepEqual([set.code, set.env.error?.code], [2, "usage_error"]);
  assert.equal(readFileSync(join(w.sb.dataDir, "config.json"), "utf8"), config);
});

test("TP-7: status and usage report matched limits from the saved files and no input text", async (t) => {
  const w = await providerStatusWorld(t);
  providerFile(w, PROVIDER_STATE_FILE, { attempt_at: NOW, next_at: NOW + 5 * MINUTE_MS, outcome: "ok" });
  providerFile(w, PROVIDER_GOOD_FILE, { good_at: NOW, plan: CANARY, windows: [{ ...PROVIDER_WINDOW, extra: CANARY }] });
  const expected = {
    ...GEMINI_UNKNOWN, state: "known", reason: null, last_good_at: NOW,
    windows: [{ ...PROVIDER_WINDOW, source: "provider", forecast: null, forecast_reason: "few_samples" }],
  };
  assert.deepEqual(await geminiLimit(w), expected);
  assert.deepEqual(await geminiLimit(w, "usage"), expected);
  assert.deepEqual((await dataOf(w, "doctor")).limits, {
    gemini: { switch: "on", last_attempt_at: NOW, outcome: "ok", state: "known" },
    kimi: KIMI_DOCTOR_OFF, grok: GROK_DOCTOR_NEW,
  });
});

test("TP-7: status omits Gemini with no use when the tool is missing or its switch is off", async (t) => {
  const w = await providerStatusWorld(t);
  assert.deepEqual(await geminiLimit(w), { ...GEMINI_UNKNOWN, reason: "missing", last_good_at: null });
  providerFile(w, PROVIDER_STATE_FILE, { attempt_at: NOW, next_at: NOW + 5 * MINUTE_MS, outcome: "missing" });
  assert.equal(await geminiLimit(w), undefined);
  providerFile(w, PROVIDER_GOOD_FILE, { good_at: NOW, windows: [PROVIDER_WINDOW] });
  const config = await cli(w, ["config", "gemini_limits", "off"]);
  assert.equal(config.code, 0, config.text);
  assert.equal(await geminiLimit(w), undefined);
  assert.deepEqual((await dataOf(w, "doctor")).limits, {
    gemini: { switch: "off", last_attempt_at: NOW, outcome: "missing", state: "unknown" },
    kimi: KIMI_DOCTOR_OFF, grok: GROK_DOCTOR_NEW,
  });
});

for (const [scenario, outcome, goodAt] of [
  ["after reservation", "error", NOW - MINUTE_MS],
  ["after good write and before outcome write", "error", NOW],
  ["with an ok outcome but a different good stamp", "ok", NOW - MINUTE_MS],
] as const) {
  test(`TP-10 and TP-55: doctor agrees with status ${scenario}`, async (t) => {
    const w = await providerStatusWorld(t);
    providerFile(w, PROVIDER_STATE_FILE, { attempt_at: NOW, next_at: NOW + 5 * MINUTE_MS, outcome, extra: CANARY });
    providerFile(w, PROVIDER_GOOD_FILE, { good_at: goodAt, plan: CANARY, windows: [PROVIDER_WINDOW] });
    const status = await geminiLimit(w);
    assert.deepEqual(status, { ...GEMINI_UNKNOWN, reason: "error", last_good_at: goodAt });
    const doctor = await cli(w, ["doctor"]);
    assert.equal(doctor.code, 0, doctor.text);
    assert.deepEqual(doctor.env.data.limits, {
      gemini: { switch: "on", last_attempt_at: NOW, outcome, state: "unknown" },
      kimi: KIMI_DOCTOR_OFF, grok: GROK_DOCTOR_NEW,
    });
    assert.equal(doctor.text.includes(CANARY), false);
  });
}

test("limits omit values from a malformed good file or unsafe attempt file without changing the saved files", async (t) => {
  const w = await providerStatusWorld(t);
  providerFile(w, PROVIDER_STATE_FILE, { attempt_at: NOW, next_at: NOW + 5 * MINUTE_MS, outcome: "ok" });
  providerFile(w, PROVIDER_GOOD_FILE, { good_at: NOW, windows: [{ ...PROVIDER_WINDOW, pool: CANARY }] });
  assert.deepEqual(await geminiLimit(w), { ...GEMINI_UNKNOWN, reason: "shape", last_good_at: null });
  providerFile(w, PROVIDER_GOOD_FILE, { good_at: NOW, windows: [PROVIDER_WINDOW] });
  const path = join(dataDir(w), PROVIDER_GOOD_FILE);
  const before = readFileSync(path, "utf8");
  chmodSync(join(dataDir(w), PROVIDER_STATE_FILE), 0o644);
  assert.deepEqual(await geminiLimit(w, "usage"), { ...GEMINI_UNKNOWN, reason: "unsafe", last_good_at: NOW });
  assert.equal(readFileSync(path, "utf8"), before);
});

// The only PATH folder of a refresh: it holds the fake Grok program, or nothing when replies is null.
function grokFolder(w: World, replies: object | null): string {
  const folder = w.sb.path("grok-bin");
  if (replies !== null) {
    writeFakeGrok(folder, dataDir(w));
    writeFileSync(join(dataDir(w), "grok-replies.json"), JSON.stringify(replies), { mode: 0o600 });
  }
  return folder;
}

for (const [window, period, resetsIn] of [["month", "monthly", 12 * DAY_MS], ["week", "weekly", 3 * DAY_MS]] as const) {
  const name = `TP-3: status and usage show the Grok ${window} limit after a refresh with no config file`;
  test(name, { skip: process.platform === "win32" }, async (t) => {
    const w = makeWorld(t);
    await collectOk(w);
    const good = grokCanaryReply(NOW);
    const resets_at = NOW + resetsIn;
    const usage = JSON.stringify({ ...good, period, resetsAt: new Date(resets_at).toISOString().replace(".000Z", "Z") });
    const env = { ...w.sb.env, PATH: grokFolder(w, { version: "grok 2.0.0\n", usage }) };
    assert.ok((await refresh(dataDir(w), { homeDir: w.sb.home, env }, DEPS)).ok);
    assert.equal(existsSync(join(dataDir(w), "config.json")), false);
    const expected = {
      id: "grok", has_limit: true, use_d30: null, state: "known", reason: null, last_good_at: NOW, plan: "other",
      windows: [{
        pool: "main", window, unit: "percent", pct: good.usedPercent, over: false, resets_at, at: NOW,
        source: "provider", forecast: null, forecast_reason: "few_samples",
      }],
    };
    assert.deepEqual(await limitRow(w, "grok", "status"), expected);
    assert.deepEqual(await limitRow(w, "grok", "usage"), expected);
  });
}

test("TP-45: without a current Grok value there is no Grok row, and doctor gives the outcome", async (t) => {
  const w = makeWorld(t);
  await collectOk(w);
  const attempt = (at: number, outcome: string) =>
    providerFile(w, PROVIDER_STATE_FILE, { attempt_at: at, next_at: at + HOUR_MS, outcome }, "grok");
  const good = (at: number) => providerFile(w, PROVIDER_GOOD_FILE, {
    good_at: at, windows: [{ pool: "main", window: "month", unit: "percent", over: false, pct: 40, at, resets_at: FIVE_RESET }],
  }, "grok");
  const noRow = async (name: string, last_attempt_at: number | null, outcome: string | null) => {
    for (const command of ["status", "usage"]) assert.equal(await limitRow(w, "grok", command), undefined, `${name}: ${command}`);
    const doctor = await cli(w, ["doctor"]);
    assert.deepEqual([doctor.code, doctor.stderr], [0, ""], name);
    assert.deepEqual(doctor.env.data.limits.grok, { switch: "on", last_attempt_at, outcome, state: "unknown" }, name);
  };
  await noRow("no attempt", null, null);

  // The saved value is good, so each missing row below has its cause in the step before it.
  attempt(NOW - MINUTE_MS, "ok");
  good(NOW - MINUTE_MS);
  assert.equal(asRow(await limitRow(w, "grok", "status"))?.state, "known");
  for (const outcome of ["missing", "error", "timeout", "old", "unsupported"]) {
    attempt(NOW, outcome);
    await noRow(outcome, NOW, outcome);
  }
  const stale = NOW - 3 * HOUR_MS;
  attempt(stale, "ok");
  good(stale);
  await noRow("stale value", stale, "ok");
  attempt(NOW, "ok");
  writeFileSync(join(dataDir(w), PROVIDER_GOOD_FILE), "{", { mode: 0o600 });
  await noRow("damaged good file", NOW, "ok");
  good(NOW);
  chmodSync(join(dataDir(w), PROVIDER_STATE_FILE), 0o644);
  await noRow("unsafe state file", null, null);
});

test("TP-47: a refresh with no program or a failed call prints nothing and exits with 0", { skip: process.platform === "win32" }, async (t) => {
  const clock = `--import=data:text/javascript,${encodeURIComponent(`Date.now = () => ${NOW};`)}`;
  for (const [name, replies, outcome] of [
    ["no program", null, "missing"],
    ["failed call", { exitCode: 1, stderr: CANARY }, "error"],
  ] as const) {
    const w = makeWorld(t);
    await collectOk(w);
    const env = { ...w.sb.env, PATH: grokFolder(w, replies) };
    const run = await runBin([clock, BIN, "refresh"], env, "", process.execPath);
    assert.deepEqual([run.code, run.stdout, run.stderr], [0, "", ""], name);
    assert.equal(await limitRow(w, "grok", "status"), undefined, name);
    assert.equal(await limitRow(w, "grok", "usage"), undefined, name);
    assert.deepEqual((await dataOf(w, "doctor")).limits.grok, { switch: "on", last_attempt_at: NOW, outcome, state: "unknown" }, name);
  }
});

test("Codex: the same percent seen in a later pass moves the time of the quota and the forecast, and adds no sample line", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const month = join(dataDir(w), "quota-2026-11.jsonl");
  const lines = readFileSync(month, "utf8");
  const before = (await dataOf(w, "status")).subscriptions[1];
  assert.equal(before.quota.seven_day.at, CODEX_WEEK_AT);

  // A new event of the same rollout: the same percent and reset times, 25 minutes later.
  const seenAt = Date.parse("2026-11-03T08:30:00Z");
  const usage = { input_tokens: 400, cached_input_tokens: 100, output_tokens: 70, reasoning_output_tokens: 0, total_tokens: 470 };
  const limit = (pct: number, minutes: number, resetsAt: number): object => ({ used_percent: pct, window_minutes: minutes, resets_at: resetsAt });
  const row = {
    timestamp: new Date(seenAt).toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { ...usage, input_tokens: 2300, total_tokens: 2600 }, last_token_usage: usage },
      rate_limits: { limit_id: "codex", primary: limit(20, 300, 1793703600), secondary: limit(CODEX_WEEK_PCT, 10080, CODEX_WEEK_RESET / 1000) },
    },
  };
  appendFileSync(codexFile(w, "a-parent"), `${JSON.stringify(row)}\n`);
  utimesSync(codexFile(w, "a-parent"), (NOW - MINUTE_MS) / 1000, (NOW - MINUTE_MS) / 1000);
  await collectOk(w);

  assert.equal(readFileSync(month, "utf8"), lines, "the month file did not grow");
  const after = (await dataOf(w, "status")).subscriptions[1];
  assert.deepEqual(after.quota.seven_day, { pct: CODEX_WEEK_PCT, resets_at: CODEX_WEEK_RESET, at: seenAt });
  // The burn is the percent over the hours since the week start, as of the time it was last seen.
  const hoursAt = (at: number): number => (at - (CODEX_WEEK_RESET - 7 * DAY_MS)) / HOUR_MS;
  assert.ok(Math.abs(before.forecast.burn_pct_per_h - CODEX_WEEK_PCT / hoursAt(CODEX_WEEK_AT)) < 1e-9);
  assert.ok(Math.abs(after.forecast.burn_pct_per_h - CODEX_WEEK_PCT / hoursAt(seenAt)) < 1e-9);
});

test("TP-1: a stale reading and an out of range reading show as unknown with a reason", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const stored = (pct: number, resetsAt: number, at: number): object => ({ usedPercent: pct, resetsAt, at });
  writeFileSync(
    join(dataDir(w), QUOTA_LATEST_FILE),
    JSON.stringify({
      version: 1,
      claude: { five_hour: stored(80, NOW - 1, NOW - 5 * HOUR_MS), week: stored(140, WEEK_RESET, NOW) },
    }),
    { mode: 0o600 },
  );
  const claude = (await dataOf(w, "status")).subscriptions[0];
  assert.deepEqual(claude.quota, {
    five_hour: null,
    seven_day: null,
    source: "none",
    unknown: { five_hour: "stale", seven_day: "out_of_range" },
  });
  assert.equal(claude.forecast, null);
});

test("TP-1: a damaged, over-size or foreign quota file shows as unknown, not as an error", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), QUOTA_LATEST_FILE);
  const expectUnknown = async (reason: string) => {
    const { subscriptions, limits }: StatusOutputData & { limits: readonly LimitJson[] } = await dataOf(w, "status");
    for (const sub of subscriptions) {
      assert.deepEqual(sub.quota.unknown, { five_hour: reason, seven_day: reason }, sub.id);
    }
    assert.deepEqual(limits.filter((limit) => "unknown" in limit).map(({ unknown }) => unknown),
      subscriptions.map(({ quota }) => quota.unknown));
  };
  writeFileSync(path, "{not json", { mode: 0o600 });
  await expectUnknown("bad_shape");
  writeFileSync(path, "x".repeat(8192), { mode: 0o600 });
  await expectUnknown("too_large");
  writeFileSync(path, "{}");
  chmodSync(path, 0o644);
  await expectUnknown("unsafe");
  fs.unlinkSync(path);
  await expectUnknown("missing");
});

test("reason codes: a window that record found absent, or with a bad percent or reset time, shows with that reason", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  recordQuota(w, { five_hour: { reason: "absent" }, week: point(40, WEEK_RESET) });
  let quota = (await dataOf(w, "status")).subscriptions[0].quota;
  assert.equal(quota.five_hour, null);
  assert.equal(quota.unknown.five_hour, "absent");
  assert.equal(quota.seven_day.pct, 40);
  assert.equal(quota.source, "record");

  recordQuota(w, { five_hour: { reason: "bad_percent" }, week: { reason: "bad_reset" } }, NOW + 1000);
  quota = (await dataOf(w, "status")).subscriptions[0].quota;
  // The stored week value is still open, so it stays; the 5 hour reason is new.
  assert.equal(quota.unknown.five_hour, "bad_percent");
  assert.equal(quota.seven_day.pct, 40);
});

test("the Claude forecast is worked out again from the latest reading, with no new collect", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  // The week started 4 days ago: 96 h.
  recordPoints(w, 10, 30);
  let forecast = (await dataOf(w, "status")).subscriptions[0].forecast;
  assert.equal(forecast.basis, "latest sample");
  assert.ok(Math.abs(forecast.burn_pct_per_h - 30 / 96) < 1e-9);
  assert.ok(Math.abs(forecast.at_reset_pct - 52.5) < 1e-9);
  assert.equal(forecast.runs_out_at, null);

  recordPoints(w, 10, 60);
  forecast = (await dataOf(w, "status")).subscriptions[0].forecast;
  assert.ok(Math.abs(forecast.at_reset_pct - 105) < 1e-9);
  assert.equal(forecast.runs_out_at, NOW + 64 * HOUR_MS);
});

test("status reports a Claude week drop and updates the forecast without a new collect", async (t) => {
  const w = makeWorld(t);
  const quota = (pct: number): Omit<StatuslineQuota, "session"> => ({ five_hour: { reason: "absent" }, week: point(pct, WEEK_RESET) });
  for (const [minutesAgo, pct] of [[180, 98], [120, 99], [20, 100]] as const) {
    recordQuota(w, quota(pct), NOW - minutesAgo * MINUTE_MS);
  }
  await collectOk(w);
  recordQuota(w, quota(36));

  const claude = (await dataOf(w, "status")).subscriptions[0];
  assert.deepEqual(claude.quota.seven_day, { pct: 36, resets_at: WEEK_RESET, at: NOW });
  assert.equal(claude.forecast, null, "too few samples after the drop");

  const later = NOW + 10 * HOUR_MS;
  recordQuota(w, quota(46), later);
  const next = (await dataOf(w, "status", { io: { deps: { ...DEPS, nowMs: () => later } } })).subscriptions[0];
  assert.equal(next.forecast.at, later);
  assert.equal(next.forecast.burn_pct_per_h, 1);
  assert.equal(next.forecast.at_reset_pct, 46 + (WEEK_RESET - later) / HOUR_MS);
});

test("the forecast of each subscription says the time of the reading that it used", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  recordPoints(w, 10, 30);
  const [claude, codex] = (await dataOf(w, "status")).subscriptions;
  assert.equal(claude.forecast.at, NOW);
  assert.equal(codex.forecast.at, CODEX_WEEK_AT);
});

test("a source file added after collect changes no status or usage until the next collect", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const before = await dataOf(w, "status");
  put(claudeFile(w, "sess-late"), claudeLine({ id: "late", at: "2026-11-03T09:00:00Z", model: "claude-sonnet-5-5", input: 5000 }));
  for (const command of ["status", "usage"]) {
    const data = await dataOf(w, command);
    assert.ok(data.rolling && data.limits, command);
    assert.deepEqual(data.subscriptions, before.subscriptions, command);
    assert.deepEqual(data.rolling, before.rolling, command);
    assert.deepEqual(data.limits, before.limits, command);
  }
  await collectOk(w);
  const after = await dataOf(w, "status");
  assert.equal(after.subscriptions[0].tokens.today.input, before.subscriptions[0].tokens.today.input + 5000);
  assert.equal(after.rolling.d1.total.in, before.rolling.d1.total.in + 5000);
  assert.equal(after.limits[0].use_d30.in, before.limits[0].use_d30.in + 5000);
});

// ---------------------------------------------------------------------------
// The shape of the status
// ---------------------------------------------------------------------------

test("status: the top level fields, the subscriptions and the token columns", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const run = await cli(w, ["status"]);
  assert.equal(run.code, 0);
  assert.equal(run.env.schema, SCHEMA_ID);
  const data = run.env.data;
  assert.deepEqual(Object.keys(data), ["version", "written_at", "collect", "subscriptions", "models", "tasks", "estimates",
    "provider_estimates", "provider_queue", "self_check_by_provider", "self_check", "pool", "queue", "queue_by_source", "routes",
    "prices", "rolling", "rolling_error", "limits", "periods", "periods_error"]);
  const snapshot = readSnapshot(dataDir(w), DEPS);
  assert.ok(snapshot.ok && snapshot.value?.data);
  for (const key of ["rolling", "rolling_error", "limits"]) assert.equal(Object.hasOwn(snapshot.value.data, key), false, key);
  assert.deepEqual(data.queue, ZERO_QUEUE, "no open item: a queue of count 0 and sums of 0");
  assert.equal(data.periods_error, null);
  assert.deepEqual(data.self_check, unscored(0), "no estimate log yet: nothing was scored, and no stage line");
  assert.equal(data.version, 2);
  assert.equal(data.written_at, NOW);
  assert.deepEqual(data.collect, { at: NOW, state: "ok", progress_pct: 100 });
  assert.deepEqual(data.subscriptions.map((s: { id: string; label: string }) => [s.id, s.label]), [
    ["claude", "Claude"],
    ["codex", "Codex"],
  ]);
  const [claude, codex] = data.subscriptions;
  assert.equal(claude.endpoint, null);
  assert.equal(claude.root, "ok");
  assert.deepEqual(Object.keys(claude), ["id", "label", "endpoint", "root", "quota", "week", "tokens", "forecast", "calibration", "account"]);
  for (const sub of [claude, codex]) {
    assert.equal(sub.account, null);
    for (const period of ["today", "week", "month"]) {
      const row = sub.tokens[period];
      assert.deepEqual(Object.keys(row), ["input", "cache_write", "cache_write_1h", "cache_read", "output", "weighted", "total", "source"]);
      assert.equal(row.source, "logs");
      assert.equal(row.total, row.input + (row.cache_write ?? 0) + (row.cache_write_1h ?? 0) + row.cache_read + row.output);
    }
  }
  assert.equal(claude.week.kind, "rolling");
  assert.deepEqual(
    { ...claude.tokens.today, weighted: Math.round(claude.tokens.today.weighted) },
    { input: 112, cache_write: 720, cache_write_1h: 600, cache_read: 350, output: 84, weighted: CLAUDE_FIXTURE_WEIGHTED, total: 1866, source: "logs" },
  );
  // The Codex cache write columns are zero when the log has no cache writes.
  assert.equal(codex.tokens.week.cache_write, 0);
  assert.equal(codex.tokens.week.cache_write_1h, 0);
  assert.ok(codex.tokens.week.input > 0 && codex.tokens.week.output > 0);
  assert.deepEqual(
    data.models.map((m: { name: string; subscription: string }) => [m.subscription, m.name]).filter(([s]: string[]) => s === "claude"),
    [
      ["claude", "claude-opus-4-5"],
      ["claude", "claude-sonnet-5-5"],
    ],
  );
  const taskRows: StatusData["tasks"] = data.tasks;
  assert.equal(taskRows.length, 2);
  assert.ok(taskRows.every(({ tags, open }) => tags.made === "1" && !open));
  assert.deepEqual(data.estimates, []);
});

test("status keeps the top 8 models by week, and usage lists all of them", async (t) => {
  const w = makeWorld(t);
  const rows = Array.from({ length: 10 }, (_, i) =>
    claudeLine({ id: `m${i}`, at: `2026-11-03T08:0${i}:00Z`, model: `claude-model-${i}`, output: i + 1 }),
  );
  put(claudeFile(w, "sess-many"), rows.join(""));
  await collectOk(w);
  const status = await dataOf(w, "status");
  assert.deepEqual(
    status.models.map((m: { name: string }) => m.name),
    [9, 8, 7, 6, 5, 4, 3, 2].map((i) => `claude-model-${i}`),
  );
  const usage = await dataOf(w, "usage");
  assert.equal(usage.models.length, 10);
  assert.deepEqual(usage.subscriptions, status.subscriptions);
  assert.ok(status.rolling && status.limits);
  assert.equal(status.rolling_error, null);
  assert.deepEqual(usage.rolling, status.rolling);
  assert.equal(usage.rolling_error, status.rolling_error);
  assert.deepEqual(usage.limits, status.limits);
});

// ---------------------------------------------------------------------------
// Codex account totals on snapshot reads
// ---------------------------------------------------------------------------

const ACCOUNT_ROWS: readonly AccountRow[] = [["2026-11-01", 7], ["2026-11-02", 11], ["2026-11-03", 13]];

function accountText(rows: readonly AccountRow[] = ACCOUNT_ROWS, fetchedAt = NOW): string {
  return JSON.stringify({ version: ACCOUNT_USAGE_VERSION, fetched_at: fetchedAt, attempt_at: fetchedAt, attempt: "ok", bin_key: null, rows } satisfies AccountFile);
}

function logColumns({ total, source, ...columns }: PeriodTotalJson) {
  return columns;
}

test("TP-32: snapshot queries read the account once, add its totals and preserve the snapshot and tasks", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  assert.equal((await cli(w, ["tasks", "sync"], { stdin: SYNC_BODY })).code, 0);
  await collectOk(w);
  const snapshotPath = join(dataDir(w), "status.json");
  const snapshot = readFileSync(snapshotPath, "utf8");
  const legacy = (JSON.parse(snapshot) as { data: StatusData }).data;
  const accountPath = join(dataDir(w), ACCOUNT_USAGE_FILE);
  writeFileSync(accountPath, accountText(), { mode: 0o600 });

  const open = fs.openSync;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => open(...args));
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });

  const pathsRead = [accountPath, join(dataDir(w), "days.json"), join(dataDir(w), QUOTA_LATEST_FILE)];
  const savedReads = () => pathsRead.map((path) => spy.mock.calls.filter(({ arguments: [name] }) => name === path).length);
  const tasks = (await dataOf(w, "tasks")).tasks;
  assert.deepEqual(savedReads(), [1, 0, 1], "tasks");
  assert.ok(tasks.length > 0);
  for (const command of ["status", "usage"] as const) {
    const before = savedReads();
    const run = await cli(w, [command, "--week-start", "sun"]);
    assert.equal(run.code, 0, run.text);
    assert.deepEqual(savedReads(), before.map((count) => count + 1), command);
    const { subscriptions: [, codex], periods, rolling } = run.env.data;
    assert.equal(codex.label, "Codex (account)");
    assert.deepEqual(codex.account, { at: NOW, through: "2026-11-03" });
    assert.equal(codex.tokens.today.source, "logs");
    assert.deepEqual([codex.tokens.week.source, codex.tokens.month.source], ["account", "account"]);
    assert.deepEqual([codex.tokens.week.total, codex.tokens.month.total], [31, 31]);
    assert.deepEqual(logColumns(codex.tokens.week), legacy.subscriptions[1]?.tokens.week);
    assert.deepEqual([periods.days[0].subs.codex.account, periods.weeks[0].subs.codex.account, periods.months[0].subs.codex.account], [13, 31, 31]);
    const logToday = at(legacy.subscriptions, 1).tokens.today;
    const windows: RollingJson | null = rolling;
    assert.ok(windows, command);
    for (const window of [windows.d1, windows.d7, windows.d30]) {
      assert.deepEqual(window.providers.find(({ id }) => id === "codex")?.raw, logToday, command);
    }
    assert.deepEqual(run.env.data.tasks, tasks);
  }
  assert.equal(readFileSync(snapshotPath, "utf8"), snapshot);
});

test("proxy tokens reach Codex models and task shares, and count only once on each account date", async (t) => {
  const w = makeWorld(t);
  seedClaude(w);
  const firstUsage = '"last_token_usage":{"input_tokens":1000,"cached_input_tokens":400';
  put(codexFile(w, "a-parent"), fixtureText("codex-basic.jsonl")
    .replace(firstUsage, `${firstUsage},"cache_write_input_tokens":30`), NOW - 5 * MINUTE_MS);
  const proxy = fixtureText("claude-proxy.jsonl").replaceAll("/work/beta", "/work/proxy");
  // The rows of the day before are other replies: one reply on the next UTC day counts once.
  const dayBefore = proxy.replaceAll("2026-11-03T", "2026-11-02T").replaceAll('"id":"resp_', '"id":"resp_prev');
  put(claudeFile(w, "proxy"), proxy + dayBefore);
  recordPoints(w, 5, 10);
  const options = { io: withEnv(w, POOL_ENV) };
  const stdin = JSON.stringify({ windows: [{ label: "T-PROXY", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/proxy"] }, tags: {} }], open: [] });
  assert.equal((await cli(w, ["tasks", "sync"], { ...options, stdin })).code, 0);
  await collectOk(w, options);

  const logs: Omit<StatusOutputData, "prices"> & { prices: PricesJson; periods: PeriodsJson | null } = await dataOf(w, "status", options);
  const before = at(logs.subscriptions, 1);
  const read = readSnapshot(dataDir(w), DEPS);
  assert.ok(read.ok && read.value?.data);
  assert.deepEqual(read.value.data.codex_raw, {
    today: 2630, week: 2855, month: 2855, utc_days: { "2026-11-02": 225, "2026-11-03": 2630 },
  });
  assert.deepEqual([before.tokens.today.total, before.tokens.week.total, before.tokens.month.total], [2630, 2855, 2855]);
  assert.equal(before.tokens.today.input, 1420);
  const { input, cache_write, cache_write_1h, cache_read, output, total } = before.tokens.today;
  assert.deepEqual([cache_write, cache_write_1h], [30, 0]);
  assert.equal(total, input + (cache_write ?? 0) + (cache_write_1h ?? 0) + cache_read + output);
  assert.equal(before.tokens.today.source, "logs");
  const claude = at(logs.subscriptions, 0);
  assert.equal(claude.tokens.month.total, SONNET_ALPHA_RAW + OPUS_BETA_RAW);
  const model = logs.models.find(({ name }) => name === "gpt-9-test");
  assert.equal(model?.subscription, "codex");
  assert.equal(model?.month.weighted, 654);
  assert.ok(before.calibration !== null);
  assert.equal(before.calibration.confidence, "rough");
  // Only the previous day's proxy tokens precede the latest quota sample's slot.
  near(before.calibration.per_pct_weighted, 327 / CODEX_WEEK_PCT, "Codex calibration includes proxy tokens");
  const task = logs.tasks.find(({ label }) => label === "T-PROXY");
  assert.ok(task !== undefined && task.pool_pct !== null);
  const share = task.shares.find(({ subscription }) => subscription === "codex");
  assert.equal(share?.raw, 65);
  assert.equal(share?.weighted, 75.5);

  const localMonth = logs.periods?.months.find(({ current }) => current);
  assert.ok(localMonth !== undefined);
  assert.equal(localMonth.subs.codex.account, null);
  writeFileSync(join(dataDir(w), ACCOUNT_USAGE_FILE), accountText(ACCOUNT_ROWS.slice(0, 2)), { mode: 0o600 });
  for (const command of ["status", "usage"] as const) {
    const over: StatusOutputData & { periods: PeriodsJson | null } = await dataOf(w, command, options);
    const after = at(over.subscriptions, 1);
    assert.equal(after.label, "Codex (account)");
    assert.deepEqual(after.tokens.today, before.tokens.today);
    for (const period of ["week", "month"] as const) {
      assert.equal(after.tokens[period].total, 2648, `${command}: ${period}`);
      assert.equal(after.tokens[period].source, "mixed");
      assert.deepEqual(logColumns(after.tokens[period]), logColumns(before.tokens[period]));
    }
    assert.deepEqual(after.calibration, before.calibration);
    assert.deepEqual(over.tasks, logs.tasks);
    assert.equal(Object.hasOwn(over, "codex_raw"), false);
    const month = over.periods?.months.find(({ current }) => current);
    assert.ok(month !== undefined);
    assert.equal(month.subs.codex.account, 18);
    assert.notEqual(month.subs.codex.account, after.tokens.month.total);
    assert.deepEqual(month.subs.total, localMonth.subs.total);
    // The period total includes all routes. Each of the two proxy rows has one input and one output.
    const proxyRaw = 2 * (1 + 1);
    assert.equal(month.subs.proxy?.raw?.input, 2);
    assert.equal(month.subs.proxy?.raw?.output, 2);
    assert.equal(month.subs.total.in + month.subs.total.out, SONNET_ALPHA_RAW + OPUS_BETA_RAW + 2855 + proxyRaw);
  }
  const { unlisted: _unlisted, ...prices } = logs.prices;
  assert.deepEqual(await dataOf(w, "tasks", options), { tasks: logs.tasks, prices });
});

test("an optional Codex raw field does not change the version 1 snapshot check", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  writeFileSync(join(dataDir(w), ACCOUNT_USAGE_FILE), accountText(), { mode: 0o600 });
  const path = join(dataDir(w), "status.json");
  const { data: { codex_raw, ...snapshotData }, ...body } = JSON.parse(readFileSync(path, "utf8"));

  for (const raw of [undefined, { ...codex_raw, utc_days: [] }]) {
    writeFileSync(path, JSON.stringify({ ...body, version: 1, data: { ...snapshotData, version: 1, codex_raw: raw } }));
    const read = readSnapshot(dataDir(w), DEPS);
    assert.ok(read.ok && read.value?.data);
    const { subscriptions: [, codex], ...output } = await dataOf(w, "status");
    assert.deepEqual([codex.tokens.week.source, codex.tokens.month.source, codex.label], ["logs", "logs", "Codex"]);
    assert.deepEqual(codex.account, { at: NOW, through: "2026-11-03" });
    assert.equal(Object.hasOwn(output, "codex_raw"), false);
  }
});

function mockForeignAccountOwner(t: TestContext, path: string): void {
  const account = statSync(path);
  const fstat = fs.fstatSync;
  const spy = t.mock.method(fs, "fstatSync", (fd: number) => {
    const info = fstat(fd);
    return info.dev === account.dev && info.ino === account.ino ? Object.assign(info, { uid: info.uid + 1 }) : info;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
}

const ACCOUNT_FAULTS = ["missing", "damaged", "newer", "over cap", "linked", "loose mode", "foreign owner", "stale"] as const;

for (const fault of ACCOUNT_FAULTS) {
  test(`TP-21/40: ${fault} account data leaves status and usage on the logs`, { skip: fault === "linked" && process.platform === "win32" }, async (t) => {
    const w = makeWorld(t);
    seedFixtures(w);
    await collectOk(w);
    const path = join(dataDir(w), ACCOUNT_USAGE_FILE);
    const good = accountText();
    const mode = { mode: 0o600 };
    switch (fault) {
      case "missing": break;
      case "damaged": writeFileSync(path, "{", mode); break;
      case "newer": writeFileSync(path, JSON.stringify({ ...JSON.parse(good), version: ACCOUNT_USAGE_VERSION + 1 }), mode); break;
      case "over cap": writeFileSync(path, good.padEnd(ACCOUNT_READ_CAP_BYTES + 1), mode); break;
      case "loose mode": writeFileSync(path, good); chmodSync(path, 0o644); break;
      case "stale": writeFileSync(path, accountText(ACCOUNT_ROWS, NOW - ACCOUNT_MAX_AGE_MS), mode); break;
      case "foreign owner": writeFileSync(path, good, mode); mockForeignAccountOwner(t, path); break;
      case "linked": {
        const target = w.sb.path("other-account.json");
        writeFileSync(target, good, mode);
        symlinkSync(target, path);
        break;
      }
    }

    for (const command of ["status", "usage"] as const) {
      const run = await cli(w, [command]);
      assert.equal(run.code, 0, run.text);
      assert.equal(run.env.ok, true);
      const { subscriptions: [, codex], periods } = run.env.data;
      assert.equal(codex.label, "Codex");
      assert.equal(codex.account, null);
      const week: PeriodTotalJson = codex.tokens.week;
      assert.equal(week.source, "logs");
      assert.equal(codex.tokens.month.source, "logs");
      assert.equal(week.total, week.input + (week.cache_write ?? 0) + (week.cache_write_1h ?? 0) + week.cache_read + week.output);
      assert.deepEqual([periods.days[0].subs.codex.account, periods.weeks[0].subs.codex.account, periods.months[0].subs.codex.account], [null, null, null]);
    }
  });
}

// ---------------------------------------------------------------------------
// The periods: days, weeks and months from the day rows
// ---------------------------------------------------------------------------

test("periods: the day, the week and the month of the collected rows agree with the period tokens of the subscriptions", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const run = await cli(w, ["status"], { io: { locale: "en-US" } });
  assert.equal(run.code, 0, run.text);
  const { periods, subscriptions } = run.env.data;
  assert.deepEqual(Object.keys(periods), ["week_start", "days", "weeks", "months", "cut"]);
  assert.equal(periods.week_start, "sun");
  assert.deepEqual(periods.cut, { days: 0, weeks: 0, months: 0 });
  const [day] = periods.days;
  const [week] = periods.weeks;
  const [month] = periods.months;
  assert.equal(periods.days.length, 1);
  assert.deepEqual(Object.keys(day), ["start", "start_ms", "end_ms", "full", "current", "subs", "models"]);
  assert.equal(day.start, "2026-11-03");
  assert.equal(day.start_ms, Date.parse("2026-11-03T00:00:00Z"));
  assert.equal(day.end_ms, Date.parse("2026-11-04T00:00:00Z"));
  assert.equal(day.current, true);
  assert.equal(day.full, false, "the first day with data is never full");
  const claudeToday = logColumns(subscriptions[0].tokens.today);
  assert.deepEqual(day.subs.codex.raw, logColumns(subscriptions[1].tokens.today));
  assert.deepEqual(day.subs.claude, { raw: claudeToday, in: 1782, out: 84 });
  assert.equal(day.subs.total.out, day.subs.claude.out + day.subs.codex.out);
  assert.deepEqual(Object.keys(day.models).sort(), ["claude-opus-4-5", "claude-sonnet-5-5", "gpt-5-codex", "gpt-5.1"]);
  // Nov 3 2026 is a Tuesday: the week starts on Sunday Nov 1, and the month on Nov 1.
  assert.equal(week.start, "2026-11-01");
  assert.deepEqual(week.subs.claude.raw, day.subs.claude.raw);
  assert.equal(month.start, "2026-11-01");
  assert.deepEqual(month.subs.claude.raw, logColumns(subscriptions[0].tokens.month));
  assert.deepEqual(month.subs.codex.raw, logColumns(subscriptions[1].tokens.month));
  assert.equal(month.current, true);
  assert.equal(month.full, false);
});

test("periods: collect tells the one-time backfill of the day rows in days_backfill", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  const first = await collectOk(w);
  // The Codex fixture sits in a folder of this month, so the backfill leaves it to the normal scan.
  assert.deepEqual(first.data.days_backfill, { ran: true, files: 1, rows: 0, cut: false });
  const second = await collectOk(w);
  assert.deepEqual(second.data.days_backfill, { ran: false, files: 0, rows: 0, cut: false });
});

for (const [flag, files] of [["1000", 1], ["600000", 2]] as const) {
  test(`TP-46: collect uses the requested ${flag} ms backfill limit`, async (t) => {
    const w = makeWorld(t);
    const at = "2026-09-10T10:00:00Z";
    put(claudeFile(w, "older"), claudeLine({ id: "older", at, model: "claude-sonnet-5-5" }));
    put(claudeFile(w, "old"), claudeLine({ id: "old", at, model: "claude-sonnet-5-5" }));
    let reads = 0;
    const deps = { ...DEPS, nowMs: () => reads++ === 0 ? NOW : NOW + 5000 };

    const run = await cli(w, [...collectArgs(w), "--backfill-ms", flag], { io: { deps } });

    assert.equal(run.code, 0, run.text);
    assert.deepEqual(run.env.data.days_backfill, { ran: true, files, rows: files, cut: files === 1 });
  });
}

test("TP-46: invalid backfill limits and use on another command give usage_error without a write", async (t) => {
  const w = makeWorld(t);
  for (const flag of ["999", "600001", "1000.5", "1e3", "0x3e8", " 1000"]) {
    assert.equal(failureOf(await cli(w, [...collectArgs(w), "--backfill-ms", flag])), "usage_error", flag);
  }
  assert.equal(failureOf(await cli(w, ["doctor", "--backfill-ms", "1000"])), "usage_error");
  assert.equal(existsSync(w.sb.dataDir), false);
});

test("periods: the week starts on the flag, else on the first weekday of the locale", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const weekOf = async (args: readonly string[], locale: string): Promise<[string, string]> => {
    const run = await cli(w, ["status", ...args], { io: { locale } });
    assert.equal(run.code, 0, run.text);
    return [run.env.data.periods.week_start, run.env.data.periods.weeks[0].start];
  };
  assert.deepEqual(await weekOf([], "en-US"), ["sun", "2026-11-01"]);
  assert.deepEqual(await weekOf([], "de-DE"), ["mon", "2026-11-02"]);
  assert.deepEqual(await weekOf(["--week-start", "fri"], "en-US"), ["fri", "2026-10-30"]);
  assert.deepEqual(await weekOf(["--week-start=sat"], "de-DE"), ["sat", "2026-10-31"]);
  const usage = await cli(w, ["usage", "--week-start", "mon"]);
  assert.equal(usage.code, 0, usage.text);
  assert.equal(usage.env.data.periods.week_start, "mon");
  assert.equal(usage.env.data.models.length, 4);
});

test("periods: a week start that is not a weekday, and the flag on another command, are usage errors", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  for (const args of [
    ["status", "--week-start", "funday"],
    ["status", "--week-start", "Mon"],
    ["usage", "--week-start", "1"],
    ["tasks", "--week-start", "sun"],
    ["doctor", "--week-start", "sun"],
    [...collectArgs(w), "--week-start", "sun"],
  ]) {
    const run = await cli(w, args);
    assert.equal(run.code, 2, args.join(" "));
    assert.equal(failureOf(run), "usage_error");
  }
});

test("periods: a status before any collect keeps its not_collected answer, also with a bad week start flag checked first", async (t) => {
  const w = makeWorld(t);
  assert.equal(failureOf(await cli(w, ["status"])), "not_collected");
  assert.equal(failureOf(await cli(w, ["status", "--week-start", "xyz"])), "usage_error");
});

test("periods: a folder with no days file gives empty lists", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  fs.unlinkSync(join(dataDir(w), "days.json"));
  const missing = await cli(w, ["status"], { io: { locale: "en-US" } });
  assert.equal(missing.code, 0, missing.text);
  assert.deepEqual(missing.env.data.periods, { week_start: "sun", days: [], weeks: [], months: [], cut: { days: 0, weeks: 0, months: 0 } });
  assert.equal(missing.env.data.periods_error, null);
});

const USAGE_FIELDS = ["rolling", "rolling_error", "limits"] as const;
const DAY_ROW_FIELDS = new Set<string>([...USAGE_FIELDS, "periods", "periods_error"]);

function withoutDayRowFields(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !DAY_ROW_FIELDS.has(key)));
}

const DAYS_FAULTS: readonly (readonly [string, string, string])[] = [
  ["a damaged days file", "{not json", "store_corrupt"],
  ["a days file with a body of the wrong shape", JSON.stringify({ version: 1, backfilled: true, cutThrough: null, days: [] }), "store_corrupt"],
  ["a days file of a newer version", JSON.stringify({ version: 3, backfilled: true, cutThrough: null, days: {} }), "store_newer"],
  // A read counts a file over its cap as damaged.
  ["a days file over its size cap", " ".repeat(FILE_CAPS.days + 1), "store_corrupt"],
];

for (const [name, text, code] of DAYS_FAULTS) {
  test(`periods and rolling: ${name} gives null and ${code} without a command failure`, async (t) => {
    const w = makeWorld(t);
    seedFixtures(w);
    recordPoints(w, 10, 30);
    await collectOk(w);
    const whole = { status: await dataOf(w, "status"), usage: await dataOf(w, "usage") };
    writeFileSync(join(dataDir(w), "days.json"), text, { mode: 0o600 });

    for (const command of ["status", "usage"] as const) {
      const run = await cli(w, [command]);
      assert.equal(run.code, 0, run.text);
      assert.equal(run.env.ok, true);
      const { periods, periods_error, rolling, rolling_error, limits } = run.env.data;
      assert.deepEqual([periods, periods_error, rolling, rolling_error], [null, code, null, code], command);
      const healthy: readonly LimitJson[] = whole[command].limits;
      const known = healthy.filter((limit) => "five_hour" in limit && (limit.five_hour !== null || limit.seven_day !== null));
      assert.deepEqual(known.map(({ id }) => id), ["claude", "codex"]);
      assert.deepEqual(limits, known.map((limit) => ({ ...limit, use_d30: null })), command);
      assert.deepEqual(withoutDayRowFields(run.env.data), withoutDayRowFields(whole[command]), `${command} keeps all its other fields`);
    }
  });
}

test("a UTC status keeps the Tokyo collect date and counts its tokens in d1", async (t) => {
  const w = makeWorld(t);
  const now = Date.parse("2026-11-02T17:00:00Z");
  const io = { deps: { ...DEPS, nowMs: () => now }, locale: "en-US" };
  // The row is at 16:30 UTC on Nov 2, which is 01:30 on Nov 3 in Tokyo.
  put(claudeFile(w, "sess-a"), claudeLine({ id: "z1", at: "2026-11-02T16:30:00Z", model: "claude-sonnet-5-5", input: 5, output: 6 }), now);
  const tokyo = { io: { ...io, zone: { offsetMs: () => 9 * HOUR_MS } } };
  await collectOk(w, tokyo);
  const local = await dataOf(w, "status", tokyo);
  assert.equal(local.rolling.today, "2026-11-03");
  assert.equal(local.periods.days[0].start, "2026-11-03");
  assert.equal(local.periods.days[0].start_ms, Date.parse("2026-11-02T15:00:00Z"));
  assert.equal(local.periods.days[0].subs.claude.in, 5);
  const utc = await dataOf(w, "status", { io });
  assert.equal(utc.periods.days[0].start, "2026-11-03");
  assert.equal(utc.periods.days[0].start_ms, Date.parse("2026-11-03T00:00:00Z"));
  assert.equal(utc.rolling.today, "2026-11-02");
  assert.deepEqual([utc.rolling.d1.total.in, utc.rolling.d1.total.out], [5, 6]);
});

// Fill the day rows, including 1,200 distinct proxy families in the last 30 days.
function plantWorstPeriods(w: World): void {
  const rows = new DayRows(true);
  const first = cutoffDateOf(UTC, NOW);
  for (let offset = 0; offset < DAYS_HORIZON_DAYS; offset += 1) {
    const date = shiftDate(first, offset);
    for (let model = 0; model < DAYS_MAX_MODELS; model += 1) {
      const name = `model-number-${model}`.padEnd(64, "x");
      rows.add(date, "claude", name, [1_000_000 + model, 20_000, 3_000, 400_000_000, 5_000 + offset], 1);
      rows.add(date, "codex", name, [2_000_000 + model, 0, 0, 300_000_000, 7_000 + offset], 1);
      if (offset >= DAYS_HORIZON_DAYS - 30) {
        const proxy = `vendor/family-${offset}-${model}`.padEnd(64, "x");
        rows.add(date, "proxy", proxy, [3_000_000 + model, 30_000, 3_000, 500_000_000, 100_000_000 + offset], 1);
      }
    }
  }
  const today = localDateOf(UTC, NOW);
  const account = Array.from({ length: ACCOUNT_KEEP_DAYS + 1 }, (_, i): AccountRow => [
    shiftDate(today, i + 1 - ACCOUNT_KEEP_DAYS), ACCOUNT_DAY_TOKENS_MAX,
  ]);
  writeFileSync(join(dataDir(w), "days.json"), JSON.stringify(rows.toJson()), { mode: 0o600 });
  writeFileSync(join(dataDir(w), ACCOUNT_USAGE_FILE), accountText(account), { mode: 0o600 });
}

for (const command of ["status", "usage"] as const) {
  test(`TP-41: ${command} of the worst store with full account usage stays under the output budget`, async (t) => {
    const w = makeWorld(t);
    seedFixtures(w);
    await collectOk(w);
    plantWorstPeriods(w);
    const path = join(dataDir(w), STATUS_FILE);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const [model] = saved.data.models;
    const count = 9_000_000_000_000_000;
    const split = { today: count, week: count, month: count };
    saved.data.models = Array.from({ length: 200 }, (_, i) => ({ ...model,
      name: `claude-opus-5-7-gpt-${i}`.padEnd(64, "x"), subscription: "claude", route: "claude", routes: { claude: split, codex: split },
    }));
    writeFileSync(path, JSON.stringify(saved));

    const run = await cli(w, [command]);

    assert.equal(run.code, 0, run.text.slice(0, 200));
    assert.equal(run.env.data.prices?.unlisted_count, 400);
    assert.equal(run.env.data.prices.unlisted.length, 8);
    assert.ok(Buffer.byteLength(run.text) <= STATUS_OUTPUT_MAX_BYTES, `${Buffer.byteLength(run.text)} bytes`);
    assert.ok(STATUS_OUTPUT_MAX_BYTES < MIB);
    const { periods } = run.env.data;
    assert.equal(periods.days.at(-1)?.subs.codex.account, ACCOUNT_DAY_TOKENS_MAX);
    assert.equal(periods.cut.weeks, 0);
    assert.equal(periods.cut.months, 0);
    assert.ok(periods.months.length >= 13, `${periods.months.length} months`);
    assert.ok(periods.weeks.length >= 57, `${periods.weeks.length} weeks`);
    assert.ok(periods.days.length > 0 && periods.days.length < DAYS_HORIZON_DAYS, `${periods.days.length} days`);
    assert.equal(at(periods.days as { start: string }[], periods.days.length - 1).start, "2026-11-03", "the newest day stays");
  });
}

// A key of the longest size (64 characters) that is different for each index.
function longKey(index: number): string {
  return String(index).padStart(4, "0").padEnd(64, "k");
}

// A raise to a ceiling needs a reason in its PR.
// Codex account fields (total, source, account) add about 300 bytes to the worst-case fixed part.
const FIXED_OUTPUT_CEILING_BYTES = 13 * 16 * 1024 + 256;
// The top-level route rows, model route splits, and task route periods share this budget.
const ROUTES_OUTPUT_CEILING_BYTES = 2 * 1024;
// Eight long model names and marks on eight finished tasks.
const PRICES_OUTPUT_CEILING_BYTES = 2 * 1024;
// Three windows with 16 long family names each, plus the limits.
const USAGE_FIELDS_OUTPUT_CEILING_BYTES = 18 * 1024;
// Up to three guide costs of the longest accepted form in each of 500 rows.
const GUIDES_OUTPUT_CEILING_BYTES = 44 * 1024;
const MIN_PERIOD_ROOM_BYTES = 60 * 1024;
const LONG_PROJECTS = Array.from({ length: 8 }, (_, i) => `alpha${i}`.padEnd(64, "a"));

function plantProjectChecks(path: string): object {
  const snapshot = JSON.parse(readFileSync(path, "utf8"));
  const check = {
    n: 5, hit_rate: 0.8123456789123456, error_factor: 2.123456789123456, bias: 1.123456789123456,
    band_low: 0.4, band_high: 1, width: 2.123456789123456, useful_rate: 0.6123456789123456,
  };
  const projects = Object.fromEntries(LONG_PROJECTS.map((project) => [project, check]));
  snapshot.data.self_check = { ...snapshot.data.self_check, n: 30, projects };
  writeFileSync(path, JSON.stringify(snapshot), { mode: 0o600 });
  return projects;
}

// At 1e-6 JSON keeps five zeros before 17 significant digits: 24 bytes, one more than Number.MAX_VALUE.
const LONGEST_COST = 1.0000000000000002e-6;
const WORST_GUIDE = [LONGEST_COST, LONGEST_COST, LONGEST_COST] as const;

function plantWorstGuides(path: string): void {
  const snapshot = JSON.parse(readFileSync(path, "utf8")) as { readonly data: StatusData };
  const estimates = snapshot.data.estimates.map((row) => ({ ...row, guide_pct: WORST_GUIDE }));
  writeFileSync(path, JSON.stringify({ ...snapshot, data: { ...snapshot.data, estimates } }), { mode: 0o600 });
}

function checkFixedOutput(run: Run, command: string) {
  const fixedData = { ...run.env.data, periods: null, periods_error: null };
  const fixed = Buffer.byteLength(JSON.stringify({ ...run.env, data: fixedData })) + 1;
  const { provider_estimates, provider_queue, self_check_by_provider, ...legacyData } = fixedData;
  assert.equal(Array.isArray(provider_estimates) ? provider_estimates.length : 0, 5 * SYNC_MAX_OPEN_ITEMS);
  assert.equal(provider_queue.length, 4);
  assert.ok(Array.isArray(self_check_by_provider));
  const { rolling, rolling_error, limits, ...withoutUsage } = legacyData;
  assert.ok(rolling && limits, command);
  assert.equal(rolling.d30.models.length, 16);
  assert.equal(rolling.d30.models_other.count, 1_184);
  const beforeUsage = Buffer.byteLength(JSON.stringify({ ...run.env, data: withoutUsage })) + 1;
  const usageBytes = Buffer.byteLength(JSON.stringify(legacyData)) - Buffer.byteLength(JSON.stringify(withoutUsage));
  assert.ok(usageBytes <= USAGE_FIELDS_OUTPUT_CEILING_BYTES, `usage fields: ${usageBytes} bytes`);
  // Route fields extend the output at the top level and in each model and task.
  const { routes, models, tasks, ...rest }: StatusOutputData = withoutUsage;
  const earlier = Buffer.byteLength(JSON.stringify({ ...run.env, data: {
    ...rest,
    models: models.map(({ route, routes, ...model }) => model),
    tasks: tasks.map(({ routes, ...task }) => task),
  } })) + 1;
  const routeBytes = beforeUsage - earlier;
  assert.ok(routeBytes <= ROUTES_OUTPUT_CEILING_BYTES, `route fields: ${routeBytes} bytes`);
  const { prices } = rest;
  const priceBytes = Buffer.byteLength(JSON.stringify(prices)) + ',"prices":'.length + tasks.reduce((bytes, task) =>
    bytes + (task.price_from === undefined ? 0 : Buffer.byteLength(JSON.stringify(task.price_from)) + ',"price_from":'.length), 0);
  assert.ok(priceBytes <= PRICES_OUTPUT_CEILING_BYTES, `price fields: ${priceBytes} bytes`);
  return { fixed, earlier, usageBytes, routeBytes, priceBytes };
}

test("TP-64/132: 500 long project estimates with full guides keep the snapshot and output within their byte budgets", async (t) => {
  const w = makeWorld(t);
  const alpha = "alpha".padEnd(64, "a");
  const beta = "beta".padEnd(64, "b");
  const tags = Object.fromEntries(LONG_PROJECTS.slice(1).map((value, i) => [`alpha${i}`, value]));
  const open = Array.from({ length: SYNC_MAX_OPEN_ITEMS }, (_, index) => ({
    key: longKey(index), tags: { ...tags, project: index % 2 === 0 ? alpha : beta },
  }));
  await syncCostTasks(w, projectCosts(alpha, beta), open, 100);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const collected = statSync(path).size;
  const projects = plantProjectChecks(path);
  const checked = statSync(path).size;
  plantWorstGuides(path);
  const stored = statSync(path).size;
  t.diagnostic(`status.json: ${collected} bytes collected, ${checked} with project checks, ${stored} with full guides`);
  plantWorstPeriods(w);

  for (const command of ["status", "usage"] as const) {
    const run = await cli(w, [command]);
    assert.equal(run.code, 0, run.text.slice(0, 200));
    const { estimates: rows }: StatusData = run.env.data;
    assert.equal(rows.length, SYNC_MAX_OPEN_ITEMS);
    const estimates = rows.map((row) => {
      assert.ok(row.basis !== "none", `${command}: ${row.key} has a range`);
      assert.deepEqual(row.guide_pct, WORST_GUIDE, `${command}: ${row.key} keeps its full guide`);
      return row;
    });
    const { periods, queue, self_check, subscriptions: [, codex] } = run.env.data;
    assert.equal(codex.tokens.month.total, 3 * ACCOUNT_DAY_TOKENS_MAX);
    assert.equal(periods.days.at(-1)?.subs.codex.account, ACCOUNT_DAY_TOKENS_MAX);
    const { fixed, earlier, usageBytes, routeBytes, priceBytes } = checkFixedOutput(run, command);
    const estimatesWithoutGuides = estimates.map(({ guide_pct: _guide, ...row }) => row);
    const guideBytes = Buffer.byteLength(JSON.stringify(estimates)) - Buffer.byteLength(JSON.stringify(estimatesWithoutGuides));
    assert.equal(guideBytes, SYNC_MAX_OPEN_ITEMS * (17 + 3 * 24), "key and punctuation plus three longest costs per row");
    const periodRoom = STATUS_OUTPUT_MAX_BYTES - fixed;
    const output = Buffer.byteLength(run.text);
    t.diagnostic(`${command}: fixed=${fixed}, fixed_with_guides=${earlier}, guides=${guideBytes}, usage=${usageBytes}, routes=${routeBytes}, period_room=${periodRoom}, output=${output}, rows=${[periods.days.length, periods.weeks.length, periods.months.length]}, cut=${JSON.stringify(periods.cut)}`);
    const fixedWithoutGuides = earlier - guideBytes - priceBytes;
    assert.ok(fixedWithoutGuides <= FIXED_OUTPUT_CEILING_BYTES, `fixed part without guides: ${fixedWithoutGuides} bytes`);
    assert.ok(guideBytes <= GUIDES_OUTPUT_CEILING_BYTES, `guide fields: ${guideBytes} bytes`);
    assert.ok(output <= STATUS_OUTPUT_MAX_BYTES, `${command}: ${output} bytes`);
    assert.ok(periods.days.length > 0 && periods.days.length < DAYS_HORIZON_DAYS);
    assert.equal(periods.cut.days, DAYS_HORIZON_DAYS - periods.days.length);
    assert.equal(periods.cut.months, 0);
    assert.ok(periods.weeks.length > 0, "the output keeps recent weeks");
    assert.ok(periodRoom >= MIN_PERIOD_ROOM_BYTES, `${command} period room: ${periodRoom} bytes`);
    assert.deepEqual(self_check.projects, projects);
    assert.deepEqual(estimates.map(({ key, basis_project }) => [key, basis_project]), open.map((item) => [item.key, item.tags.project]));
    assert.equal(queue.count, SYNC_MAX_OPEN_ITEMS, "the queue counts every item");
  }
  assert.ok(collected <= MIB && stored <= MIB, `status.json is ${stored} bytes`);
});

// Days 2026-11-01 and 2026-11-02 beside the collected 2026-11-03.
function plantEarlierDays(w: World): void {
  const rows = loadDayRows(dataDir(w), DEPS);
  assert.ok(rows.ok);
  for (const date of ["2026-11-01", "2026-11-02"]) rows.value.add(date, "claude", "claude-sonnet-5-5", [1, 0, 0, 0, 1], 1);
  writeFileSync(join(dataDir(w), "days.json"), JSON.stringify(rows.value.toJson()), { mode: 0o600 });
}

function fullFlags(run: Run): [string, boolean][] {
  return run.env.data.periods.days.map((day: { start: string; full: boolean }) => [day.start, day.full]);
}

test("periods: a day that ended after the last collect is not full, though it ended before the status", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  plantEarlierDays(w);
  const later: FsDeps = { ...DEPS, nowMs: () => NOW + 2 * DAY_MS };

  const run = await cli(w, ["status"], { io: { deps: later } });

  assert.equal(run.code, 0, run.text);
  // The collect ended on Nov 3 at 12:00: Nov 2 was over by then, Nov 3 was not.
  assert.deepEqual(fullFlags(run), [
    ["2026-11-01", false],
    ["2026-11-02", true],
    ["2026-11-03", false],
    ["2026-11-04", false],
    ["2026-11-05", false],
  ]);
});

test("periods: no row is full while the last collect left a backlog", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  const partial = await cli(w, collectArgs(w), { io: { budget: { bytes: 1, ms: DEFAULT_BUDGET.ms } } });
  assert.equal(partial.code, 0, partial.text);
  assert.equal(partial.env.data.state, "counting");
  plantEarlierDays(w);
  const later: FsDeps = { ...DEPS, nowMs: () => NOW + 2 * DAY_MS };

  const run = await cli(w, ["status"], { io: { deps: later } });

  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.collect.state, "counting");
  assert.deepEqual(fullFlags(run).map(([, full]) => full), [false, false, false, false, false]);
});

// ---------------------------------------------------------------------------
// Empty states (TP-18)
// ---------------------------------------------------------------------------

test("empty states: no Claude samples, a missing Codex root and no calibration all answer ok", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "sess-a"), fixtureText("claude-basic.jsonl"));
  const run = await cli(w, ["collect", "--claude-root", w.claude, "--codex-root", w.sb.path("no-codex")]);
  assert.equal(run.code, 0, run.text);
  const [claude, codex] = (await dataOf(w, "status")).subscriptions;
  assert.equal(claude.root, "ok");
  assert.equal(codex.root, "root_missing");
  assert.equal(claude.quota.source, "none");
  assert.deepEqual(claude.quota.unknown, { five_hour: "missing", seven_day: "missing" });
  assert.equal(claude.calibration, null);
  assert.equal(codex.calibration, null);
  assert.equal(claude.forecast, null);
});

test("empty states: both roots missing is still ok", async (t) => {
  const w = makeWorld(t);
  const run = await cli(w, ["collect", "--claude-root", w.sb.path("none-a"), "--codex-root", w.sb.path("none-b")]);
  assert.equal(run.code, 0, run.text);
  const status = await dataOf(w, "status");
  assert.deepEqual(status.subscriptions.map((s: { root: string }) => s.root), ["root_missing", "root_missing"]);
  assert.equal(status.collect.state, "ok");
});

test("the default roots come from the home folder", async (t) => {
  const w = makeWorld(t);
  put(join(w.sb.home, ".claude", "projects", "-work-proj", "sess-a.jsonl"), fixtureText("claude-basic.jsonl"));
  put(join(w.sb.home, ".codex", "sessions", "2026", "11", "03", "rollout-a.jsonl"), fixtureText("codex-basic.jsonl"));
  const run = await cli(w, ["collect"]);
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.counters.files, 2);
  assert.deepEqual(run.env.data.counters.roots, { claude: "scanned", codex: "scanned", cursor: "missing", kimi: "missing" });
});

test("TP-39: Cursor root uses the flag, an absolute cache path, or the home cache", async (t) => {
  const w = makeWorld(t);
  const flag = w.sb.path("explicit");
  const cache = w.sb.path("cache");
  const roots = [flag, join(cache, "subswitch", "cursor-usage"), join(w.sb.home, ".cache", "subswitch", "cursor-usage")];
  for (const [index, root] of roots.entries()) {
    for (let port = 1; port <= index + 1; port += 1) {
      const file = join(root, String(port), "cursor-usage.jsonl");
      mkdirSync(dirname(assertGuarded(file)), { recursive: true, mode: 0o700 });
      put(file, "{}\n");
      chmodSync(file, 0o600);
    }
  }

  assert.ok(parseArgs(["doctor", `--cursor-root=${flag}`]).ok);
  assert.equal(parseArgs(["status", "--cursor-root", flag]).ok, false);
  for (const [args, cacheHome, expected] of [
    [["--cursor-root", flag], cache, 1],
    [[], cache, 2],
    [[], "relative", 3],
  ] as const) {
    const env = { ...w.sb.env, XDG_CACHE_HOME: cacheHome };
    const run = await cli(w, [...collectArgs(w), ...args], { io: { env } });
    assert.equal(run.code, 0, run.text);
    assert.equal(run.env.data.counters.files, expected);
  }
});

test("a scan that stops at its budget shows counting with the progress, and a later pass finishes", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  const first = await collectOk(w, { io: { budget: { bytes: 1500, ms: 20_000 } } });
  assert.equal(first.data.state, "counting");
  assert.ok(first.data.progress_pct > 0 && first.data.progress_pct < 100, String(first.data.progress_pct));
  const counting = (await dataOf(w, "status")).collect;
  assert.deepEqual(counting, { at: NOW, state: "counting", progress_pct: first.data.progress_pct });
  for (let pass = 0; pass < 20 && (await dataOf(w, "status")).collect.state === "counting"; pass += 1) {
    await collectOk(w, { io: { budget: { bytes: 1500, ms: 20_000 } } });
  }
  assert.deepEqual((await dataOf(w, "status")).collect, { at: NOW, state: "ok", progress_pct: 100 });
});

// ---------------------------------------------------------------------------
// Calibration, tasks and estimates
// ---------------------------------------------------------------------------

test("a rough calibration shows with its confidence and the label", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  recordPoints(w, 5, 10);
  await collectOk(w);
  const calibration = (await dataOf(w, "status")).subscriptions[0].calibration;
  assert.equal(calibration.confidence, "rough");
  assert.equal(calibration.intervals, 0);
  assert.equal(calibration.label, "local use only");
  assert.ok(Math.abs(calibration.per_pct_weighted - CLAUDE_FIXTURE_WEIGHTED / 10) < 1e-6);
});

const SYNC_BODY = JSON.stringify({
  windows: [
    { label: "T-DONE", start: "2026-11-03T07:00:00Z", end: "2026-11-03T09:00:00Z", match: { folders: ["/work/alpha"] }, tags: { type: "feature" } },
    { label: "T-OPEN", start: "2026-11-03T07:30:00Z", match: { folders: ["/work/beta"] }, tags: { type: "bug" } },
  ],
  open: [
    { key: "I-1", tags: { type: "feature" } },
    { key: "I-2", tags: {} },
  ],
});

const COLLISION_BODY = JSON.stringify({
  windows: [
    { label: "T-1", start: "2026-11-03T07:00:00Z", end: "2026-11-03T09:00:00Z", match: { folders: ["/work/a-b"] }, tags: {} },
    { label: "T-2", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/a/b"] }, tags: {} },
  ],
  open: [],
});
const COLLISION_WARNING =
  'tokenmeter: warning: 1 folder key comes from 2 or more different paths (windows T-1, T-2). Their rows merge. See https://github.com/dean0x/tokenmeter/blob/main/docs/estimates.md#the-folder-match\n';

test("tasks sync: a folder collision gives the collisions field, one warning line on stderr, and exit 0", async (t) => {
  const w = makeWorld(t);
  const synced = await cli(w, ["tasks", "sync"], { stdin: COLLISION_BODY });
  assert.equal(synced.code, 0, synced.text);
  assert.equal(synced.text.split("\n").length, 2, "one line of JSON on stdout");
  assert.deepEqual(synced.env.data.collisions, { keys: 1, windows: ["T-1", "T-2"] });
  assert.equal(synced.stderr, COLLISION_WARNING);
});

// The bin reads the real clock, so its windows are open: an open window never leaves the horizon.
const OPEN_COLLISION_BODY = JSON.stringify({
  windows: [
    { label: "T-1", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/a-b"] }, tags: {} },
    { label: "T-2", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/a/b"] }, tags: {} },
  ],
  open: [],
});

test("tasks sync: the bin writes the collision warning to stderr and keeps stdout one line of JSON", async (t) => {
  const w = makeWorld(t);
  const run = await runBin(["tasks", "sync"], w.sb.env, OPEN_COLLISION_BODY);
  assert.equal(run.code, 0, run.stdout);
  assert.equal(run.stderr, COLLISION_WARNING);
  assert.equal(run.stdout.split("\n").length, 2, "one line of JSON on stdout");
  const env = JSON.parse(run.stdout) as Envelope;
  assert.deepEqual(env.data.collisions, { keys: 1, windows: ["T-1", "T-2"] });
  const clean = await runBin(["tasks", "sync"], w.sb.env, SYNC_BODY);
  assert.equal(envelopeOf(clean).data.collisions.keys, 0);
});

test("tasks: sync, then collect, then status shows the open and the finished task with shares", async (t) => {
  const w = makeWorld(t);
  seedClaude(w);
  recordPoints(w, 5, 10);
  const synced = await cli(w, ["tasks", "sync"], { stdin: SYNC_BODY });
  assert.equal(synced.code, 0, synced.text);
  assert.deepEqual(synced.env.data, { windows: 2, open: 2, refused: { windows: 0, open: 0, features: 0 }, expired: 0, collisions: { keys: 0, windows: [] } });
  assert.equal(synced.stderr, "", "no warning without a collision");
  const done = await collectOk(w);
  assert.equal(done.data.counters.tasks_frozen, 1);

  const status = await dataOf(w, "status");
  const perPct = CLAUDE_FIXTURE_WEIGHTED / 10;
  assert.deepEqual(status.tasks.map((task: { label: string; open: boolean }) => [task.label, task.open]), [
    ["T-OPEN", true],
    ["T-DONE", false],
  ]);
  const [open, finished] = status.tasks;
  assert.equal(open.end, null);
  assert.equal(open.start, Date.parse("2026-11-03T07:30:00Z"));
  assert.deepEqual(open.tags, { type: "bug" });
  assert.equal(open.shared, false);
  assert.equal(open.shares.length, 1);
  assert.equal(open.shares[0].subscription, "claude");
  assert.ok(Math.abs(open.shares[0].weighted - OPUS_BETA_WEIGHTED) < 1e-6);
  assert.ok(Math.abs(open.shares[0].pct - OPUS_BETA_WEIGHTED / perPct) < 1e-6);
  assert.equal(finished.end, Date.parse("2026-11-03T09:00:00Z"));
  assert.ok(Math.abs(finished.shares[0].pct - SONNET_ALPHA_WEIGHTED / perPct) < 1e-6);
  // Under 3 finished tasks there is no basis for an estimate.
  assert.deepEqual(status.estimates, [
    { key: "I-1", subscription: "claude", basis: "none", basis_name: "none" },
    { key: "I-2", subscription: "claude", basis: "none", basis_name: "none" },
  ]);
  assert.deepEqual((await dataOf(w, "tasks")).tasks, status.tasks);
});

test("tasks: without a calibration a share has no percent", async (t) => {
  const w = makeWorld(t);
  seedClaude(w);
  await cli(w, ["tasks", "sync"], { stdin: SYNC_BODY });
  await collectOk(w);
  const tasks = (await dataOf(w, "tasks")).tasks;
  assert.equal(tasks.length, 2);
  for (const task of tasks) {
    assert.equal(task.shares[0].pct, null);
    assert.ok(task.shares[0].weighted > 0);
  }
});

// --- the shares of a task inside the periods, and the pool ---

const POOL_ENV = { TOKENMETER_POOL: "combined", TOKENMETER_POOL_WEIGHTS: "claude=0.5,codex=1" };

function withEnv(w: World, extra: Readonly<Record<string, string>>): Partial<CliIo> {
  return { env: { ...w.sb.env, ...extra } };
}

async function collectedTasks(t: TestContext): Promise<World> {
  const w = makeWorld(t);
  seedClaude(w);
  recordPoints(w, 5, 10);
  const synced = await cli(w, ["tasks", "sync"], { stdin: SYNC_BODY });
  assert.equal(synced.code, 0, synced.text);
  await collectOk(w);
  return w;
}

test("tasks: a share has its tokens inside today, the week and the month, and its part of the seven day percent", async (t) => {
  const w = await collectedTasks(t);
  const [open, finished] = (await dataOf(w, "status")).tasks;
  assert.deepEqual(Object.keys(open.shares[0]), [
    "subscription",
    "weighted",
    "raw",
    "pct",
    "today_weighted",
    "week_weighted",
    "month_weighted",
    "week_pct",
  ]);
  assert.equal(open.shares[0].raw, OPUS_BETA_RAW);
  assert.equal(finished.shares[0].raw, SONNET_ALPHA_RAW);
  for (const field of ["today_weighted", "week_weighted", "month_weighted"]) {
    assert.ok(Math.abs(open.shares[0][field] - OPUS_BETA_WEIGHTED) < 1e-6, field);
    assert.ok(Math.abs(finished.shares[0][field] - SONNET_ALPHA_WEIGHTED) < 1e-6, `finished ${field}`);
  }
  // The seven day percent is 10 and the week holds both fixture rows.
  assert.ok(Math.abs(open.shares[0].week_pct - (OPUS_BETA_WEIGHTED / CLAUDE_FIXTURE_WEIGHTED) * 10) < 1e-6);
  assert.ok(Math.abs(finished.shares[0].week_pct - (SONNET_ALPHA_WEIGHTED / CLAUDE_FIXTURE_WEIGHTED) * 10) < 1e-6);
  assert.ok(open.shares[0].week_pct + finished.shares[0].week_pct <= 10 + 1e-9);
  assert.equal(open.pool_pct, null);
});

test("tasks: a finished task with no open window still has its tokens inside the periods", async (t) => {
  const w = makeWorld(t);
  seedClaude(w);
  recordPoints(w, 5, 10);
  const body = JSON.stringify({ windows: [JSON.parse(SYNC_BODY).windows[0]], open: [] });
  assert.equal((await cli(w, ["tasks", "sync"], { stdin: body })).code, 0);
  await collectOk(w);
  const [finished] = (await dataOf(w, "status")).tasks;
  assert.equal(finished.open, false);
  assert.ok(Math.abs(finished.shares[0].week_weighted - SONNET_ALPHA_WEIGHTED) < 1e-6);
  assert.ok(Math.abs(finished.shares[0].today_weighted - SONNET_ALPHA_WEIGHTED) < 1e-6);
});

test("tasks: rows from today, from earlier in the week and from last month give a share three different period totals", async (t) => {
  const w = makeWorld(t);
  // NOW is 2026-11-03T12:00Z. The Claude week is 10-30T12:00 to 11-06T12:00 and the month starts on 11-01.
  // So the last row is inside the week, but outside the month.
  put(
    claudeFile(w, "sess-periods"),
    [
      claudeLine({ id: "today", at: "2026-11-03T08:00:00Z", model: "claude-sonnet-5-5", input: 1000 }),
      claudeLine({ id: "yesterday", at: "2026-11-02T10:00:00Z", model: "claude-sonnet-5-5", input: 200 }),
      claudeLine({ id: "last-month", at: "2026-10-31T10:00:00Z", model: "claude-sonnet-5-5", input: 30 }),
    ].join(""),
  );
  recordPoints(w, 5, 10);
  const window = { label: "T-ALL", start: "2026-10-30T13:00:00Z", end: "2026-11-03T09:00:00Z", match: { folders: ["/work/alpha"] }, tags: {} };
  const synced = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows: [window], open: [] }) });
  assert.equal(synced.code, 0, synced.text);
  await collectOk(w);

  const status = await dataOf(w, "status");
  const { today, week, month } = status.subscriptions[0].tokens;
  const expected = [today.weighted, week.weighted, month.weighted];
  assert.equal(new Set(expected).size, 3, "the three periods hold different totals");
  const [finished] = status.tasks;
  assert.equal(finished.open, false);
  const share = finished.shares[0];
  // The task holds every row, so each period of the share is the period of the subscription.
  assert.deepEqual([share.today_weighted, share.week_weighted, share.month_weighted], expected);
  assert.equal(share.week_weighted, share.weighted);
  assert.deepEqual((await dataOf(w, "tasks")).tasks, status.tasks);
});

test("tasks: the week percent follows the latest Claude reading, with no new collect, and tasks agrees with status", async (t) => {
  const w = await collectedTasks(t);
  recordPoints(w, 5, 20);
  const status = await dataOf(w, "status");
  assert.ok(Math.abs(status.tasks[0].shares[0].week_pct - (OPUS_BETA_WEIGHTED / CLAUDE_FIXTURE_WEIGHTED) * 20) < 1e-6);
  assert.deepEqual((await dataOf(w, "tasks")).tasks, status.tasks);
});

test("tasks: a Claude reading of the next week gives no week percent until a collect reads that week", async (t) => {
  const w = await collectedTasks(t);
  // The week of the snapshot has ended. The new reading is of the next week, with other tokens.
  const later = WEEK_RESET + HOUR_MS;
  const io = { deps: { ...DEPS, nowMs: () => later } };
  recordQuota(w, { five_hour: point(5, later + 2 * HOUR_MS), week: point(20, WEEK_RESET + 7 * DAY_MS) }, later);
  const status = await cli(w, ["status"], { io });
  assert.equal(status.code, 0, status.text);
  assert.equal(status.env.data.subscriptions[0].quota.seven_day.pct, 20);
  for (const task of status.env.data.tasks) assert.equal(task.shares[0].week_pct, null);
  assert.deepEqual((await cli(w, ["tasks"], { io })).env.data.tasks, status.env.data.tasks);
});

test("pool: a Codex seven day percent of a week that has ended does not count in used_pct", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  recordPoints(w, 5, 10);
  await collectOk(w);
  const later = CODEX_WEEK_RESET + HOUR_MS;
  recordQuota(w, { five_hour: point(5, later + 2 * HOUR_MS), week: point(10, later + 3 * DAY_MS) }, later);
  const run = await cli(w, ["status"], { io: { ...withEnv(w, POOL_ENV), deps: { ...DEPS, nowMs: () => later } } });
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data.pool, {
    mode: "combined", weights: { claude: 0.5, codex: 1 }, used_pct: null, included_weight: 0.5,
    excluded: [{ id: "codex", reason: "missing" }],
  });
});

test("tasks: a finished task whose window a later sync left out has no period tokens and no week percent", async (t) => {
  const w = makeWorld(t);
  seedClaude(w);
  // A task that ended before the month began, with its own tokens.
  put(claudeFile(w, "sess-old"), claudeLine({ id: "old", at: "2026-10-26T10:00:00Z", model: "claude-sonnet-5-5", input: 1000 }));
  recordPoints(w, 5, 10);
  const { windows } = JSON.parse(SYNC_BODY);
  const old = { label: "T-OLD", start: "2026-10-26T09:00:00Z", end: "2026-10-26T11:00:00Z", match: { folders: ["/work/alpha"] }, tags: {} };
  const first = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows: [windows[0], old], open: [] }) });
  assert.equal(first.code, 0, first.text);
  await collectOk(w);
  const kept = (await dataOf(w, "status")).tasks;
  assert.deepEqual(kept.map((task: { label: string }) => task.label), ["T-DONE", "T-OLD"]);
  assert.ok(kept[0].shares[0].week_pct > 0, "the window is known: the task has its part of the week");

  // The next sync leaves both finished windows out. The history keeps their totals only.
  const second = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows: [], open: [] }) });
  assert.equal(second.code, 0, second.text);
  await collectOk(w);
  const gone = (await dataOf(w, "status")).tasks;
  assert.deepEqual(gone.map((task: { label: string }) => task.label), ["T-DONE", "T-OLD"]);
  // T-DONE ended today: its tokens inside the periods are not known any more, and 0 would be false.
  const [done, oldest] = gone.map((task: { shares: Array<Record<string, unknown>> }) => task.shares[0]);
  assert.deepEqual([done.today_weighted, done.week_weighted, done.month_weighted, done.week_pct], [null, null, null, null]);
  assert.equal(done.weighted, kept[0].shares[0].weighted);
  assert.equal(done.pct, kept[0].shares[0].pct);
  // T-OLD ended before today, the week and the month: its tokens inside them are 0 whatever the window.
  assert.deepEqual([oldest.today_weighted, oldest.week_weighted, oldest.month_weighted, oldest.week_pct], [0, 0, 0, 0]);
  assert.deepEqual((await dataOf(w, "tasks")).tasks, gone);
});

test("tasks: a snapshot from an older build has no period tokens, and status still answers", async (t) => {
  const w = await collectedTasks(t);
  const path = join(dataDir(w), "status.json");
  const body = JSON.parse(readFileSync(path, "utf8"));
  delete body.data.pool;
  for (const task of body.data.tasks) {
    delete task.pool_pct;
    for (const share of task.shares) for (const field of ["raw", "today_weighted", "week_weighted", "month_weighted", "week_pct"]) delete share[field];
  }
  writeFileSync(path, JSON.stringify(body));
  const status = await dataOf(w, "status");
  assert.deepEqual(status.pool, { mode: "separate" });
  const share = status.tasks[0].shares[0];
  assert.deepEqual([share.raw, share.today_weighted, share.week_weighted, share.month_weighted, share.week_pct], [0, 0, 0, 0, null]);
});

// --- estimates from tasks of different costs ---

interface CostTask {
  readonly label: string;
  // The row has this input count and one output token.
  readonly cost: number;
  readonly model?: string;
  readonly tags?: Readonly<Record<string, string>>;
  readonly features?: Readonly<Record<string, number>>;
  // A running task has an open window.
  readonly running?: boolean;
  // When the window starts, if not at 07:00.
  readonly startAt?: string;
  // When the window ends, if not at 09:00. A window that ended less than the
  // freeze delay before NOW is not frozen by the collect.
  readonly endAt?: string;
}

const ROW_OUTPUT_WEIGHTED = 5;

function weightedOf(task: CostTask): number {
  return task.cost + ROW_OUTPUT_WEIGHTED;
}

// One Claude row and one window for each task, each in its own folder, so the
// tasks share no tokens. Returns the windows to sync.
function seedCostTasks(w: World, tasks: readonly CostTask[]): object[] {
  const rows = tasks.map((task, index) => {
    const at = task.startAt === undefined ? "2026-11-03T08:00:00Z" : new Date(Date.parse(task.startAt) + MINUTE_MS).toISOString();
    return claudeLine({ id: `cost${index}`, at, model: task.model ?? "claude-opus-5-6", cwd: `/work/c${index}`, input: task.cost });
  });
  put(claudeFile(w, "sess-costs"), rows.join(""));
  return tasks.map((task, index) => ({
    label: task.label,
    start: task.startAt ?? "2026-11-03T07:00:00Z",
    ...(task.running === true ? {} : { end: task.endAt ?? "2026-11-03T09:00:00Z" }),
    match: { folders: [`/work/c${index}`] },
    tags: task.tags ?? {},
    features: task.features ?? {},
  }));
}

// Seeds the rows and the quota, then syncs the windows and the open items.
async function syncCostTasks(w: World, tasks: readonly CostTask[], open: readonly object[], weekPct = 10): Promise<void> {
  const windows = seedCostTasks(w, tasks);
  recordPoints(w, 5, weekPct);
  const stdin = JSON.stringify({ windows, open });
  assert.ok(Buffer.byteLength(stdin) <= SYNC_MAX_BYTES);
  const synced = await cli(w, ["tasks", "sync"], { stdin });
  assert.equal(synced.code, 0, synced.text);
  assert.equal(synced.env.data.windows, tasks.length);
}

const THREE_COSTS: readonly CostTask[] = [1000, 2000, 4000].map((cost, index): CostTask => ({ label: `T${index + 1}`, cost }));

test("status and estimate use the saved price of tasks with a double date suffix", async (t) => {
  const w = makeWorld(t);
  const items = [{ key: "queued", tags: {} }];
  await syncCostTasks(w, THREE_COSTS.map((task) => ({ ...task, model: "claude-haiku-5-5-2025-2026" })), items);
  assert.equal((await collectOk(w)).data.counters.tasks_frozen, 3);
  const path = join(dataDir(w), TASK_HISTORY_FILE);
  const saved = readFileSync(path, "utf8");
  const { tasks, estimates } = await dataOf(w, "status");
  assert.deepEqual(tasks.map((task: StatusData["tasks"][number]) => task.shares[0]?.weighted), [25.125, 50.125, 100.125]);
  assert.ok(sessionHistory(w).every(({ models }) => models?.claude?.has("claude-haiku-5-5-2025")));
  const direct = await dataOf(w, "estimate", { stdin: JSON.stringify({ items }) });
  assert.deepEqual(direct.estimates, estimates);
  near(estimates[0]?.typical_pct * await perPctOf(w), 50.125, "typical cost");
  assert.ok(readFileSync(path, "utf8") === saved, "status and estimate must not rewrite history");
});

test("synced task and estimate rows match the pre-session-task release", async (t) => {
  const w = makeWorld(t);
  const items = [{ key: "queued", tags: {} }];
  await syncCostTasks(w, THREE_COSTS, items);
  put(claudeFile(w, "sess-unsynced"), claudeLine({ id: "unsynced", at: "2026-11-03T11:30:00Z", model: "claude-opus-5-6", input: 100 }));
  await collectOk(w);

  const { tasks, estimates } = await dataOf(w, "status");
  const direct = await dataOf(w, "estimate", { stdin: JSON.stringify({ items }) });
  // These rows come from the same fixture on main before session tasks.
  const baselineTasks = [1.4115168539325842, 2.816011235955056, 5.625].map((pct, i) => {
    const { label, cost } = at(THREE_COSTS, i);
    const weighted = cost + 5;
    return {
      label, tags: {}, open: false, start: 1793689200000, end: 1793696400000, shared: false, price_from: "list",
      shares: [{ subscription: "claude", weighted, raw: cost + 1, pct,
        today_weighted: weighted, week_weighted: weighted, month_weighted: weighted, week_pct: pct }],
      pool_pct: null, routes: { proxy: { today_weighted: 0, week_weighted: 0, month_weighted: 0 } },
    };
  });
  const baselineEstimates = [{
    key: "queued", subscription: "claude", basis: "wide", basis_name: "all", count: 3,
    low_pct: 1.6924157303370786, high_pct: 5.063202247191011,
    raw_low: 1202.5960099750623, raw_high: 3597.8079800498754,
    typical_pct: 2.816011235955056, budget_pct: 4.501404494382022, guide_pct: null, basis_project: null,
  }];
  assert.deepEqual(tasks, baselineTasks);
  assert.deepEqual(estimates, baselineEstimates);
  assert.deepEqual(direct.estimates, baselineEstimates);
});

function projectCosts(alpha: string, beta: string): readonly CostTask[] {
  return [alpha, beta].flatMap((project, group) => Array.from({ length: 9 }, (_, index) => ({
    label: `T${group}-${index}`, cost: (1_000 + 10 * index) * (group === 0 ? 1 : 100), tags: { project },
  })));
}

test("TP-116/118/123: status and estimate show the project basis, and an unchanged collect does not log it again", async (t) => {
  const w = makeWorld(t);
  const items = [{ key: "A", tags: { project: "alpha" } }, { key: "B", tags: { repo: "beta" } }, { key: "C", tags: {} }];
  await syncCostTasks(w, projectCosts("alpha", "beta"), items, 100);
  await collectOk(w);

  const status = await dataOf(w, "status");
  const estimate = await cli(w, ["estimate"], { stdin: JSON.stringify({ items }) });
  assert.equal(estimate.code, 0, estimate.text);
  assert.deepEqual(estimate.env.data.estimates, status.estimates);
  assert.deepEqual(
    status.estimates.map((row: Record<string, unknown>) => [row.key, row.basis, row.basis_name, Object.entries(row).at(-1)]),
    items.map(({ key }, i) => [key, "wide", "all", ["basis_project", ["alpha", "beta", null][i]]]),
  );
  const lines = storedLines(w);
  assert.deepEqual(lines.map((line) => line["basis_project"]), ["alpha", "beta", null]);
  await collectOk(w);
  assert.deepEqual(storedLines(w), lines);
});

test("status and estimate show the same shifted shared range and past costs", async (t) => {
  const w = makeWorld(t);
  const items = [{ key: "A", tags: { repo: "alpha" } }, { key: "B", tags: {} }];
  const [low, middle, high] = [1000, 2000, 4000];
  const seed = [low, middle, high];
  const tagged = [high, middle, low, low, middle, middle, high, high, high];
  const untagged = [
    low, low, low, low, low, low, low, low,
    middle, middle, middle, middle,
    high, high, high, high, high, high,
  ];
  const tasks = [...seed, ...tagged, ...untagged].map((cost, i): CostTask => {
    const start = NOW - (i < seed.length ? 4 : 2) * HOUR_MS;
    return {
      label: `T${String(i).padStart(2, "0")}`, cost: cost - ROW_OUTPUT_WEIGHTED,
      tags: i >= seed.length && i < seed.length + tagged.length ? { repo: "alpha" } : {},
      startAt: new Date(start).toISOString(), endAt: new Date(start + 5 * MINUTE_MS).toISOString(),
    };
  });
  await syncCostTasks(w, tasks, items, 100);
  await collectOk(w);

  const status = await dataOf(w, "status");
  const estimate = await cli(w, ["estimate"], { stdin: JSON.stringify({ items }) });
  assert.equal(estimate.code, 0, estimate.text);
  const [shifted, shared]: StatusData["estimates"] = status.estimates;
  assert.ok(shifted?.basis === "wide" && shared?.basis === "wide");
  assert.deepEqual([shifted.basis_name, shared.basis_name, shifted.basis_project], ["all", "all", null]);

  // All targets use only the three seeds and predict middle. The pool median
  // error is zero. Alpha has two low and four high errors, for a sum of log(4).
  const factor = (high / middle) ** (2 / (tagged.length + 9));
  for (const field of ["low_pct", "typical_pct", "budget_pct", "high_pct"] as const) {
    const base = shared[field];
    const value = shifted[field];
    assert.ok(base !== null && value !== null, field);
    near(value / base, factor, field);
  }
  const perPct = status.subscriptions[0].calibration.per_pct_weighted;
  assert.deepEqual(shifted.guide_pct, tagged.slice(0, 3).map((cost) => cost / perPct));
  const [direct]: StatusData["estimates"] = estimate.env.data.estimates;
  assert.ok(direct?.basis === "wide");
  assert.deepEqual(direct.guide_pct, shifted.guide_pct);
  assert.deepEqual(estimate.env.data.estimates, status.estimates);
});

function near(actual: number, expected: number, message: string): void {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${message}: ${actual} is not near ${expected}`);
}

async function perPctOf(w: World): Promise<number> {
  return (await dataOf(w, "status")).subscriptions[0].calibration.per_pct_weighted;
}

test("tasks: an estimate from an older snapshot has no raw range and no basis name, and status shows them as null", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, [{ key: "A", tags: { type: "bug" } }, { key: "B", tags: { type: "doc" } }]);
  await collectOk(w);
  const current = (await dataOf(w, "status")).estimates;
  assert.deepEqual(current.map((e: { basis: string; basis_name: string }) => [e.basis, e.basis_name]), [["wide", "all"], ["wide", "all"]]);
  assert.ok(current.every((row: Record<string, unknown>) => row.basis_project === null && !Object.hasOwn(row, "folder")));
  assert.ok(current[0].raw_low > 0 && current[0].raw_high >= current[0].raw_low);

  const path = join(dataDir(w), "status.json");
  const body = JSON.parse(readFileSync(path, "utf8"));
  for (const item of body.data.estimates) {
    delete item.raw_low;
    delete item.raw_high;
    delete item.basis_name;
  }
  writeFileSync(path, JSON.stringify(body));
  const older = (await dataOf(w, "status")).estimates;
  for (const [index, item] of older.entries()) {
    assert.deepEqual([item.raw_low, item.raw_high, item.basis_name], [null, null, null], item.key);
    assert.deepEqual(Object.keys(item), Object.keys(current[index]), item.key);
    assert.equal(item.basis, current[index].basis, item.key);
    assert.equal(item.low_pct, current[index].low_pct, item.key);
    assert.equal(item.count, current[index].count, item.key);
  }
});

// --- the compatibility pin: what a reader of the status written before the estimator change still finds ---

// The keys of the status before the change, in order. The change adds keys and moves none.
const OLD_TOP_KEYS = ["version", "written_at", "collect", "subscriptions", "models", "tasks", "estimates", "self_check", "pool", "periods", "periods_error"];
const OLD_ESTIMATE_KEYS = ["key", "subscription", "basis", "basis_name", "low_pct", "high_pct", "raw_low", "raw_high", "count"];
const OLD_SELF_CHECK_KEYS = ["n", "hit_rate", "error_factor", "bias", "band_low", "band_high", "stages"];
const NEW_SELF_CHECK_KEYS = ["width", "useful_rate", "under_floor", "projects"];
const QUEUE_KEYS = ["count", "expected_pct", "low_pct", "high_pct", "likely_low_pct", "likely_high_pct", "spent_pct"];

test("TP-60: three finished tasks and two open items: each row keeps its old keys and values in order, then gets typical_pct and budget_pct", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const perPct = await perPctOf(w);
  const { estimates } = await dataOf(w, "status");

  // The three costs are 1005, 2005 and 4005 weighted tokens (the cost plus 5 for the output token). The percentile
  // is linear at the place p * (n - 1), here 2p. P10 is at 0.2: 1005 + 0.2 * 1000 = 1205. P90 is at 1.8: 2005 + 0.8 * 2000
  // = 3605. P50 is at 1: 2005. P80 is at 1.6: 2005 + 0.6 * 2000 = 3205.
  assert.deepEqual(estimates.map((row: { key: string }) => row.key), ["A", "B"]);
  for (const row of estimates) {
    assert.deepEqual(Object.keys(row), [...OLD_ESTIMATE_KEYS, "typical_pct", "budget_pct", "guide_pct", "basis_project"], row.key);
    assert.deepEqual([row.subscription, row.basis, row.basis_name, row.count], ["claude", "wide", "all", 3], row.key);
    near(row.low_pct, 1205 / perPct, `${row.key} low`);
    near(row.high_pct, 3605 / perPct, `${row.key} high`);
    assert.ok(row.raw_high >= row.raw_low && row.raw_low > 0, `${row.key} raw`);
    near(row.typical_pct, 2005 / perPct, `${row.key} typical`);
    near(row.budget_pct, 3205 / perPct, `${row.key} budget`);
  }
});

test("TP-61: the top level and the self_check keep the keys of the earlier status in order, and the new keys are only added", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const perPct = await perPctOf(w);
  const data = await dataOf(w, "status");

  const top = Object.keys(data);
  const added = new Set<string>(["queue", "queue_by_source", "routes", "prices", ...USAGE_FIELDS, "provider_estimates", "provider_queue", "self_check_by_provider"]);
  assert.deepEqual(top.filter((key) => !added.has(key)), OLD_TOP_KEYS);
  assert.equal(top.indexOf("queue"), top.indexOf("pool") + 1, "queue comes right after pool");
  assert.deepEqual([data.version, data.written_at, data.collect, data.pool, data.periods_error], [2, NOW, { at: NOW, state: "ok", progress_pct: 100 }, { mode: "separate" }, null]);

  const checkKeys = Object.keys(data.self_check);
  assert.deepEqual(checkKeys.filter((key) => !NEW_SELF_CHECK_KEYS.includes(key)), OLD_SELF_CHECK_KEYS);
  assert.deepEqual(checkKeys, ["n", "hit_rate", "error_factor", "bias", "band_low", "band_high", "width", "useful_rate", "under_floor", "stages", "projects"]);
  assert.deepEqual(data.self_check, unscored(0), "no task was scored yet: the old numbers and the two new ones are null, the stages are empty");

  // Two items with no cost so far, each one drawn from the three costs: the mean of the pool is 7015 / 3, and the
  // items sum to 14030 / 3. No item has a cost so far.
  const { queue } = data;
  assert.deepEqual(Object.keys(queue), QUEUE_KEYS);
  assert.equal(queue.count, 2);
  near(queue.expected_pct, 14030 / 3 / perPct, "expected_pct");
  near(queue.spent_pct, 0, "spent_pct");
  assert.ok(queue.low_pct >= (2 * 1005) / perPct - 1e-9 && queue.high_pct <= (2 * 4005) / perPct + 1e-9, "the range lies between two cheapest and two dearest");

  // The file on disk holds the same order.
  const stored = JSON.parse(readFileSync(join(dataDir(w), "status.json"), "utf8")) as { data: { queue: object; self_check: object } };
  assert.deepEqual(Object.keys(stored.data.queue), QUEUE_KEYS);
  assert.deepEqual(Object.keys(stored.data.self_check), Object.keys(data.self_check));
});

test("TP-62: an older snapshot with every new key deleted reads queue null and null new numbers, keeps its stages, and every command exits 0", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as {
    data: { estimates: Record<string, unknown>[]; self_check: unknown; queue?: unknown; queue_by_source?: unknown };
  };
  const stage = { n: 5, hit_rate: 0.5, error_factor: 2, bias: 1.5, band_low: 0.4, band_high: 1 };
  const older = structuredClone(saved);
  delete older.data.queue;
  delete older.data.queue_by_source;
  for (const row of older.data.estimates) {
    delete row["typical_pct"];
    delete row["budget_pct"];
  }
  older.data.self_check = { ...stage, stages: { plan: stage } };
  writeFileSync(path, JSON.stringify(older), { mode: 0o600 });

  for (const command of ["status", "usage", "tasks", "doctor", "estimate"]) {
    const run = await cli(w, [command], { stdin: JSON.stringify({ items: [] }) });
    assert.equal(run.code, 0, `${command}: ${run.text}`);
  }
  const read = await dataOf(w, "status");
  assert.equal(read.queue, null);
  assert.equal(Object.keys(read).indexOf("queue"), Object.keys(read).indexOf("pool") + 1, "the queue key is there, after pool");
  for (const [index, row] of read.estimates.entries()) {
    assert.deepEqual([row.typical_pct, row.budget_pct], [null, null], row.key);
    for (const key of OLD_ESTIMATE_KEYS) assert.deepEqual(row[key], saved.data.estimates[index]?.[key], `${row.key} ${key}`);
  }
  assert.deepEqual(read.self_check, { ...stage, width: null, useful_rate: null, under_floor: null, stages: { plan: { ...stage, width: null, useful_rate: null } }, projects: null });
  assert.deepEqual(Object.keys(read.self_check), ["n", "hit_rate", "error_factor", "bias", "band_low", "band_high", "width", "useful_rate", "under_floor", "stages", "projects"]);
});

test("TP-19: a snapshot with the new estimate fields and one without them both read, with no store corrupt flag", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, [{ key: "A", tags: {} }, { key: "B", tags: {} }]);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const readsAll = async (): Promise<void> => {
    for (const command of ["status", "usage", "tasks", "doctor", "estimate"]) {
      const run = await cli(w, [command], { stdin: JSON.stringify({ items: [] }) });
      assert.equal(run.code, 0, `${command}: ${run.text}`);
    }
  };
  await readsAll();
  assert.deepEqual((await dataOf(w, "status")).estimates.map((e: { basis_name: string }) => e.basis_name), ["all", "all"]);

  const without = structuredClone(saved);
  for (const item of without.data.estimates) delete item.basis_name;
  writeFileSync(path, JSON.stringify(without), { mode: 0o600 });
  await readsAll();
  assert.deepEqual((await dataOf(w, "status")).estimates.map((e: { basis_name: null }) => e.basis_name), [null, null]);

  const odd = structuredClone(saved);
  for (const item of odd.data.estimates) item.basis_name = 7;
  writeFileSync(path, JSON.stringify(odd), { mode: 0o600 });
  await readsAll();
  assert.deepEqual((await dataOf(w, "status")).estimates.map((e: { basis_name: null }) => e.basis_name), [null, null]);
});

test("pool: the default is separate, and every task has pool_pct null", async (t) => {
  const w = await collectedTasks(t);
  const status = await dataOf(w, "status");
  assert.deepEqual(status.pool, { mode: "separate" });
  for (const task of status.tasks) assert.equal(task.pool_pct, null);
});

test("pool: combined with weights gives the weighted sum of the week percents of each task", async (t) => {
  const w = await collectedTasks(t);
  const run = await cli(w, ["status"], { io: withEnv(w, POOL_ENV) });
  assert.equal(run.code, 0, run.text);
  const { pool, tasks } = run.env.data;
  // The Codex percent is unknown in this folder, so the sum is unknown.
  assert.deepEqual(pool, {
    mode: "combined", weights: { claude: 0.5, codex: 1 }, used_pct: null, included_weight: 0.5,
    excluded: [{ id: "codex", reason: "missing" }],
  });
  // A null would count as 0 in the arithmetic, so the known values are compared directly.
  const weekPct = (OPUS_BETA_WEIGHTED / CLAUDE_FIXTURE_WEIGHTED) * 10;
  assert.equal(typeof tasks[0].shares[0].week_pct, "number");
  assert.equal(typeof tasks[0].pool_pct, "number");
  assert.ok(Math.abs(tasks[0].shares[0].week_pct - weekPct) < 1e-9);
  assert.ok(Math.abs(tasks[0].pool_pct - 0.5 * weekPct) < 1e-9);
  assert.deepEqual((await cli(w, ["tasks"], { io: withEnv(w, POOL_ENV) })).env.data.tasks, tasks);
});

test("pool: used_pct is the weighted sum of the two seven day percents", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  recordPoints(w, 5, 10);
  await collectOk(w);
  const { pool } = (await cli(w, ["status"], { io: withEnv(w, POOL_ENV) })).env.data;
  assert.equal(pool.mode, "combined");
  assert.ok(Math.abs(pool.used_pct - (0.5 * 10 + 1 * CODEX_WEEK_PCT)) < 1e-9);
});

test("pool: combined with missing or bad weights falls back to separate, and the doctor says why", async (t) => {
  const w = await collectedTasks(t);
  const cases: ReadonlyArray<readonly [Record<string, string>, string | null]> = [
    [{}, null],
    [{ TOKENMETER_POOL: "combined" }, "pool_weights_missing"],
    [{ TOKENMETER_POOL: "combined", TOKENMETER_POOL_WEIGHTS: "claude=2,codex=1" }, "pool_weights_bad"],
    [{ TOKENMETER_POOL: "joint" }, "pool_mode_bad"],
  ];
  for (const [extra, reason] of cases) {
    const status = await cli(w, ["status"], { io: withEnv(w, extra) });
    assert.deepEqual(status.env.data.pool, { mode: "separate" }, JSON.stringify(extra));
    const doctor = await cli(w, ["doctor"], { io: withEnv(w, extra) });
    assert.deepEqual(doctor.env.data.pool, { mode: "separate", reason }, JSON.stringify(extra));
  }
  const combined = await cli(w, ["doctor"], { io: withEnv(w, POOL_ENV) });
  assert.deepEqual(combined.env.data.pool, { mode: "combined", reason: null });
});

test("estimate: three finished tasks of different costs give a wide range over all; bad items are refused and counted", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, []);
  await collectOk(w);
  const perPct = await perPctOf(w);

  const items = [
    { key: "A", tags: { type: "bug" } },
    { key: "B", tags: { type: "doc" } },
    { key: "C", tags: {} },
    { key: "bad key!", tags: {} },
    { key: "made:reserved", tags: {} },
  ];
  const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ items }) });
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.refused, 2);
  assert.equal(run.env.data.refused_features, 0);
  assert.equal(run.env.data.estimates.length, 3);
  // No task has a type or a feature, so every item reads the 10th to 90th
  // percentile of the three costs, 1005, 2005 and 4005 weighted tokens.
  const [low, high] = [1005 + 0.2 * 1000, 2005 + 0.8 * 2000];
  for (const estimate of run.env.data.estimates) {
    assert.deepEqual([estimate.subscription, estimate.basis, estimate.basis_name, estimate.count], ["claude", "wide", "all", 3], estimate.key);
    near(estimate.low_pct, low / perPct, estimate.key);
    near(estimate.high_pct, high / perPct, estimate.key);
    assert.ok(estimate.raw_low > 0 && estimate.raw_high > estimate.raw_low, estimate.key);
    // The median and the 80th percentile of the three costs.
    near(estimate.typical_pct, 2005 / perPct, `${estimate.key} typical`);
    near(estimate.budget_pct, 3205 / perPct, `${estimate.key} budget`);
    assert.deepEqual(
      Object.keys(estimate),
      ["key", "subscription", "basis", "basis_name", "low_pct", "high_pct", "raw_low", "raw_high", "count", "typical_pct", "budget_pct", "guide_pct", "basis_project"],
      estimate.key,
    );
  }

  const codex = await cli(w, ["estimate"], { stdin: JSON.stringify({ subscription: "codex", items: [{ key: "A", tags: {} }] }) });
  assert.deepEqual(codex.env.data.estimates, [{ key: "A", subscription: "codex", basis: "none", basis_name: "none" }]);
});

test("estimate: a week size in the snapshot that is past the double range gives no basis to every row, and the command exits 0", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, []);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const body = JSON.parse(readFileSync(path, "utf8"));
  for (const subscription of body.data.subscriptions) {
    if (subscription.calibration !== null) subscription.calibration.per_pct_weighted = 0.123456789;
  }
  // JSON.stringify cannot write a number past the double range, so the number is written as text.
  const text = JSON.stringify(body).replaceAll("0.123456789", "1e400");
  assert.ok(text.includes('"per_pct_weighted":1e400'), "the fixture holds the number");
  writeFileSync(path, text, { mode: 0o600 });

  const items = [
    { key: "A", tags: { type: "bug" } },
    { key: "B", tags: {} },
  ];
  const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ items }) });
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data.estimates, [
    { key: "A", subscription: "claude", basis: "none", basis_name: "none" },
    { key: "B", subscription: "claude", basis: "none", basis_name: "none" },
  ]);
});

test("TP-52: estimate never shows the basis name spent, even for an item that carries a cost so far", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, []);
  await collectOk(w);
  const items = [
    { key: "A", tags: {} },
    { key: "B", tags: { stage: "plan" }, spent: 1e12 },
  ];
  const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ items }) });
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data.estimates.map((estimate: { basis_name: string }) => estimate.basis_name), ["all", "all"]);
  assert.ok(!run.text.includes("spent"), "the output does not hold the word spent");
});

test("AC-11: the estimate names the feature that its range rests on, and an item without it falls back to all", async (t) => {
  const w = makeWorld(t);
  // Cost grows with the size, with a small change from task to task. The sizes grow
  // slowly, so even the smallest task stays well over the floor of the fits (0.1
  // percent of the week, which is about 1 percent of the cost of all nine tasks).
  const tasks = Array.from({ length: 9 }, (_, index): CostTask => {
    const size = 100 * (index + 1);
    return { label: `S${index}`, cost: Math.round(10 * size * (1 + 0.02 * (index % 3))), features: { size } };
  });
  await syncCostTasks(w, tasks, []);
  await collectOk(w);
  const floor = 0.1 * (await perPctOf(w));
  assert.ok(weightedOf(tasks[0] as CostTask) >= 2 * floor, `the smallest task ${weightedOf(tasks[0] as CostTask)} is under twice the floor ${floor}`);
  const items = [
    { key: "WITH", tags: {}, features: { size: 600 } },
    { key: "WITHOUT", tags: {} },
  ];
  const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ items }) });
  assert.equal(run.code, 0, run.text);
  const [withSize, without] = run.env.data.estimates;
  assert.deepEqual([withSize.basis, withSize.basis_name, withSize.count], ["similar", "size", 9]);
  assert.deepEqual([without.basis, without.basis_name, without.count], ["wide", "all", 9]);
  assert.ok(withSize.high_pct / withSize.low_pct < without.high_pct / without.low_pct, "the feature range is the tighter one");
});

test("estimate: a bad feature is refused alone and counted in refused_features; the item still gets its estimate", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, []);
  await collectOk(w);
  const items = [
    { key: "A", tags: {}, features: { size: -1 } },
    { key: "B", tags: {}, features: { size: 5 } },
  ];
  const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ items }) });
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.refused, 0);
  assert.equal(run.env.data.refused_features, 1);
  assert.deepEqual(run.env.data.estimates.map((estimate: { key: string }) => estimate.key), ["A", "B"]);
});

test("TP-32: estimate takes no lock and writes nothing, and the commands and their flags are the same", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, []);
  await collectOk(w);
  const lock = acquireLock(join(dataDir(w), "collect.lock"), DEPS);
  assert.ok(lock.ok);
  const before = folderState(dataDir(w));
  const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ items: [{ key: "A", tags: {} }] }) });
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.estimates.length, 1);
  assert.deepEqual(folderState(dataDir(w)), before, "estimate changes no file");
  releaseLock(lock.value, DEPS);

  const DATA = ["--data-dir"];
  const ROOTS = ["--data-dir", "--claude-root", "--codex-root"];
  const takes: Readonly<Record<string, readonly string[]>> = {
    collect: ROOTS,
    doctor: ROOTS,
    status: DATA,
    usage: DATA,
    tasks: DATA,
    "tasks sync": DATA,
    "tasks sync-source": DATA,
    estimate: DATA,
    record: [],
    statusline: [],
    sessions: ["--claude-root", "--codex-root", "--format"],
  };
  for (const [command, allowed] of Object.entries(takes)) {
    const words = command.split(" ");
    const args = command === "tasks sync-source" ? [...words, "alpha"] : words;
    for (const flag of [...ROOTS, "--format"]) {
      assert.equal(parseArgs([...args, flag, flag === "--format" ? "json" : "/x"]).ok,
        allowed.includes(flag), `${command} ${flag}`);
    }
  }
  for (const other of ["estimate-log", "self-check", "log", "recost", "unfreeze"]) {
    assert.equal(parseArgs([other]).ok, false, other);
  }
});

test("TP-14, TP-49: a running item past the start of the spent rule reads spent and open from its cost so far; one under the start changes nothing", async (t) => {
  const w = makeWorld(t);
  const bigTask: CostTask = { label: "BIG", cost: 90_000, running: true };
  const tinyTask: CostTask = { label: "TINY", cost: 100, running: true };
  const open = ["BIG", "TINY", "NEW"].map((key) => ({ key, tags: {} }));
  await syncCostTasks(w, [...THREE_COSTS, bigTask, tinyTask], open);
  await collectOk(w);
  const perPct = await perPctOf(w);
  const start = 0.5 * perPct;
  assert.ok(weightedOf(bigTask) >= start && weightedOf(tinyTask) < start, `the start value ${start} is between the two costs so far`);

  const [big, tiny, fresh] = (await dataOf(w, "status")).estimates;
  // The range of the history is 1205 to 3605 weighted tokens. NEW has no window.
  near(fresh.low_pct, 1205 / perPct, "NEW low");
  near(fresh.high_pct, 3605 / perPct, "NEW high");
  // BIG has used far more than that range, and no finished task cost as much: its
  // low end is its cost so far, and the range is open. It has no high end, so it
  // does not read as one exact number. It rests on the spent basis.
  near(big.low_pct, weightedOf(bigTask) / perPct, "BIG low");
  assert.equal(big.high_pct, null, "an open range has no high end");
  assert.equal(big.raw_high, null, "an open range has no raw high end");
  // The raw ratio of each finished task is (cost + 1) / (cost + 5). The middle of
  // the three is that of the cost 2000.
  near(big.raw_low / weightedOf(bigTask), 2001 / 2005, "an open range keeps its raw low end, at the middle raw ratio");
  assert.deepEqual([big.typical_pct, big.budget_pct, big.count], [null, null, 0]);
  // TINY has used less than the low end of the range and less than the start value:
  // nothing changes.
  assert.ok(weightedOf(tinyTask) < 1205);
  near(tiny.low_pct, fresh.low_pct, "TINY low");
  near(tiny.high_pct, fresh.high_pct, "TINY high");
  assert.deepEqual([big.basis, big.basis_name, tiny.basis_name, fresh.basis_name], ["wide", "spent", "all", "all"]);
});

test("TP-71: a running item on the spent basis with a closed range has a raw low end above 0, and the factor of its weighted ends between its raw ends", async (t) => {
  const w = makeWorld(t);
  const finished: readonly CostTask[] = [1000, 2000, 3000, 4000, 5000, 6000, 7000].map((cost, index): CostTask => ({ label: `F${index + 1}`, cost }));
  const running: CostTask = { label: "RUN", cost: 1500, running: true };
  await syncCostTasks(w, [...finished, running], [{ key: "RUN", tags: {} }]);
  await collectOk(w);
  const perPct = await perPctOf(w);
  assert.ok(weightedOf(running) >= 0.5 * perPct, `the cost so far ${weightedOf(running)} is at the start of the spent rule, ${0.5 * perPct}`);

  const [row] = (await dataOf(w, "status")).estimates;
  // Six finished tasks cost at least 1505 weighted tokens: 2005, 3005, 4005, 5005, 6005 and 7005. The percentile is
  // linear at the place p * 5. P10 is at 0.5: 2005 + 0.5 * 1000 = 2505. P90 is at 4.5: 6005 + 0.5 * 1000 = 6505.
  // P50 is at 2.5: 4005 + 0.5 * 1000 = 4505. P80 is at 4: 6005.
  assert.deepEqual([row.basis, row.basis_name, row.count], ["wide", "spent", 6]);
  near(row.low_pct, 2505 / perPct, "low");
  near(row.high_pct, 6505 / perPct, "high");
  near(row.typical_pct, 4505 / perPct, "typical");
  near(row.budget_pct, 6005 / perPct, "budget");
  assert.ok(row.raw_low > 0, "the raw low end is above 0");
  near(row.raw_high / row.raw_low, 6505 / 2505, "the factor between the raw ends is the factor between the weighted ends");
});

const QUEUE_SUMS = ["expected_pct", "low_pct", "high_pct", "likely_low_pct", "likely_high_pct", "spent_pct"] as const;

test("TP-70: after collect with one running item, queue.spent_pct is the cost so far of that item over the week size", async (t) => {
  const w = makeWorld(t);
  const running: CostTask = { label: "RUN", cost: 90_000, running: true };
  await syncCostTasks(w, [...THREE_COSTS, running], [{ key: "RUN", tags: {} }]);
  await collectOk(w);
  const perPct = await perPctOf(w);
  const { queue } = await dataOf(w, "status");
  assert.deepEqual(Object.keys(queue), ["count", ...QUEUE_SUMS]);
  assert.equal(queue.count, 1);
  const spent = weightedOf(running) / perPct;
  near(queue.spent_pct, spent, "spent_pct");
  // The finished tasks cost 1005, 2005 and 4005 weighted tokens: none costs as much as the item has used, so the
  // item counts as its cost so far and every sum is that cost.
  for (const sum of QUEUE_SUMS) near(queue[sum], spent, sum);
});

test("TP-70: the queue counts every open item, and an item with no window draws from the cost of the finished tasks", async (t) => {
  const w = makeWorld(t);
  const running: CostTask = { label: "RUN", cost: 90_000, running: true };
  await syncCostTasks(w, [...THREE_COSTS, running], [{ key: "RUN", tags: {} }, { key: "NEW", tags: {} }]);
  await collectOk(w);
  const perPct = await perPctOf(w);
  const { queue } = await dataOf(w, "status");
  assert.equal(queue.count, 2);
  const spent = weightedOf(running) / perPct;
  near(queue.spent_pct, spent, "spent_pct");
  // NEW takes any one of the three costs: its mean is (1005 + 2005 + 4005) / 3.
  near(queue.expected_pct, spent + 7015 / 3 / perPct, "expected_pct");
  assert.ok(queue.low_pct >= spent + 1005 / perPct - 1e-9, "low_pct is at least RUN plus the smallest cost");
  assert.ok(queue.high_pct <= spent + 4005 / perPct + 1e-9, "high_pct is at most RUN plus the largest cost");
  assert.ok(queue.low_pct <= queue.likely_low_pct && queue.likely_low_pct <= queue.likely_high_pct && queue.likely_high_pct <= queue.high_pct);
});

test("TP-17: a collect loads the bucket rows once, whether or not task windows are known", async (t) => {
  const w = makeWorld(t);
  seedClaude(w);
  recordPoints(w, 5, 10);
  await collectOk(w);
  // A later pass finds nothing new to scan, so the loads it counts are the ones of its own analysis.
  const without = await bucketOpens(t, async () => void (await collectOk(w)));
  assert.ok(without.size > 0, "the pass loads the bucket rows");
  assert.deepEqual([...without.values()].filter((count) => count !== 1), [], "each bucket month file is opened once");

  const window = { label: "T-OPEN", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/alpha"] }, tags: {} };
  const synced = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows: [window], open: [{ key: "T-OPEN", tags: {} }] }) });
  assert.equal(synced.code, 0, synced.text);
  const withWindows = await bucketOpens(t, async () => void (await collectOk(w)));
  assert.deepEqual(withWindows, without, "known windows add no second load");
});

test("tasks sync: a bad label or tag is refused and counted; a bad envelope is usage_error", async (t) => {
  const w = makeWorld(t);
  const body = JSON.stringify({
    windows: [
      { label: "bad label!", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/alpha"] }, tags: {} },
      { label: "ok-1", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/alpha"] }, tags: { type: "no spaces allowed" } },
      { label: "ok-2", start: "2026-11-03T07:00:00Z", match: { folders: ["/work/alpha"] }, tags: { type: "fine" } },
    ],
    open: [{ key: "x y", tags: {} }],
  });
  const run = await cli(w, ["tasks", "sync"], { stdin: body });
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data, { windows: 1, open: 0, refused: { windows: 2, open: 1, features: 0 }, expired: 0, collisions: { keys: 0, windows: [] } });

  const before = folderState(dataDir(w));
  for (const stdin of ["{", "[]", "", JSON.stringify({ windows: "x" }), `{"pad":"${"x".repeat(SYNC_MAX_BYTES)}"}`]) {
    const bad = await cli(w, ["tasks", "sync"], { stdin });
    assert.equal(bad.code, 2, stdin.slice(0, 20));
    assert.equal(failureOf(bad), "usage_error");
  }
  assert.deepEqual(folderState(dataDir(w)), before, "a refused input writes nothing");
});

test("TP-42: tasks sync counts a bad feature on its own; collect counts the bad features of the stored files in features_refused", async (t) => {
  const w = makeWorld(t);
  seedClaude(w);
  const body = JSON.stringify({
    windows: [
      {
        label: "T-DONE",
        start: "2026-11-03T07:00:00Z",
        end: "2026-11-03T09:00:00Z",
        match: { folders: ["/work/alpha"] },
        tags: { type: "feature" },
        features: { files: 4, Bad: 1, elapsed_hours: 2 },
      },
    ],
    open: [{ key: "I-1", tags: {}, features: { churn: -1, commits: 3 } }],
  });
  const synced = await cli(w, ["tasks", "sync"], { stdin: body });
  assert.equal(synced.code, 0, synced.text);
  assert.deepEqual(synced.env.data, { windows: 1, open: 1, refused: { windows: 0, open: 0, features: 3 }, expired: 0, collisions: { keys: 0, windows: [] } });
  const clean = await collectOk(w);
  assert.equal(clean.data.counters.features_refused, 0, "sync kept only good features, so the files hold none");

  // A stored window file and a stored history line that hold bad features.
  const windowsPath = join(dataDir(w), "windows.json");
  const stored = JSON.parse(readFileSync(windowsPath, "utf8")) as { open: Array<{ features: Record<string, unknown> }> };
  at(stored.open, 0).features = { Bad: 1, commits: 3 };
  writeFileSync(windowsPath, JSON.stringify(stored), { mode: 0o600 });
  const historyPath = join(dataDir(w), "tasks.jsonl");
  const lines = readFileSync(historyPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const line = JSON.parse(at(lines, 0)) as Record<string, unknown>;
  writeFileSync(historyPath, `${JSON.stringify({ ...line, features: { files: 4, churn: -2, plan_bytes: 1e400 } })}\n`, { mode: 0o600 });

  const again = await collectOk(w);
  assert.equal(again.data.counters.features_refused, 3);
  assert.equal((await cli(w, ["doctor"])).env.data.counters.features_refused, 3);
});

test("AC-12: a snapshot from an older build reads features_refused as 0, and a bad value still fails closed", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { report: Record<string, unknown> };
  assert.ok("features_refused" in saved.report);

  const older = { ...saved.report };
  delete older["features_refused"];
  writeFileSync(path, JSON.stringify({ ...saved, report: older }), { mode: 0o600 });
  assert.equal((await cli(w, ["status"])).code, 0);
  const doctor = await cli(w, ["doctor"]);
  assert.equal(doctor.code, 0, doctor.text);
  assert.equal(doctor.env.data.counters.features_refused, 0);

  for (const bad of ["x", -1, 1.5, null]) {
    writeFileSync(path, JSON.stringify({ ...saved, report: { ...saved.report, features_refused: bad } }), { mode: 0o600 });
    assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt", String(bad));
  }
});

// ---------------------------------------------------------------------------
// Codex cache write (TP-31, TP-19, TP-20)
// ---------------------------------------------------------------------------

const BAD_CACHE_LAST = { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: "many", output_tokens: 100, total_tokens: 1100 };
const GOOD_CACHE_LAST = { input_tokens: 800, cached_input_tokens: 100, cache_write_input_tokens: 300, output_tokens: 50, total_tokens: 850 };

function cacheEvent(at: string, last: object): string {
  const info = { last_token_usage: last, total_token_usage: last };
  return `${JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info } })}\n`;
}

// An invented rollout with a session_meta and a turn_context, then the given event lines.
function cacheRollout(...events: string[]): string {
  const meta = { timestamp: "2026-11-03T08:00:00.000Z", type: "session_meta", payload: { session_id: "sess-cache", cwd: "/work/cache" } };
  const context = { timestamp: "2026-11-03T08:00:01.000Z", type: "turn_context", payload: { model: "gpt-5-codex" } };
  return `${JSON.stringify(meta)}\n${JSON.stringify(context)}\n${events.join("")}`;
}

test("TP-31: an invalid Codex cache write counts as 0 and stays one event; a repeat in the file or a copy in a child file counts once", async (t) => {
  const w = makeWorld(t);
  const bad = cacheEvent("2026-11-03T08:01:00.000Z", BAD_CACHE_LAST);
  const good = cacheEvent("2026-11-03T08:02:00.000Z", GOOD_CACHE_LAST);
  // The newer file is read first, so the child copy comes after its source.
  put(codexFile(w, "a-parent"), cacheRollout(bad, bad, good), NOW - 4 * MINUTE_MS);
  put(codexFile(w, "b-child"), cacheRollout(cacheEvent("2026-11-03T09:00:00.000Z", BAD_CACHE_LAST)), NOW - 5 * MINUTE_MS);

  const first = await collectOk(w);
  const counters = first.data.counters;
  assert.equal(counters.codex_cache_invalid, 1, "the bad value is counted once for the event");
  assert.equal(counters.counted, 2, "the bad event and the good event are both counted");
  assert.equal(counters.repeats, 1, "the copy in the child file is a repeat");
  assert.equal(counters.skipped.repeat_event, 1, "the direct repeat is skipped");
  assert.equal(counters.skipped.bad_token, undefined, "the bad cache write is not a skipped event");

  // The bad event counts with a cache write of 0. The good event moves 300 of its 700 uncached input.
  // Codex reference rates: input and cache write 1, cache read 0.05, output 5.
  const expected = 1300 + 500 * 0.05 + 150 * 5;
  const today = (await dataOf(w, "status")).subscriptions[1].tokens.today;
  assert.equal(today.weighted, expected);
  assert.equal(today.input, 1000);
  assert.equal(today.cache_read, 500);

  // A later copy of the bad event, after the good one, is a repeat in the store: it adds nothing.
  appendFileSync(codexFile(w, "a-parent"), bad);
  utimesSync(codexFile(w, "a-parent"), (NOW - MINUTE_MS) / 1000, (NOW - MINUTE_MS) / 1000);
  const second = await collectOk(w);
  assert.equal(second.data.counters.codex_cache_invalid, 0);
  assert.equal(second.data.counters.counted, 0);
  assert.equal(second.data.counters.repeats, 1);
  assert.equal((await dataOf(w, "status")).subscriptions[1].tokens.today.weighted, expected);
  assert.equal((await cli(w, ["doctor"])).env.data.counters.codex_cache_invalid, 0);
});

test("TP-19: a snapshot from an older build reads codex_cache_invalid as 0 and sets no store corrupt flag", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { report: Record<string, unknown> };
  assert.ok("codex_cache_invalid" in saved.report);

  const older = { ...saved.report };
  delete older["codex_cache_invalid"];
  writeFileSync(path, JSON.stringify({ ...saved, report: older }), { mode: 0o600 });
  assert.equal((await cli(w, ["status"])).code, 0);
  const doctor = await cli(w, ["doctor"]);
  assert.equal(doctor.code, 0, doctor.text);
  assert.equal(doctor.env.data.counters.codex_cache_invalid, 0);
  assert.equal(doctor.env.data.counters.counted, saved.report["counted"], "the other counters are as saved");
});

test("TP-20: a codex_cache_invalid that is present but not a count fails closed", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { report: Record<string, unknown> };
  for (const bad of ["x", -1, 1.5, null]) {
    writeFileSync(path, JSON.stringify({ ...saved, report: { ...saved.report, codex_cache_invalid: bad } }), { mode: 0o600 });
    assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt", String(bad));
    assert.equal(failureOf(await cli(w, ["doctor"])), "store_corrupt", String(bad));
  }
});

// ---------------------------------------------------------------------------
// The estimate log and the self-check
// ---------------------------------------------------------------------------

const LOG_MONTH = "2026-11";
const LOG_COUNTERS = ["estimate_log_damaged", "estimate_log_at_cap"] as const;
const TWO_OPEN: readonly object[] = [{ key: "A", tags: {} }, { key: "B", tags: {} }];

function logFile(w: World, month: string = LOG_MONTH): string {
  return join(dataDir(w), `estimates-${month}.jsonl`);
}

// The lines of a month file as they are stored.
function storedLines(w: World, month: string = LOG_MONTH): Record<string, unknown>[] {
  return readFileSync(logFile(w, month), "utf8")
    .split("\n")
    .filter((text) => text !== "")
    .map((text) => JSON.parse(text) as Record<string, unknown>);
}

function logNames(w: World): string[] {
  return readdirSync(dataDir(w)).filter((name) => name.startsWith("estimates-")).sort();
}

function oldLine(key: string, at: string, range: readonly [number, number] = [100, 400], over: Partial<RangedLogLine> = {}): RangedLogLine {
  return { at: Date.parse(at), key, basis: "wide", basisName: "all", features: [], stage: null,
    low: range[0], high: range[1], estimator: ESTIMATOR_VERSION, ...over };
}

// Writes a month file of the estimate log, as an earlier collect would have.
function seedLog(w: World, month: string, lines: readonly EstimateLogLine[]): void {
  const dir = prepareDataDir(dataDir(w), DEPS);
  assert.ok(dir.ok);
  writeFileSync(join(dir.value, `estimates-${month}.jsonl`), lines.map((line) => `${logLineText(line)}\n`).join(""), { mode: 0o600 });
}

// Runs `run` while the estimate log meets a failing file call: EIO on the open of a
// month file for an append (`append`), or on the removal of one (`remove`). Returns
// the log calls in the order they were made, with the value of `run`.
async function watchLog<T>(
  t: TestContext,
  failing: readonly ("append" | "remove")[],
  run: () => Promise<T>,
): Promise<{ readonly events: string[]; readonly value: T }> {
  const events: string[] = [];
  const open = fs.openSync;
  const unlink = fs.unlinkSync;
  const eio = (): never => {
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  };
  const openSpy = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const name = basename(String(args[0]));
    if (name.startsWith("estimates-") && (Number(args[1]) & fs.constants.O_APPEND) !== 0) {
      events.push(`append ${name}`);
      if (failing.includes("append")) return eio();
    }
    return open(...args);
  });
  const unlinkSpy = t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
    const name = basename(String(args[0]));
    if (name.startsWith("estimates-")) {
      events.push(`remove ${name}`);
      if (failing.includes("remove")) return eio();
    }
    return unlink(...args);
  });
  syncBuiltinESMExports();
  try {
    return { events, value: await run() };
  } finally {
    openSpy.mock.restore();
    unlinkSpy.mock.restore();
    syncBuiltinESMExports();
  }
}

test("TP-19: a snapshot without the estimate log counters or the self-check reads with no store corrupt flag", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  const first = await collectOk(w);
  assert.deepEqual(first.data.counters.estimate_log_damaged, 0);
  assert.deepEqual(first.data.counters.estimate_log_at_cap, 0);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { data: Record<string, unknown>; report: Record<string, unknown> };
  for (const counter of LOG_COUNTERS) assert.ok(counter in saved.report, counter);
  assert.deepEqual(saved.data["self_check"], unscored(0));

  const older = structuredClone(saved);
  for (const counter of LOG_COUNTERS) delete older.report[counter];
  delete older.data["self_check"];
  writeFileSync(path, JSON.stringify(older), { mode: 0o600 });
  for (const command of ["status", "usage", "tasks", "doctor"]) {
    const run = await cli(w, [command]);
    assert.equal(run.code, 0, `${command}: ${run.text}`);
  }
  assert.equal((await dataOf(w, "status")).self_check, null, "an older snapshot has no self-check");
  const doctor = await cli(w, ["doctor"]);
  for (const counter of LOG_COUNTERS) assert.equal(doctor.env.data.counters[counter], 0, counter);
  assert.equal(doctor.env.data.counters.counted, saved.report["counted"], "the other counters are as saved");

  writeFileSync(path, JSON.stringify(saved), { mode: 0o600 });
  assert.deepEqual((await dataOf(w, "status")).self_check, unscored(0));
});

test("TP-20: an estimate log counter that is present but not a count fails closed as store corrupt", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { report: Record<string, unknown> };
  for (const counter of LOG_COUNTERS) {
    for (const bad of ["x", -1, 1.5, null]) {
      writeFileSync(path, JSON.stringify({ ...saved, report: { ...saved.report, [counter]: bad } }), { mode: 0o600 });
      assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt", `${counter} ${String(bad)}`);
      assert.equal(failureOf(await cli(w, ["doctor"])), "store_corrupt", `${counter} ${String(bad)}`);
    }
  }
});

test("TP-48: a snapshot with a bad self_check object reads it as null and sets no store corrupt flag", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { data: Record<string, unknown> };
  const full = { n: 5, hit_rate: 0.5, error_factor: 2, bias: 1.5, band_low: 0.4, band_high: 1, width: 2, useful_rate: 0.5, stages: {} };
  const badSelfChecks = [
    "x",
    7,
    [],
    { n: "many", hit_rate: 0.5, error_factor: 2 },
    { n: 5, hit_rate: 7, error_factor: 2 },
    { ...full, bias: 0 },
    { ...full, bias: "high" },
    { ...full, band_low: 0.9, band_high: 0.5 },
    { ...full, band_high: null },
    { ...full, n: 4 },
    { ...full, width: 0.5 },
    { ...full, width: "wide" },
    { ...full, useful_rate: 0.9 },
  ];
  for (const bad of badSelfChecks) {
    writeFileSync(path, JSON.stringify({ ...saved, data: { ...saved.data, self_check: bad } }), { mode: 0o600 });
    for (const command of ["status", "usage"]) {
      const run = await cli(w, [command]);
      assert.equal(run.code, 0, `${command} ${JSON.stringify(bad)}: ${run.text}`);
      assert.equal(run.env.data.self_check, null, `${command} ${JSON.stringify(bad)}`);
    }
    assert.equal((await cli(w, ["doctor"])).code, 0);
  }
});

test("TP-43: a snapshot on disk with a bad queue, or with none, reads queue null and sets no store corrupt flag", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { data: Record<string, unknown> };
  assert.equal((saved.data["queue"] as { count: number }).count, 2, "the collect wrote the queue");
  const full = { count: 2, expected_pct: 6, low_pct: 4, high_pct: 8, likely_low_pct: 5, likely_high_pct: 7, spent_pct: 2 };
  const badQueues: readonly unknown[] = [
    "x",
    7,
    [],
    { ...full, count: 501 },
    { ...full, count: -1 },
    { ...full, count: 1.5 },
    { ...full, count: "2" },
    { ...full, expected_pct: -1 },
    { ...full, low_pct: "4" },
    { ...full, low_pct: 9 },
    { ...full, likely_high_pct: 9 },
    { ...full, expected_pct: null },
    { count: 2 },
  ];
  const absent = { ...saved.data };
  delete absent["queue"];
  for (const queue of [...badQueues, undefined]) {
    const data = queue === undefined ? absent : { ...saved.data, queue };
    writeFileSync(path, JSON.stringify({ ...saved, data }), { mode: 0o600 });
    for (const command of ["status", "usage"]) {
      const run = await cli(w, [command]);
      assert.equal(run.code, 0, `${command} ${JSON.stringify(queue)}: ${run.text}`);
      assert.equal(run.env.data.queue, null, `${command} ${JSON.stringify(queue)}`);
    }
    for (const command of ["tasks", "doctor"]) assert.equal((await cli(w, [command])).code, 0, command);
  }
  writeFileSync(path, JSON.stringify({ ...saved, data: { ...saved.data, queue: full } }), { mode: 0o600 });
  assert.deepEqual((await dataOf(w, "status")).queue, full, "a valid queue is kept");
});

test("a snapshot on disk with a bad stage entry reads with stages null and the rest kept, and sets no store corrupt flag", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { data: Record<string, unknown> };
  const stage = { n: 6, hit_rate: 0.5, error_factor: 2, bias: 1.5, band_low: 0.5, band_high: 1, width: 2, useful_rate: 0.5 };
  const top = { ...stage, under_floor: 2 };
  const nine = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`s${i}`, stage]));
  const badStages: readonly unknown[] = [
    { plan: { ...stage, bias: -1 } },
    { plan: { ...stage, n: 31 } },
    { plan: { ...stage, n: 4 } },
    { "bad label": stage },
    { plan: "x" },
    nine,
    "x",
    [],
  ];
  const write = (stages: unknown): void => {
    writeFileSync(path, JSON.stringify({ ...saved, data: { ...saved.data, self_check: { ...top, stages } } }), { mode: 0o600 });
  };
  for (const bad of badStages) {
    write(bad);
    for (const command of ["status", "usage"]) {
      const run = await cli(w, [command]);
      assert.equal(run.code, 0, `${command} ${JSON.stringify(bad)}: ${run.text}`);
      assert.deepEqual(run.env.data.self_check, { ...top, stages: null, projects: null }, `${command} ${JSON.stringify(bad)}`);
    }
    assert.equal((await cli(w, ["doctor"])).code, 0, JSON.stringify(bad));
  }

  // The labels that name a property of every object are valid stages and read as data.
  const before = Object.getOwnPropertyNames(Object.prototype).sort();
  const labels = JSON.parse(
    `{"__proto__":${JSON.stringify(stage)},"constructor":${JSON.stringify(stage)},"toString":${JSON.stringify(stage)}}`,
  ) as object;
  write(labels);
  for (const command of ["status", "usage"]) {
    const read = (await cli(w, [command])).env.data.self_check;
    assert.deepEqual(Object.keys(read.stages), ["__proto__", "constructor", "toString"], command);
    assert.equal(Object.getPrototypeOf(read.stages), Object.prototype, command);
  }
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
});

test("TP-21: a failed snapshot write appends no log line, and the next collect writes the change", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  // A folder in place of status.json makes the write of the snapshot fail.
  mkdirSync(join(dataDir(w), "status.json"));
  const failed = await cli(w, collectArgs(w));
  assert.equal(failureOf(failed), "internal_error");
  assert.deepEqual(logNames(w), [], "no line without a snapshot");

  rmdirSync(join(dataDir(w), "status.json"));
  const next = await collectOk(w);
  assert.deepEqual(next.data.estimate_log, { appended: 2, refused_at_cap: 0, append_failed: 0, pruned: 0, prune_failed: 0 });
  assert.deepEqual(
    storedLines(w).map((line) => [line["key"], line["basis"], line["basis_name"], line["features"]]),
    [["A", "wide", "all", []], ["B", "wide", "all", []]],
  );
});

test("TP-22: a failed log append is reported in the collect result, the snapshot stays, and collect still succeeds", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  const { events, value: run } = await watchLog(t, ["append"], () => cli(w, collectArgs(w)));
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data.estimate_log, { appended: 0, refused_at_cap: 0, append_failed: 2, pruned: 0, prune_failed: 0 });
  assert.equal(events.length, 2, "one try for each line");
  assert.deepEqual(logNames(w), []);
  const status = await dataOf(w, "status");
  assert.deepEqual(status.estimates.map((e: { key: string }) => e.key), ["A", "B"], "the snapshot was written");
  assert.equal(status.collect.at, NOW);
});

test("TP-44: after a failed log append the next collect writes the same lines again, and the one after writes none", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await watchLog(t, ["append"], () => cli(w, collectArgs(w)));
  // The snapshot already holds these estimates. The comparison is with the log.
  const again = await collectOk(w);
  assert.equal(again.data.estimate_log.appended, 2);
  const lines = storedLines(w);
  assert.deepEqual(lines.map((line) => line["key"]), ["A", "B"]);
  const third = await collectOk(w);
  assert.deepEqual(third.data.estimate_log, { appended: 0, refused_at_cap: 0, append_failed: 0, pruned: 0, prune_failed: 0 });
  assert.deepEqual(storedLines(w), lines);
});

test("a change of the feature names of an open item writes a new line, and a change of its values does not", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, [{ key: "A", tags: {}, features: { size: 10 } }]);
  await collectOk(w);
  assert.deepEqual(storedLines(w).map((line) => line["features"]), [["size"]]);
  const sync = async (features: object): Promise<void> => {
    const windows = seedCostTasks(w, THREE_COSTS);
    const synced = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows, open: [{ key: "A", tags: {}, features }] }) });
    assert.equal(synced.code, 0, synced.text);
  };
  await sync({ size: 99 });
  assert.equal((await collectOk(w)).data.estimate_log.appended, 0);
  await sync({ size: 99, churn: 4 });
  assert.equal((await collectOk(w)).data.estimate_log.appended, 1);
  assert.deepEqual(storedLines(w).map((line) => line["features"]), [["size"], ["churn", "size"]]);
});

test("an open item tagged with a stage stores a line with that stage, a later sync with another stage stores a second line, and a repeat stores none", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, [{ key: "A", tags: { stage: "issue" } }, { key: "B", tags: {} }]);
  await collectOk(w);
  assert.deepEqual(storedLines(w).map((line) => [line["key"], line["stage"]]), [["A", "issue"], ["B", null]]);

  const syncStage = async (tags: object): Promise<void> => {
    const windows = seedCostTasks(w, THREE_COSTS);
    const open = [{ key: "A", tags }, { key: "B", tags: {} }];
    const synced = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows, open }) });
    assert.equal(synced.code, 0, synced.text);
  };
  await syncStage({ stage: "issue" });
  assert.equal((await collectOk(w)).data.estimate_log.appended, 0, "the same stage writes no line");
  await syncStage({ stage: "plan" });
  assert.equal((await collectOk(w)).data.estimate_log.appended, 1, "the new stage writes one line");
  assert.deepEqual(
    storedLines(w).map((line) => [line["key"], line["stage"]]),
    [["A", "issue"], ["B", null], ["A", "plan"]],
  );
});

// Three labels with two windows each. Window one has a row of 1000 input tokens, window
// two a row of 3000. Both windows end before NOW.
async function syncTwoWindowTasks(w: World): Promise<void> {
  const labels = ["X0", "X1", "X2"];
  const rows = labels.flatMap((_, i) => [
    claudeLine({ id: `a${i}`, at: "2026-11-03T06:30:00Z", model: "claude-opus-5-6", cwd: `/work/a${i}`, input: 1000 }),
    claudeLine({ id: `b${i}`, at: "2026-11-03T08:00:00Z", model: "claude-opus-5-6", cwd: `/work/b${i}`, input: 3000 }),
  ]);
  put(claudeFile(w, "sess-links"), rows.join(""));
  const windows = labels.flatMap((label, i) => [
    { label, start: "2026-11-03T06:00:00Z", end: "2026-11-03T07:00:00Z", match: { folders: [`/work/a${i}`] }, tags: {} },
    { label, start: "2026-11-03T07:30:00Z", end: "2026-11-03T09:00:00Z", match: { folders: [`/work/b${i}`] }, tags: {} },
  ]);
  recordPoints(w, 5, 10);
  const synced = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows, open: [] }) });
  assert.equal(synced.code, 0, synced.text);
  assert.equal(synced.env.data.windows, 6);
}

test("TP-27: a log line written after window one ends links to window two, and each window counts once", async (t) => {
  const w = makeWorld(t);
  await syncTwoWindowTasks(w);
  // Window one costs 1005 weighted tokens, window two 3005. For each label: an early
  // line that misses window one, then the line that hits it, then the line that hits
  // window two. Each line differs from the one before it in its basis.
  const onSize: Partial<RangedLogLine> = { basis: "similar", basisName: "size", features: ["size"] };
  const lines = ["X0", "X1", "X2"].flatMap((key) => [
    oldLine(key, "2026-11-03T06:15:00Z", [1, 2], onSize),
    oldLine(key, "2026-11-03T06:45:00Z", [900, 1200]),
    oldLine(key, "2026-11-03T07:15:00Z", [2500, 3500], onSize),
  ]);
  seedLog(w, LOG_MONTH, lines);
  await collectOk(w);
  const check = (await dataOf(w, "status")).self_check;
  assert.equal(check.n, 6, "six windows, not nine lines");
  assert.equal(check.hit_rate, 1, "the last line before a window ends is the one that counts");
  // Three factors of window one and three of window two: the median is the mean of the middle pair.
  const factor = (weighted: number, low: number, high: number): number => Math.exp(Math.abs(Math.log(weighted) - (Math.log(low) + Math.log(high)) / 2));
  near(check.error_factor, (factor(1005, 900, 1200) + factor(3005, 2500, 3500)) / 2, "error factor");
});

test("TP-28: the status shows the hit rate, the error factor, the bias and the band from five scored tasks, and nulls from four", async (t) => {
  const w = makeWorld(t);
  const tasks = [1000, 2000, 3000, 4000, 5000, 6000].map((cost, i): CostTask => ({ label: `S${i}`, cost }));
  await syncCostTasks(w, tasks, []);
  const ranges: ReadonlyArray<readonly [number, number]> = [[900, 1200], [900, 1200], [2500, 3500], [3000, 5000], [4500, 5200], [6500, 9000]];
  const linesFor = (count: number): EstimateLogLine[] => ranges.slice(0, count).map((range, i) => oldLine(`S${i}`, "2026-10-15T08:00:00Z", range));
  const offsets = ranges.map(([low, high], i) => (Math.log(low) + Math.log(high)) / 2 - Math.log(weightedOf(at(tasks, i))));
  const factors = offsets.map((offset) => Math.exp(Math.abs(offset)));
  const median = (values: readonly number[]): number => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length / 2;
    return sorted.length % 2 === 1 ? at(sorted, (sorted.length - 1) / 2) : (at(sorted, middle - 1) + at(sorted, middle)) / 2;
  };

  seedLog(w, "2026-10", linesFor(4));
  await collectOk(w);
  assert.deepEqual((await dataOf(w, "status")).self_check, unscored(4));

  seedLog(w, "2026-10", linesFor(5));
  await collectOk(w);
  const five = (await dataOf(w, "status")).self_check;
  assert.equal(five.n, 5);
  near(five.hit_rate, 4 / 5, "four of the five costs are inside their range");
  near(five.error_factor, median(factors.slice(0, 5)), "error factor");
  near(five.bias, Math.exp(median(offsets.slice(0, 5))), "bias");
  assert.notEqual(five.bias.toFixed(3), five.error_factor.toFixed(3), "the bias is not the error factor");
  assert.deepEqual([five.band_low, five.band_high], [0.4, 1], "the band of five tasks");

  seedLog(w, "2026-10", linesFor(6));
  await collectOk(w);
  const six = (await dataOf(w, "status")).self_check;
  assert.equal(six.n, 6);
  near(six.hit_rate, 4 / 6, "four of the six");
  near(six.error_factor, median(factors), "error factor of six");
  near(six.bias, Math.exp(median(offsets)), "bias of six");
  assert.deepEqual([six.band_low, six.band_high], [0.5, 1], "the band of six tasks");
});

test("TP-29: a damaged estimate log gives nulls and a counter, collect still succeeds, and nothing is deleted", async (t) => {
  const w = makeWorld(t);
  await thirtyTasksWithLog(w);
  // October stays readable: its lines give a keep time, so only the damage gate stops the
  // prune. The August file is open to others. It is damage, and the prune would delete it.
  const august = logFile(w, "2026-08");
  chmodSync(august, 0o644);

  const run = await cli(w, collectArgs(w));
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.counters.estimate_log_damaged, 1);
  assert.equal(run.env.data.counters.estimate_log_at_cap, 0);
  assert.equal(run.env.data.estimate_log.appended, 1, "a line is still written to a month file that is safe");
  assert.equal(run.env.data.estimate_log.pruned, 0);
  assert.deepEqual((await dataOf(w, "status")).self_check, unscored(null, null), "a damaged log: all seven values are null, stages included");
  assert.equal((await cli(w, ["doctor"])).env.data.counters.estimate_log_damaged, 1);
  assert.deepEqual(logNames(w), ["estimates-2026-06.jsonl", "estimates-2026-08.jsonl", "estimates-2026-10.jsonl", "estimates-2026-11.jsonl"]);

  chmodSync(august, 0o600);
  const healed = await collectOk(w);
  assert.equal(healed.data.counters.estimate_log_damaged, 0);
  const check = (await dataOf(w, "status")).self_check;
  assert.deepEqual([check.n, check.hit_rate], [30, 0], "every cost is above its logged range");
  assert.equal(healed.data.estimate_log.pruned, 2);
});

test("TP-29: a month file that others can read takes no line, so two collects change nothing and a repair writes each line once", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  // The month file of NOW holds an old line and is open to others: the read refuses it.
  seedLog(w, LOG_MONTH, [oldLine("OLD", "2026-11-01T08:00:00Z")]);
  chmodSync(logFile(w), 0o644);
  const size = statSync(logFile(w)).size;

  for (const pass of [1, 2]) {
    const run = await collectOk(w);
    assert.equal(run.data.counters.estimate_log_damaged, 1, `pass ${pass}`);
    assert.deepEqual(run.data.estimate_log, { appended: 0, refused_at_cap: 0, append_failed: 2, pruned: 0, prune_failed: 0 }, `pass ${pass}`);
    assert.equal(statSync(logFile(w)).size, size, `pass ${pass}: the file does not grow`);
  }

  chmodSync(logFile(w), 0o600);
  const repaired = await collectOk(w);
  assert.equal(repaired.data.counters.estimate_log_damaged, 0);
  assert.equal(repaired.data.estimate_log.appended, 2);
  assert.deepEqual(storedLines(w).map((line) => line["key"]), ["OLD", "A", "B"], "each line once");
});

test("TP-67: a task that ended and is not frozen yet keeps the month file of its line", async (t) => {
  const w = makeWorld(t);
  // Thirty tasks that the collect freezes, and one that ended 30 minutes before NOW. The
  // freeze delay is one hour, so that task is not in the history. No item is open.
  const frozen = Array.from({ length: 30 }, (_, i): CostTask => ({ label: `K${i}`, cost: 1000 + 50 * i }));
  await syncCostTasks(w, [...frozen, { label: "LATE", cost: 900, endAt: "2026-11-03T11:30:00Z" }], []);
  seedLog(w, "2026-11", frozen.map((task) => oldLine(task.label, "2026-11-02T08:00:00Z")));
  seedLog(w, "2026-10", [oldLine("LATE", "2026-10-15T08:00:00Z")]);
  seedLog(w, "2026-06", [oldLine("GONE", "2026-06-05T08:00:00Z")]);

  const run = await collectOk(w);
  assert.equal(run.data.counters.tasks_frozen, 30, "the task that ended 30 minutes ago is not frozen");
  assert.equal(run.data.estimate_log.pruned, 1, "only the file of the task that is gone");
  assert.deepEqual(logNames(w), ["estimates-2026-10.jsonl", "estimates-2026-11.jsonl"]);
});

test("TP-69: the next collect counts each month file at or above the cap, and the lines for a full month file are refused", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  const dir = prepareDataDir(dataDir(w), DEPS);
  assert.ok(dir.ok);
  const filler = "x".repeat(ESTIMATE_LOG_CAP_BYTES);
  writeFileSync(join(dir.value, "estimates-2026-10.jsonl"), filler, { mode: 0o600 });
  writeFileSync(join(dir.value, "estimates-2026-11.jsonl"), filler, { mode: 0o600 });
  writeFileSync(join(dir.value, "estimates-2026-09.jsonl"), filler.slice(1), { mode: 0o600 });

  const run = await collectOk(w);
  assert.equal(run.data.counters.estimate_log_at_cap, 2, "October and November, not September");
  assert.equal(run.data.counters.estimate_log_damaged, 0);
  assert.deepEqual(run.data.estimate_log, { appended: 0, refused_at_cap: 2, append_failed: 0, pruned: 0, prune_failed: 0 });
  assert.equal(statSync(logFile(w)).size, ESTIMATE_LOG_CAP_BYTES, "a refused line changes nothing");
  assert.equal((await cli(w, ["doctor"])).env.data.counters.estimate_log_at_cap, 2);
  assert.equal((await collectOk(w)).data.counters.estimate_log_at_cap, 2, "the next collect counts them again");
});

// Thirty finished tasks K0 to K29 and one open item. The log holds a line for each task in
// October, an old month file for a task that is gone, and an older one.
async function thirtyTasksWithLog(w: World): Promise<readonly CostTask[]> {
  const tasks = Array.from({ length: 30 }, (_, i): CostTask => ({ label: `K${i}`, cost: 1000 + 50 * i }));
  await syncCostTasks(w, tasks, [{ key: "OPEN1", tags: {} }]);
  seedLog(w, "2026-10", tasks.map((task) => oldLine(task.label, "2026-10-15T08:00:00Z")));
  seedLog(w, "2026-08", [oldLine("GONE", "2026-08-05T08:00:00Z")]);
  seedLog(w, "2026-06", [oldLine("GONE", "2026-06-05T08:00:00Z")]);
  return tasks;
}

test("TP-67: collect prunes after its append, and the files older than the cut month go", async (t) => {
  const w = makeWorld(t);
  await thirtyTasksWithLog(w);
  const { events, value: run } = await watchLog(t, [], () => cli(w, collectArgs(w)));
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data.estimate_log, { appended: 1, refused_at_cap: 0, append_failed: 0, pruned: 2, prune_failed: 0 });
  assert.equal(events[0], "append estimates-2026-11.jsonl", "the append comes first");
  assert.deepEqual(events.slice(1).sort(), ["remove estimates-2026-06.jsonl", "remove estimates-2026-08.jsonl"]);
  assert.deepEqual(logNames(w), ["estimates-2026-10.jsonl", "estimates-2026-11.jsonl"]);
});

test("TP-67: a month file removal failure is reported in the collect result, and collect still succeeds", async (t) => {
  const w = makeWorld(t);
  await thirtyTasksWithLog(w);
  const { value: run } = await watchLog(t, ["remove"], () => cli(w, collectArgs(w)));
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(run.env.data.estimate_log, { appended: 1, refused_at_cap: 0, append_failed: 0, pruned: 0, prune_failed: 2 });
  assert.deepEqual(logNames(w), ["estimates-2026-06.jsonl", "estimates-2026-08.jsonl", "estimates-2026-10.jsonl", "estimates-2026-11.jsonl"]);
  assert.equal((await dataOf(w, "status")).collect.at, NOW, "the snapshot was written");
  for (const name of ["appended", "refused_at_cap", "append_failed", "pruned", "prune_failed"]) {
    assert.equal(name in run.env.data.counters, false, `${name} is in the collect result only`);
  }
  const retry = await collectOk(w);
  assert.equal(retry.data.estimate_log.pruned, 2, "the next collect deletes them");
});

test("TP-47: with fewer than thirty finished tasks collect deletes no month file", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  seedLog(w, "2026-01", [oldLine("OLD", "2026-01-05T08:00:00Z")]);
  seedLog(w, "2026-10", THREE_COSTS.map((task) => oldLine(task.label, "2026-10-15T08:00:00Z")));
  const run = await collectOk(w);
  assert.equal(run.data.estimate_log.pruned, 0);
  assert.deepEqual(logNames(w), ["estimates-2026-01.jsonl", "estimates-2026-10.jsonl", "estimates-2026-11.jsonl"]);
});

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

test("doctor: counters, roots, quota reason codes and task counts, with no text from a source", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  recordQuota(w, { five_hour: { reason: "absent" }, week: point(40, WEEK_RESET) });
  await cli(w, ["tasks", "sync"], { stdin: SYNC_BODY });
  await collectOk(w);
  const run = await cli(w, ["doctor", "--claude-root", w.claude, "--codex-root", w.sb.path("no-codex")]);
  assert.equal(run.code, 0, run.text);
  const doctor = run.env.data;
  assert.deepEqual(Object.keys(doctor), ["store", "snapshot", "counters", "roots", "quota", "tasks", "cross_day_claude_keys", "pool", "limits"]);
  assert.deepEqual(doctor.limits, { gemini: { switch: "off", last_attempt_at: null, outcome: null, state: "unknown" }, kimi: KIMI_DOCTOR_OFF, grok: GROK_DOCTOR_NEW });
  assert.deepEqual(doctor.pool, { mode: "separate", reason: null });
  assert.deepEqual(doctor.store, { version: 2 });
  assert.deepEqual(doctor.snapshot, { state: "ok", stopped: null, at: NOW });
  assert.equal(doctor.counters.stopped_by, "none");
  assert.equal(doctor.counters.files, 2);
  assert.equal(doctor.counters.counted >= 5, true);
  assert.equal(doctor.counters.skipped.synthetic, 1);
  assert.equal(doctor.counters.tasks_frozen, 1);
  assert.deepEqual(doctor.roots, { claude: "scanned", codex: "missing", cursor: "missing", kimi: "missing" });
  assert.equal(doctor.quota.claude.unknown.five_hour, "absent");
  assert.equal(doctor.quota.claude.seven_day.pct, 40);
  assert.equal(doctor.quota.codex.source, "rollouts");
  assert.deepEqual(doctor.tasks, { windows: 2, open: 2, finished: 1, archive: { finished: 0, error: null } });
  assert.equal(doctor.counters.tasks_archive_refused, 0);
  assert.equal(doctor.cross_day_claude_keys, 0);
  for (const text of [CANARY, w.sb.root, "/work/", "alpha"]) assert.equal(run.text.includes(text), false, text);
  assert.equal(doctor.counters.codex_quota_appended, 7);
  assert.equal(doctor.counters.codex_quota_skipped, 1);
  assert.equal(doctor.counters.codex_quota_full, 0);
});

test("TP-39: doctor checks the current Cursor root and its parent, not the last scan", async (t) => {
  const w = makeWorld(t);
  await collectOk(w);
  const root = w.sb.path("cache", "cursor-usage");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const args = ["doctor", "--cursor-root", root];
  const safe = await cli(w, args);
  assert.equal(safe.code, 0, safe.text);
  assert.equal(safe.env.data.roots.cursor, "scanned");
  assert.equal(safe.env.data.counters.roots.cursor, "missing");

  for (const folder of [root, dirname(root)]) {
    chmodSync(folder, 0o770);
    const unsafe = await cli(w, args);
    assert.equal(unsafe.code, 0, unsafe.text);
    assert.equal(unsafe.env.data.roots.cursor, "unsafe");
    assert.equal(unsafe.text.includes(root), false);
    chmodSync(folder, 0o700);
  }
});

test("doctor: a quota month file at its cap shows in codex_quota_full, apart from the repeats", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  const dir = prepareDataDir(dataDir(w), DEPS);
  assert.ok(dir.ok);
  const month = join(dir.value, "quota-2026-11.jsonl");
  writeFileSync(month, `${"x".repeat(QUOTA_MONTH_CAP_BYTES - 40)}\n`, { mode: 0o600 });
  const collected = await collectOk(w);
  assert.equal(collected.data.counters.codex_quota_full, 7);
  const run = await cli(w, ["doctor", "--claude-root", w.claude, "--codex-root", w.codex]);
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.counters.codex_quota_appended, 0);
  assert.equal(run.env.data.counters.codex_quota_skipped, 1);
  assert.equal(run.env.data.counters.codex_quota_full, 7);
});

// ---------------------------------------------------------------------------
// Session tasks
// ---------------------------------------------------------------------------

const SESSION_CWD = "/work/session";

function sessionLine(id: string, at: number, cwd = SESSION_CWD): string {
  return claudeLine({ id, at: new Date(at).toISOString(), cwd, model: "claude-opus-5-6", input: 195 });
}

function sessionRepo(w: World, name: string): string {
  const root = w.sb.path("home", name);
  mkdirSync(join(root, ".git"), { recursive: true });
  return root;
}

function putCostSession(w: World, id: string, start: number, cost: number, root: string): void {
  const cwd = join(root, id);
  mkdirSync(cwd, { recursive: true });
  put(claudeFile(w, id), claudeLine({ id, at: new Date(start).toISOString(), cwd, model: "claude-opus-5-6", input: cost, output: 0 }));
}

function collectAt(w: World, nowMs: number): Promise<Envelope> {
  return collectOk(w, { io: { deps: { ...DEPS, nowMs: () => nowMs } } });
}

function sessionHistory(w: World) {
  const history = loadTaskHistory(dataDir(w), DEPS);
  assert.ok(history.ok);
  return history.value.entries;
}

async function syncSessionFixture(w: World, windows: readonly object[], open: readonly object[] = []): Promise<void> {
  const run = await cli(w, ["tasks", "sync"], { stdin: JSON.stringify({ windows, open }) });
  assert.equal(run.code, 0, run.text);
}

function syncedSessionWindow(start: number) {
  return { label: "synced", start: new Date(start - MINUTE_MS).toISOString(),
    end: new Date(start + MINUTE_MS).toISOString(), tags: {}, match: { folders: [SESSION_CWD] } };
}

function savedMadeTask(label: string, start: number, cost: number, tags: Readonly<Record<string, string>>) {
  return JSON.stringify({ version: 2, label, start, end: start + 1, tags, shared: false,
    claude: [cost, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0], features: {} });
}

function seedMadeHistory(w: World, lines: readonly string[], file: string = TASK_HISTORY_FILE): void {
  const dir = prepareDataDir(dataDir(w), DEPS);
  assert.ok(dir.ok);
  writeFileSync(join(dir.value, file), `${lines.join("\n")}\n`, { mode: 0o600 });
}

test("a row without a folder counts tokens but shows no task", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "no-folder"), sessionLine("no-folder", NOW - 30 * MINUTE_MS, ""));

  const { data: { counters } } = await collectOk(w);
  assert.partialDeepStrictEqual(counters, { counted: 1, made_new: 0 });
  assert.deepEqual((await dataOf(w, "status")).tasks, []);
  assert.deepEqual((await dataOf(w, "tasks")).tasks, []);
});

test("a Claude session shows week shares, freezes once, and never enters the synced windows", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 30 * MINUTE_MS;
  const cwd = join(sessionRepo(w, "my Répo"), "src");
  mkdirSync(cwd);
  put(claudeFile(w, "session"), sessionLine("recent", start, cwd));
  recordPoints(w, 5, 40);
  await syncSessionFixture(w, []);

  const first = await collectOk(w);
  assert.partialDeepStrictEqual(first.data.counters, { made_new: 1, repo_found: 1 });
  const { tasks } = await dataOf(w, "status");
  assert.equal(tasks.length, 1);
  const tags = { made: "1", repo: "my-R-po" };
  const label = `made:my-R-po:${start.toString(36)}`;
  assert.partialDeepStrictEqual(tasks[0], { label, start, open: true,
    shares: [{ subscription: "claude", weighted: 200, week_weighted: 200, week_pct: 40 }] });
  assert.deepEqual(tasks[0].tags, tags);
  const savedWindows = () => JSON.parse(readFileSync(join(dataDir(w), "windows.json"), "utf8")).windows;
  assert.deepEqual(savedWindows(), [], "after capture");

  const closed = await collectAt(w, start + HOUR_MS + 2);
  assert.equal(closed.data.counters.tasks_frozen, 1);
  const entry = at(sessionHistory(w), 0);
  assert.partialDeepStrictEqual(entry, { label, start, end: start + 1, totals: { claude: { weighted: 200 } } });
  assert.deepEqual(entry.tags, tags);
  assert.deepEqual(savedWindows(), [], "after freeze");
  assert.equal((await collectAt(w, start + 2 * HOUR_MS)).data.counters.tasks_frozen, 0);
  assert.deepEqual(savedWindows(), [], "after the next collect");
  assert.equal(sessionHistory(w).length, 1);
});

test("collect and doctor show the number of rows beyond the span folder limit", async (t) => {
  const w = makeWorld(t);
  const rows = Array.from({ length: 17 }, (_, i) => sessionLine(`folder-${i}`, NOW - 20 * MINUTE_MS + i, `/work/folder${i}`));
  put(claudeFile(w, "many-folders"), rows.join(""));
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { made_new: 1, made_folder_skipped: 1 });
  assert.equal((await dataOf(w, "doctor")).counters.made_folder_skipped, 1);
});

test("a row that a session writes during the scan keeps its task open", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 3 * HOUR_MS;
  const path = claudeFile(w, "busy");
  put(path, sessionLine("first", start));
  // The scan starts before the quiet hour ends. The clock passes that time after the scan.
  const saved = join(dataDir(w), "ledger.json");
  const nowMs = () => start + HOUR_MS + (existsSync(saved) ? 2_000 : -2_000);
  const first = await collectOk(w, { io: { deps: { ...DEPS, nowMs } } });
  assert.partialDeepStrictEqual(first.data.counters, { made_new: 1, tasks_frozen: 0 });

  appendFileSync(path, sessionLine("second", start + HOUR_MS - 1_000));
  assert.equal((await collectAt(w, start + HOUR_MS + 3_000)).data.counters.tasks_frozen, 0);
  assert.equal((await collectAt(w, NOW)).data.counters.tasks_frozen, 1);
  assert.deepEqual(sessionHistory(w).map(({ start: from, end }) => [from, end]), [[start, start + HOUR_MS - 999]]);
});

test("a Gemini estimate leaves out a finished task that an open session overlaps", async (t) => {
  const w = makeWorld(t);
  assert.equal((await cli(w, ["config", "gemini_limits", "on"])).code, 0);
  const starts = [450, 390, 330, 270, 150].map((minutes) => NOW - minutes * MINUTE_MS);
  starts.forEach((start, i) => put(claudeFile(w, `done-${i}`),
    sessionLine(`${i}-a`, start) + sessionLine(`${i}-b`, start + 15 * MINUTE_MS)));
  const sample = (at: number, pct: number) => {
    const week = { ...PROVIDER_WINDOW, pct, at, resets_at: NOW + 3 * 24 * HOUR_MS };
    const wrote = writeProviderLimits(dataDir(w), { gemini: { good_at: at, windows: [week] } }, { ...DEPS, nowMs: () => at });
    assert.ok(wrote.ok && wrote.value.gemini === "ok", JSON.stringify(wrote));
  };
  starts.forEach((start, i) => {
    sample(start - MINUTE_MS, 10 + 6 * i);
    sample(start + 16 * MINUTE_MS, 15 + 6 * i);
  });
  sample(NOW - MINUTE_MS, 40);
  providerFile(w, PROVIDER_STATE_FILE, { attempt_at: NOW - MINUTE_MS, next_at: NOW + 4 * MINUTE_MS, outcome: "ok" });
  const estimate = async () => {
    const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ subscription: "gemini", items: [{ key: "next", tags: {} }] }) });
    assert.equal(run.code, 0, run.text);
    return run.env.data.estimates[0];
  };
  assert.equal((await collectOk(w)).data.counters.tasks_frozen, 5);
  assert.partialDeepStrictEqual(await estimate(), { basis: "pct_delta", n: 5 }, "right after the pass that finished them");

  put(claudeFile(w, "open"), [140, 85, 30].map((minutes) => sessionLine(`open-${minutes}`, NOW - minutes * MINUTE_MS)).join(""));
  await collectOk(w);
  assert.partialDeepStrictEqual(await estimate(), { basis: "none", reason: "few_tasks", n: 4 });
});

test("an older session can add a folder without taking cost from its frozen task", async (t) => {
  const w = makeWorld(t);
  const at = NOW - 2 * HOUR_MS;
  const older = claudeFile(w, "older");
  const shared = "/work/shared";
  put(older, [-1, 50, 90].map((minutes) => sessionLine(`older-${minutes}`, at + minutes * MINUTE_MS, "/work/other")).join(""));
  put(claudeFile(w, "shared"), sessionLine("shared", at, shared));
  assert.equal((await collectOk(w)).data.counters.tasks_frozen, 1);
  appendFileSync(older, claudeLine({ id: "new-folder", at: new Date(at + 1).toISOString(), cwd: shared,
    model: "claude-opus-5-6", input: 100, output: 0 }));
  assert.equal((await collectAt(w, at + 3 * HOUR_MS)).data.counters.tasks_frozen, 1);
  assert.deepEqual(sessionHistory(w).map(({ start, totals }) => [start, totals.claude.weighted]),
    [[at, 200], [at - MINUTE_MS, 700]]);
});

test("a November session keeps its full task cost after the month changes", async (t) => {
  const w = makeWorld(t);
  const last = Date.parse("2026-11-20T17:50:00Z");
  const december = Date.parse("2026-12-02T12:00:00Z");
  put(claudeFile(w, "session"), sessionLine("november", last), last);
  assert.equal((await collectAt(w, last + 10 * MINUTE_MS)).data.counters.tasks_frozen, 0);
  assert.equal((await collectAt(w, december)).data.counters.tasks_frozen, 1);
  assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [200]);
});

test("status and estimate use the same ranges after made history and the first open item sync", async (t) => {
  const w = makeWorld(t);
  const root = sessionRepo(w, "alpha");
  const items = [{ key: "queued", tags: { repo: "alpha" } }];
  for (const [i, { cost }] of THREE_COSTS.entries()) {
    putCostSession(w, `fit${i}`, NOW - (i + 2) * HOUR_MS, cost, root);
  }
  recordPoints(w, 5, 10);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 3, repo_found: 3 });
  await syncSessionFixture(w, [], items);
  await collectOk(w);

  const { estimates } = await dataOf(w, "status");
  assert.partialDeepStrictEqual(estimates, [{ key: "queued", basis: "wide", basis_name: "all", count: 3 }]);
  assert.deepEqual((await dataOf(w, "estimate", { stdin: JSON.stringify({ items }) })).estimates, estimates);
});

test("made history with a repo adjusts the shared range and supplies past costs", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "session"), sessionLine("calibration", NOW - 5 * MINUTE_MS));
  recordPoints(w, 5, 10);
  const older = [1000, 2000, 4000];
  const repoCosts = [4000, 2000, 1000, 1000, 2000, 2000, 4000, 4000, 4000];
  const sharedCosts = [...Array<number>(8).fill(1000), ...Array<number>(4).fill(2000), ...Array<number>(6).fill(4000)];
  const alpha = sessionRepo(w, "alpha");
  const plain = w.sb.path("home", "plain");
  for (const [i, cost] of [...older, ...repoCosts, ...sharedCosts].entries()) {
    const start = NOW - (i < older.length ? 4 : 2) * HOUR_MS - i;
    putCostSession(w, `shift-${i}`, start, cost, i >= older.length && i < older.length + repoCosts.length ? alpha : plain);
  }
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 30, repo_found: 9, repo_none: 21 });

  const items = [{ key: "A", tags: { repo: "alpha" } }, { key: "B", tags: {} }];
  const [shifted, shared]: StatusData["estimates"] = (await dataOf(w, "estimate", { stdin: JSON.stringify({ items }) })).estimates;
  assert.ok(shifted?.basis === "wide" && shared?.basis === "wide");
  assert.equal(shifted.basis_project, null);
  for (const field of ["low_pct", "typical_pct", "budget_pct", "high_pct"] as const) {
    const base = shared[field];
    const value = shifted[field];
    assert.ok(base !== null && value !== null, field);
    near(value / base, 2 ** (2 / 18), field);
  }
  const perPct = await perPctOf(w);
  assert.deepEqual(shifted.guide_pct, repoCosts.slice(0, 3).map((cost) => cost / perPct));
});

test("made history keeps repo tags and takes the project range without the shared shift", async (t) => {
  const prototypeKeys = Reflect.ownKeys(Object.prototype);
  const w = makeWorld(t);
  const repos = ["__proto__", "constructor"];
  const items = repos.map((repo, i) => ({ key: `queued${i}`, tags: { repo } }));
  const start = NOW - 2 * HOUR_MS;
  const roots = new Map(repos.map((repo) => [repo, sessionRepo(w, repo)]));
  for (const [i, { label, cost, tags }] of projectCosts("__proto__", "constructor").entries()) {
    const root = roots.get(tags?.project ?? "");
    assert.ok(root !== undefined);
    putCostSession(w, label, start - i, cost, root);
  }
  for (const [repo, root] of roots) {
    putCostSession(w, `${repo}-active`, NOW - 5 * MINUTE_MS, 200, root);
  }
  recordPoints(w, 5, 100);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 18, repo_found: 20 });

  const history = sessionHistory(w);
  assert.deepEqual([...new Set(history.map(({ tags }) => tags.repo))].sort(), repos);
  assert.ok(history.every(({ tags }) => Object.getPrototypeOf(tags) === Object.prototype));
  const { tasks } = await dataOf(w, "status");
  const tagged = (tasks as StatusData["tasks"]).filter(({ tags }) => tags.repo !== undefined);
  assert.deepEqual([...new Set(tagged.map(({ tags }) => tags.repo))].sort(), repos);
  assert.ok(tagged.every(({ tags }) => Object.getPrototypeOf(tags) === Object.prototype));

  await syncSessionFixture(w, [], items);
  await collectOk(w);
  const { estimates } = await dataOf(w, "status");
  const estimate = await dataOf(w, "estimate", { stdin: JSON.stringify({ items }) });
  const estimatedRanges: StatusData["estimates"] = estimate.estimates;
  assert.deepEqual(estimatedRanges.map((range) => {
    assert.ok(range.basis === "wide");
    return range.basis_project;
  }), repos);
  assert.equal(Object.getPrototypeOf(estimate), Object.prototype);
  assert.ok(estimatedRanges.every((range) => Object.getPrototypeOf(range) === Object.prototype));
  assert.deepEqual(estimatedRanges, estimates);
  const perPct = await perPctOf(w);
  const ranges: StatusData["estimates"] = estimates;
  for (const [i, range] of ranges.entries()) {
    const min = i === 0 ? 1_000 : 100_000;
    assert.ok(range.basis === "wide" && range.high_pct !== null);
    assert.equal(range.basis_project, repos[i]);
    near(range.low_pct, min / perPct, "project low");
    near(range.high_pct, min * 1.08 / perPct, "project high");
    assert.deepEqual(range.guide_pct, [min, min * 1.01, min * 1.02].map((cost) => cost / perPct));
  }
  assert.equal(ranges.length, repos.length);
  assert.deepEqual(Reflect.ownKeys(Object.prototype), prototypeKeys);
});

test("Codex logs alone give a finished session task", async (t) => {
  const w = makeWorld(t);
  const cwd = sessionRepo(w, "codex-repo");
  put(codexFile(w, "parent"), fixtureText("codex-basic.jsonl").replaceAll('"/work/alpha"', JSON.stringify(cwd)));
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, repo_found: 1 });
  const entry = at(sessionHistory(w), 0);
  assert.deepEqual(entry.tags, { made: "1", repo: "codex-repo" });
  assert.ok(entry.label.startsWith("made:codex-repo:"));
  assert.equal(entry.totals.codex.input, 1300);
  assert.equal(entry.totals.claude.weighted, 0);
});

const NO_REPO_LOOKUPS = { repo_found: 0, repo_none: 0, repo_refused: 0, repo_skipped: 0 };

function watchGitProbes(t: TestContext, w: World) {
  const paths: string[] = [];
  const original = fs.lstatSync;
  const spy = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof original>) => {
    const path = String(args[0]);
    if (path.includes("/.git")) {
      paths.push(path);
      assert.ok(path.startsWith(`${w.sb.root}/`), "repo probe left the sandbox");
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  return paths;
}

test("repo_tags off keeps saved identity and makes new spans without repo tags or probes", async (t) => {
  const w = makeWorld(t);
  const cwd = sessionRepo(w, "alpha");
  const paths = watchGitProbes(t, w);
  const first = NOW - 30 * MINUTE_MS;
  const file = claudeFile(w, "repeat");
  put(file, sessionLine("first", first, cwd));
  assert.equal((await collectOk(w)).data.counters.repo_found, 1);
  assert.deepEqual(paths, [join(cwd, ".git")]);

  assert.equal((await cli(w, ["config", "repo_tags", "off"])).code, 0);
  const same = first + 2 * HOUR_MS;
  put(file, sessionLine("first", first, cwd) + sessionLine("same", same, cwd));
  put(claudeFile(w, "new"), sessionLine("new", same, sessionRepo(w, "beta")));
  const pass = await collectAt(w, same + HOUR_MS + 2);
  assert.partialDeepStrictEqual(pass.data.counters, { ...NO_REPO_LOOKUPS, made_new: 2, tasks_frozen: 3 });
  assert.deepEqual(paths, [join(cwd, ".git")]);
  assert.deepEqual(tasksByStart(w).map(({ label, start, tags }) => [label, start, tags]), [
    [`made:alpha:${first.toString(36)}`, first, { made: "1", repo: "alpha" }],
    [`made:${same.toString(36)}`, same, { made: "1" }],
    [`made:${same.toString(36)}:1`, same, { made: "1" }],
  ]);
});

test("repo lookup uses the injected home and reports refusals without path text", async (t) => {
  const w = makeWorld(t);
  const home = w.sb.path("repo-home");
  const inside = join(home, "inside");
  const outside = sessionRepo(w, "outside");
  mkdirSync(join(inside, ".git"), { recursive: true });
  const paths = watchGitProbes(t, w);
  put(claudeFile(w, "inside"), sessionLine("inside", NOW - 30 * MINUTE_MS, inside));
  put(claudeFile(w, "outside"), sessionLine("outside", NOW - 30 * MINUTE_MS, outside));
  put(claudeFile(w, "network"), sessionLine("network", NOW - 30 * MINUTE_MS, "/Volumes/fixture"));

  const run = await cli(w, collectArgs(w), { io: { homeDir: home } });
  assert.equal(run.code, 0, run.text);
  assert.partialDeepStrictEqual(run.env.data.counters, { ...NO_REPO_LOOKUPS, repo_found: 1, repo_refused: 1, repo_skipped: 1 });
  assert.deepEqual(paths, [join(inside, ".git")]);
  assert.equal(run.stderr, "");
  const doctor = await dataOf(w, "doctor");
  assert.deepEqual(doctor.counters, run.env.data.counters);
  for (const forbidden of [home, outside, "outside", "inside"]) {
    assert.equal(JSON.stringify(doctor.counters).includes(forbidden), false);
  }
});

test("a two-hour gap in one session gives two tasks with separate bucket totals", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 4 * HOUR_MS;
  put(claudeFile(w, "session"), sessionLine("early", start) + sessionLine("late", start + 2 * HOUR_MS));

  await collectOk(w);
  assert.deepEqual(sessionHistory(w).map((entry) => [entry.start, entry.totals.claude.weighted, entry.shared]),
    [[start, 200, false], [start + 2 * HOUR_MS, 200, false]]);
});

test("an earlier frozen span still splits its slot with the span that closes later", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 30 * MINUTE_MS;
  put(claudeFile(w, "session-a"), sessionLine("split-a", start));
  put(claudeFile(w, "session-b"), sessionLine("split-b", start + 5 * MINUTE_MS));

  await collectOk(w);
  assert.equal((await collectAt(w, start + HOUR_MS + 2)).data.counters.tasks_frozen, 1);
  assert.equal((await collectAt(w, start + HOUR_MS + 6 * MINUTE_MS)).data.counters.tasks_frozen, 1);
  assert.deepEqual(sessionHistory(w).map((entry) => [entry.totals.claude.weighted, entry.shared]), [[200, true], [200, true]]);
});

test("each synced task input on its own prevents session tasks, also with an archive that cannot be read", async (t) => {
  const old = [["made:old", 200]];
  for (const [source, badArchive, expected] of [
    ["window", false, [["synced", 200]]], ["open item", false, []], ["history", false, old], ["archive", false, old],
    ["window", true, [["synced", 200]]], ["open item", true, []], ["history", true, old],
  ] as const) {
    const w = makeWorld(t);
    const start = NOW - 2 * HOUR_MS;
    const name = `${source}, archive ${badArchive ? "damaged" : "good"}`;
    const synced = [savedMadeTask("made:old", start, 200, {})];
    put(claudeFile(w, "session"), sessionLine("blocked", start));
    if (source === "window") await syncSessionFixture(w, [syncedSessionWindow(start)]);
    if (source === "open item") await syncSessionFixture(w, [], [{ key: "queued", tags: {} }]);
    if (source === "history") seedMadeHistory(w, synced);
    if (source === "archive") seedMadeHistory(w, synced, TASK_ARCHIVE_FILE);
    if (badArchive) seedMadeHistory(w, ["{bad"], TASK_ARCHIVE_FILE);

    assert.equal((await collectOk(w)).data.counters.made_new, 0, name);
    assert.deepEqual(sessionHistory(w).map(({ label, totals }) => [label, totals.claude.weighted]), expected, name);
    assert.equal(existsSync(join(dataDir(w), MADE_TASKS_FILE)), false, name);
  }
});

test("the first sync clears pending spans, keeps history, and can count a past made window again", async (t) => {
  const w = makeWorld(t);
  const done = NOW - 2 * HOUR_MS;
  put(claudeFile(w, "session-done"), sessionLine("done", done));
  put(claudeFile(w, "session-pending"), sessionLine("pending", NOW - 30 * MINUTE_MS));
  await collectOk(w);
  await syncSessionFixture(w, [syncedSessionWindow(done)]);

  await collectAt(w, NOW + HOUR_MS);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir(w), MADE_TASKS_FILE), "utf8")).records, []);
  assert.deepEqual(sessionHistory(w).map(({ label, totals }) => [label, totals.claude.weighted]),
    [[`made:${done.toString(36)}`, 200], ["synced", 200]]);
});

test("an incomplete Claude replay postpones session freezes until its backlog is empty", async (t) => {
  const w = makeWorld(t);
  const path = claudeFile(w, "session");
  const early = sessionLine("replay-a", NOW - 4 * HOUR_MS);
  put(path, early + sessionLine("replay-b", NOW - 2 * HOUR_MS));
  await syncSessionFixture(w, [], [{ key: "queued", tags: {} }]);
  await collectOk(w);
  await syncSessionFixture(w, []);
  const ledger = join(dataDir(w), LEDGER_FILE);
  const saved = JSON.parse(readFileSync(ledger, "utf8"));
  saved.files[fileKeyOf(path)].rev = 2;
  writeFileSync(ledger, JSON.stringify(saved));

  const partial = await collectOk(w, { io: { budget: { ...DEFAULT_BUDGET, bytes: Buffer.byteLength(early) },
    deps: { ...DEPS, nowMs: () => NOW + 2 * DAY_MS } } });
  assert.partialDeepStrictEqual(partial.data, { state: "counting", counters: { made_new: 1, tasks_frozen: 0 } });
  assert.equal(Object.hasOwn(partial.data, "note"), false);
  assert.equal(sessionHistory(w).length, 0);
  assert.equal((await collectOk(w)).data.counters.tasks_frozen, 2);
});

test("an unsafe log root delays session tasks but leaves synced tasks unchanged", async (t) => {
  for (const synced of [false, true]) {
    const w = makeWorld(t);
    const start = NOW - 2 * HOUR_MS;
    put(claudeFile(w, "session"), sessionLine("unsafe", start));
    rmdirSync(w.codex);
    writeFileSync(w.codex, "not a folder");
    if (synced) await syncSessionFixture(w, [syncedSessionWindow(start)]);

    const pass = await collectOk(w);
    assert.partialDeepStrictEqual(pass.data.counters, { roots: { codex: "unsafe" }, backlog_bytes: 0,
      made_new: synced ? 0 : 1, tasks_frozen: synced ? 1 : 0 });
  }
});

const SESSION_LOG_NOTE = "tokenmeter could not read all Claude and Codex log files. A session task waits up to 24 hours for them. Then it finishes with the tokens that tokenmeter could read.";

for (const source of ["kimi", "cursor"] as const) {
  test(`a refused ${source} file does not delay a session task`, async (t) => {
    const w = makeWorld(t);
    const start = NOW - 2 * HOUR_MS;
    const root = source === "kimi" ? join(w.sb.home, ".kimi-code", "sessions") : w.sb.path("cursor");
    const name = source === "kimi"
      ? "wd_work_0123456789ab/session_00000000-0000-4000-8000-000000000001/agents/main/wire.jsonl"
      : "12345/cursor-usage.jsonl";
    put(claudeFile(w, "session"), sessionLine("session", start));
    put(join(root, name), "{}\n", Date.parse("2025-01-01T00:00:00Z"));
    chmodSync(join(root, name), 0o644);

    const args = source === "kimi" ? collectArgs(w) : [...collectArgs(w), "--cursor-root", root];
    const run = await cli(w, args);
    assert.equal(run.code, 0, run.text);
    assert.equal(run.env.data.counters.unreadable, 1);
    assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [200]);
    assert.equal(run.env.data.counters.made_incomplete, 0);
    assert.equal(Object.hasOwn(run.env.data, "note"), false);
  });
}

test("a Cursor backlog does not delay a session task", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const line = sessionLine("session", start);
  const root = w.sb.path("cursor");
  const path = join(root, "12345", "cursor-usage.jsonl");
  put(claudeFile(w, "session"), line, NOW);
  put(path, "{}\n");
  chmodSync(path, 0o600);

  const run = await cli(w, [...collectArgs(w), "--cursor-root", root], {
    io: { budget: { ...DEFAULT_BUDGET, bytes: Buffer.byteLength(line) } },
  });
  assert.equal(run.code, 0, run.text);
  assert.equal(run.env.data.state, "counting");
  assert.ok(run.env.data.counters.backlog_bytes > 0);
  assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [200]);
  assert.equal(run.env.data.counters.made_incomplete, 0);
  assert.equal(Object.hasOwn(run.env.data, "note"), false);
});

for (const source of ["Claude file", "Codex file", "capped Claude folder"] as const) {
  test(`a ${source} that cannot be read delays a session task for 24 hours after it closes`, async (t) => {
    const w = makeWorld(t);
    const start = NOW - 2 * HOUR_MS;
    put(claudeFile(w, "session"), sessionLine("session", start));
    if (source === "capped Claude folder") {
      const folder = join(w.claude, "capped");
      mkdirSync(folder);
      for (let i = 0; i <= MAX_ENTRIES_PER_FOLDER; i += 1) writeFileSync(join(folder, `entry-${i}`), "");
    } else {
      const path = source === "Claude file" ? claudeFile(w, "refused") : codexFile(w, "refused");
      put(path, "{}\n");
      chmodSync(path, 0o000);
    }

    for (const nowMs of [start + DAY_MS, start + DAY_MS + HOUR_MS]) {
      const pass = await collectAt(w, nowMs);
      assert.equal(sessionHistory(w).length, 0);
      assert.equal(pass.data.state, "ok");
      assert.equal(pass.data.counters.backlog_bytes, 0);
    }
    const late = await collectAt(w, start + DAY_MS + HOUR_MS + 1);
    assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [200]);
    assert.partialDeepStrictEqual(late.data, { state: "ok", note: SESSION_LOG_NOTE, counters: { made_incomplete: 1 } });
    assert.equal((await dataOf(w, "doctor")).counters.made_incomplete, 1);
    const next = await collectAt(w, start + DAY_MS + HOUR_MS + MINUTE_MS);
    assert.partialDeepStrictEqual(next.data, { note: SESSION_LOG_NOTE, counters: { made_incomplete: 0 } });
  });
}

function unreadableSubagent(w: World, start: number): string {
  const path = join(dirname(claudeFile(w, "session")), "session", "subagents", "agent-child.jsonl");
  put(claudeFile(w, "session"), sessionLine("parent", start));
  put(path, sessionLine("child", start + MINUTE_MS));
  chmodSync(path, 0o000);
  return path;
}

test("a subagent file that becomes readable before the limit adds its cost to the same task", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const path = unreadableSubagent(w, start);

  const blocked = await collectOk(w);
  assert.equal(blocked.data.counters.unreadable, 1);
  assert.equal(sessionHistory(w).length, 0);
  assert.equal(blocked.data.note, SESSION_LOG_NOTE);

  chmodSync(path, 0o600);
  const restored = await collectAt(w, NOW + HOUR_MS);
  assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [400]);
  assert.equal(restored.data.counters.made_incomplete, 0);
  assert.equal(Object.hasOwn(restored.data, "note"), false);
});

test("rows read after the wait limit do not count any tokens twice", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const path = unreadableSubagent(w, start);
  const finish = start + DAY_MS + 2 * HOUR_MS;

  await collectAt(w, finish);
  assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [200]);
  chmodSync(path, 0o600);
  const restored = await collectAt(w, finish + HOUR_MS);
  assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [200, 200]);
  assert.equal(savedTokens(w), 390);
  assert.equal(restored.data.counters.made_incomplete, 0);
});

test("a failed session store write leaves the store unchanged and the next pass saves the rows once", async (t) => {
  const w = makeWorld(t);
  const dir = dataDir(w);
  const start = NOW - 2 * HOUR_MS;
  const last = start + MINUTE_MS;
  const path = claudeFile(w, "session");
  put(path, sessionLine("first", start), start);
  await collectAt(w, start + 2 * MINUTE_MS);
  appendFileSync(path, sessionLine("second", last));
  const savedFiles = () => readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))] as const);
  const before = savedFiles();
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    const name = String(args[0]);
    if (dirname(name) === dir && basename(name).startsWith(`.${MADE_TASKS_FILE}.`)) {
      throw Object.assign(new Error("stage refused"), { code: "EACCES" });
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    const failed = await cli(w, collectArgs(w));
    assert.equal(failed.code, 1);
    assert.equal(failed.text, '{"schema":"tokenmeter.v1","ok":false,"error":{"code":"internal_error","hint":"Could not save made-tasks.json."}}\n');
    assert.equal(failed.stderr, "");
    assert.deepEqual(savedFiles(), before);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }

  const retry = await collectOk(w);
  assert.partialDeepStrictEqual(retry.data.counters, { counted: 1, tasks_frozen: 1 });
  assert.equal(savedTokens(w), 390);
  const made = loadMadeRecords(dir, DEPS);
  assert.equal(made.state, "ready");
  assert.deepEqual(made.records.map((record) => [record.start, record.last]), [[start, last]]);
  assert.deepEqual(sessionHistory(w).map(({ totals }) => totals.claude.weighted), [400]);
});

for (const [kind, text] of Object.entries({ damaged: "{bad", newer: '{"version":100}', "over cap": " ".repeat(FILE_CAPS.made + 1) })) {
  test(`a ${kind} session store does not stop token collection or a synced freeze`, async (t) => {
    for (const synced of [false, true]) {
      const w = makeWorld(t);
      const start = NOW - 2 * HOUR_MS;
      put(claudeFile(w, "session"), sessionLine("refused", start));
      await syncSessionFixture(w, synced ? [syncedSessionWindow(start)] : []);
      const path = join(dataDir(w), MADE_TASKS_FILE);
      writeFileSync(path, text, { mode: 0o600 });

      const pass = await collectOk(w);
      assert.partialDeepStrictEqual(pass.data.counters, { made_store_refused: 1, counted: 1, tasks_frozen: synced ? 1 : 0 });
      assert.equal(savedTokens(w), 195);
      assert.ok(readFileSync(path, "utf8") === text, "the file changed");
    }
  });
}

test("session labels that exhaust the retry bound count as skipped", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 30 * MINUTE_MS;
  const names = Array.from({ length: 10 }, (_, i) => `session${i}`);
  for (const name of names) put(claudeFile(w, name), sessionLine(name, start));

  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { made_new: 10, made_skipped: 1 });
});

test("a saved frozen span out of history only splits the new span's cost", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const savedPath = claudeFile(w, "session-saved");
  put(savedPath, sessionLine("saved", start));
  put(claudeFile(w, "session-new"), sessionLine("new", start + MINUTE_MS));
  await syncSessionFixture(w, []);
  writeFileSync(join(dataDir(w), MADE_TASKS_FILE), madeTasksText([{
    key: fileKeyOf(savedPath), folders: [{ key: fileKeyOf(folderKey(SESSION_CWD)), first: start, last: start }],
    start, last: start, repo: null, frozen: true,
  }]), { mode: 0o600 });

  assert.equal((await collectOk(w)).data.counters.tasks_frozen, 1);
  assert.deepEqual(sessionHistory(w).map((entry) => [entry.start, entry.totals.claude.weighted, entry.shared]), [[start + MINUTE_MS, 200, true]]);
});

test("a span too old for a full history does not count as frozen", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 3 * HOUR_MS;
  put(claudeFile(w, "session"), sessionLine("too-old", start));
  // Use tasks that need no day split. This test checks the admission of a new span.
  const priced = (label: string, at: number) => JSON.stringify({
    ...JSON.parse(savedMadeTask(label, at, 200, { made: "1" })),
    models: { claude: { "claude-opus-5-6": [200, 0, 0, 0, 0] } },
  });
  seedMadeHistory(w, Array.from({ length: TASK_HISTORY_TOTAL_MAX - TASK_HISTORY_MAX }, (_, i) =>
    priced(`made:archive${i}`, NOW - HOUR_MS + i)), TASK_ARCHIVE_FILE);
  seedMadeHistory(w, Array.from({ length: TASK_HISTORY_MAX }, (_, i) =>
    priced(`made:kept${i}`, start + HOUR_MS + i)));
  const inodes = () => [TASK_ARCHIVE_FILE, TASK_HISTORY_FILE].map((name) => statSync(join(dataDir(w), name)).ino);
  const before = inodes();

  for (const nowMs of [NOW, NOW + HOUR_MS]) {
    assert.partialDeepStrictEqual((await collectAt(w, nowMs)).data.counters, { tasks_frozen: 0, tasks_total: TASK_HISTORY_TOTAL_MAX });
    assert.deepEqual(inodes(), before);
  }
});

const TASK_FILES = [TASK_HISTORY_FILE, TASK_WINDOWS_FILE] as const;

function savedTokens(w: World): number {
  const rows = loadBucketRows(dataDir(w), NOW, DEPS);
  assert.ok(rows.ok);
  return rows.value.reduce((sum, { tokens }) => sum + tokens.input, 0);
}

function tasksByStart(w: World) {
  return [...sessionHistory(w)].sort((a, b) => a.start - b.start);
}

async function collectDamaged(w: World, nowMs: number): Promise<void> {
  const taskFiles = () => TASK_FILES.map((name) => readFileSync(join(dataDir(w), name), "utf8"));
  const before = taskFiles();
  const run = await cli(w, collectArgs(w), { io: { deps: { ...DEPS, nowMs: () => nowMs } } });
  assert.equal(run.code, 1);
  assert.equal(failureOf(run), "store_corrupt");
  assert.deepEqual(taskFiles(), before);
  assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt");
}

test("a damaged task file still saves spans and respects repo_tags", async (t) => {
  for (const enabled of [true, false]) {
    const w = makeWorld(t);
    const cwd = sessionRepo(w, "retry");
    await syncSessionFixture(w, []);
    if (!enabled) assert.equal((await cli(w, ["config", "repo_tags", "off"])).code, 0);
    writeFileSync(join(dataDir(w), TASK_HISTORY_FILE), "{bad\n", { mode: 0o600 });
    put(claudeFile(w, "new"), sessionLine("pending", NOW - 30 * MINUTE_MS, cwd));

    await collectDamaged(w, NOW);
    const made = loadMadeRecords(dataDir(w), DEPS);
    assert.equal(made.state, "ready");
    assert.deepEqual(made.records.map(({ repo }) => repo), [enabled ? "retry" : null]);
    assert.equal(savedTokens(w), 195);
  }
});

for (const file of TASK_FILES) {
  test(`collect saves Codex quota samples before it stops for a damaged ${file}`, async (t) => {
    const w = makeWorld(t);
    await syncSessionFixture(w, []);
    writeFileSync(join(dataDir(w), TASK_HISTORY_FILE), "", { mode: 0o600 });
    writeFileSync(join(dataDir(w), file), "{bad\n", { mode: 0o600 });
    put(codexFile(w, "limits"), fixtureText("codex-basic.jsonl"));

    await collectDamaged(w, NOW);

    assert.deepEqual(readQuotaSamples(dataDir(w), ["2026-11"], NOW, DEPS).map(({ provider, window, usedPercent }) =>
      [provider, window, usedPercent]), [
      ["codex", "five_hour", 12.5], ["codex", "week", 40],
      ["codex", "five_hour", 15], ["codex", "week", 41],
      ["codex", "five_hour", 16],
      ["codex", "five_hour", 20], ["codex", "week", 42],
    ]);
  });

  for (const runs of [1, 2]) {
    test(`a damaged ${file} saves the tokens in ${runs} run(s), and the repaired run makes each task once`, async (t) => {
      const done = NOW - 2 * HOUR_MS;
      const live = NOW - 30 * MINUTE_MS;
      const steps = [
        { at: NOW + 2 * HOUR_MS, lines: { done: sessionLine("late", done + MINUTE_MS),
          live: sessionLine("live-2", live + 50 * MINUTE_MS), fresh: sessionLine("fresh-1", NOW + 90 * MINUTE_MS) } },
        { at: NOW + 4 * HOUR_MS, lines: { live: sessionLine("live-3", live + 100 * MINUTE_MS),
          fresh: sessionLine("fresh-2", NOW + 3 * HOUR_MS) } },
      ].slice(0, runs);
      const start = async () => {
        const w = makeWorld(t);
        await syncSessionFixture(w, []);
        put(claudeFile(w, "done"), sessionLine("done-1", done));
        put(claudeFile(w, "live"), sessionLine("live-1", live));
        assert.equal((await collectOk(w)).data.counters.tasks_frozen, 1);
        return w;
      };
      const addLines = (w: World, lines: Readonly<Record<string, string>>) => {
        for (const [name, text] of Object.entries(lines)) {
          const path = claudeFile(w, name);
          put(path, (existsSync(path) ? readFileSync(path, "utf8") : "") + text);
        }
      };

      const w = await start();
      const path = join(dataDir(w), file);
      const good = readFileSync(path, "utf8");
      writeFileSync(path, "{bad\n", { mode: 0o600 });
      let tokens = savedTokens(w);
      for (const { at: nowMs, lines } of steps) {
        addLines(w, lines);
        await collectDamaged(w, nowMs);
        tokens += 195 * Object.keys(lines).length;
        assert.equal(savedTokens(w), tokens);
      }

      // The logs can be gone at the repair: the spans are saved with the tokens.
      for (const name of ["done", "live", "fresh"]) fs.unlinkSync(claudeFile(w, name));
      writeFileSync(path, good, { mode: 0o600 });
      const repaired = NOW + 6 * HOUR_MS;
      await collectAt(w, repaired);
      assert.equal(savedTokens(w), tokens);

      // The same logs with no pass between the good runs.
      const control = await start();
      for (const { lines } of steps) addLines(control, lines);
      await collectAt(control, repaired);
      assert.deepEqual(tasksByStart(w), tasksByStart(control));
      assert.equal(tasksByStart(w).length, 3 + runs);
      assert.equal((await collectAt(w, repaired + HOUR_MS)).data.counters.tasks_frozen, 0);
    });
  }
}

test("a damaged task file gives a synced user no session task and loses no synced cost", async (t) => {
  for (const file of TASK_FILES) {
    const w = makeWorld(t);
    const start = NOW - 2 * HOUR_MS;
    await syncSessionFixture(w, [syncedSessionWindow(start)]);
    const path = join(dataDir(w), file);
    const good = existsSync(path) ? readFileSync(path, "utf8") : "";
    writeFileSync(join(dataDir(w), TASK_HISTORY_FILE), "", { mode: 0o600 });
    writeFileSync(path, "{bad\n", { mode: 0o600 });
    put(claudeFile(w, "session"), sessionLine("synced-row", start));
    await collectDamaged(w, NOW);
    assert.equal(savedTokens(w), 195, file);

    writeFileSync(path, good, { mode: 0o600 });
    await collectOk(w);
    assert.deepEqual(sessionHistory(w).map(({ label, totals }) => [label, totals.claude.weighted]), [["synced", 200]], file);
    const made = loadMadeRecords(dataDir(w), DEPS);
    assert.deepEqual(made, { state: "ready", records: [] }, file);
  }
});

const ARCHIVE_NOTE = "tokenmeter could not read tasks-archive.jsonl. If a newer tokenmeter wrote it, update tokenmeter. To repair it, stop scheduled collect runs first. Let the current pass finish. Move the archive out and repair it. Do not replace a new archive with the old one. Merge them first. Put the repaired archive back. Run collect to check it. If the archive passes the check, restart the schedule. Until repair, only tasks.jsonl counts. It keeps at most 5,000 tasks, and a task that falls out of it is lost.";

const ARCHIVE_LIMITS = { lines: TASK_HISTORY_TOTAL_MAX, bytes: FILE_CAPS.tasksArchive };

for (const [kind, error, damage] of refusedHistories(savedMadeTask("A-1", NOW - DAY_MS, 1000, {}), ARCHIVE_LIMITS)) {
  test(`collect, estimate and doctor continue and show a refused archive: ${kind}`, async (t) => {
    const w = makeWorld(t);
    await syncCostTasks(w, THREE_COSTS, []);
    const estimateBoth = async () => {
      const items = [{ key: "next", tags: {} }];
      const runs = [];
      for (const subscription of ["claude", "gemini"]) {
        runs.push(await dataOf(w, "estimate", { stdin: JSON.stringify({ subscription, items }) }));
      }
      return runs;
    };
    const clean = await collectOk(w);
    assert.equal(clean.data.counters.tasks_archive_refused, 0);
    assert.equal(Object.hasOwn(clean.data, "note"), false);
    const estimates = await estimateBoth();
    assert.ok(estimates.every((data) => !Object.hasOwn(data, "note")));

    damage(join(dataDir(w), TASK_ARCHIVE_FILE));
    const archive = () => folderState(dataDir(w)).get(TASK_ARCHIVE_FILE);
    const before = archive();
    const pass = await collectOk(w);
    assert.equal(pass.data.note, ARCHIVE_NOTE);
    assert.partialDeepStrictEqual(pass.data.counters, { tasks_archive_refused: 1, tasks_total: 3 });
    assert.deepEqual(await estimateBoth(), estimates.map((data) => ({ ...data, note: ARCHIVE_NOTE })));
    const doctor = await dataOf(w, "doctor");
    assert.deepEqual(doctor.tasks, { windows: 3, open: 0, finished: 3, archive: { finished: 0, error } });
    assert.equal(doctor.counters.tasks_archive_refused, 1);
    assert.equal(archive(), before);
  });
}

test("doctor shows the tasks of the archive apart, and the total counts each task once", async (t) => {
  const w = makeWorld(t);
  await collectOk(w);
  const [first, second, third] = [1, 2, 3].map((i) => savedMadeTask(`T-${i}`, NOW - i * DAY_MS, 200, {}));
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  seedMadeHistory(w, [second, third], TASK_ARCHIVE_FILE);
  seedMadeHistory(w, [second, first]);
  assert.deepEqual((await dataOf(w, "doctor")).tasks, { windows: 0, open: 0, finished: 3, archive: { finished: 2, error: null } });
  assert.equal((await collectOk(w)).data.counters.tasks_total, 3);
});

test("a synced task that is too old to count still prevents session tasks", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "session"), sessionLine("blocked", NOW - 2 * HOUR_MS));
  const made = (i: number) => savedMadeTask(`made:${i}`, NOW - DAY_MS + i, 200, { made: "1" });
  const newer = Array.from({ length: TASK_HISTORY_TOTAL_MAX - 1 }, (_, i) => made(i));
  seedMadeHistory(w, [savedMadeTask("synced", NOW - 2 * DAY_MS, 200, {}), ...newer], TASK_ARCHIVE_FILE);
  seedMadeHistory(w, [made(TASK_HISTORY_TOTAL_MAX)]);

  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { made_new: 0, tasks_frozen: 0, tasks_total: TASK_HISTORY_TOTAL_MAX });
  assert.equal(sessionHistory(w).some(({ label }) => label === "synced"), false);
});

test("the refused features of the archive stay in the count after a freeze", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const bad = (label: string) => JSON.stringify({ ...JSON.parse(savedMadeTask(label, NOW - DAY_MS, 200, {})), features: { Bad: 1 } });
  seedMadeHistory(w, [bad("A-1")], TASK_ARCHIVE_FILE);
  seedMadeHistory(w, [bad("R-1")]);
  await syncSessionFixture(w, [syncedSessionWindow(start)]);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, features_refused: 1 });
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 0, features_refused: 1 });
});

test("a rewrite counts no history feature refusals, even if no task freezes", async (t) => {
  const w = makeWorld(t);
  await syncSessionFixture(w, []);
  const refused = (label: string, at: number) => JSON.stringify({
    ...JSON.parse(savedMadeTask(label, at, 200, {})), features: { Bad: 1 },
  });
  seedMadeHistory(w, [refused("expired", NOW - 400 * DAY_MS)], TASK_ARCHIVE_FILE);
  seedMadeHistory(w, [refused("recent", NOW - DAY_MS), ...Array.from({ length: TASK_HISTORY_MAX - 1 }, (_, i) =>
    savedMadeTask(`fill${i}`, NOW - DAY_MS + i + 1, 200, {}))]);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 0, features_refused: 2 });
  assert.partialDeepStrictEqual((await collectAt(w, NOW + DAY_MS)).data.counters,
    { tasks_total: TASK_HISTORY_MAX, tasks_frozen: 0, features_refused: 0 });
});

test("collect shows the session log note and the archive note together", async (t) => {
  const w = makeWorld(t);
  unreadableSubagent(w, NOW - 2 * HOUR_MS);
  seedMadeHistory(w, ["{bad"], TASK_ARCHIVE_FILE);
  assert.equal((await collectOk(w)).data.note, `${SESSION_LOG_NOTE} ${ARCHIVE_NOTE}`);
});

for (const [text, error] of [["{bad", "store_corrupt"], ['{"version":100}', "store_newer"]] as const) {
  test(`a tasks.jsonl with ${error} stops collect and estimate, and the archive keeps its bytes`, async (t) => {
    const w = makeWorld(t);
    await collectOk(w);
    seedMadeHistory(w, [savedMadeTask("A-1", NOW - DAY_MS, 200, {})], TASK_ARCHIVE_FILE);
    seedMadeHistory(w, [text]);
    const taskFiles = () => [TASK_ARCHIVE_FILE, TASK_HISTORY_FILE].map((name) => folderState(dataDir(w)).get(name));
    const before = taskFiles();
    assert.equal(failureOf(await cli(w, ["estimate"], { stdin: '{"items":[]}' })), error);
    assert.equal(failureOf(await cli(w, collectArgs(w))), error);
    assert.deepEqual(taskFiles(), before);
  });
}

async function conversionWorld(t: TestContext) {
  const w = makeWorld(t);
  const items = [{ key: "queued", tags: {} }];
  await syncCostTasks(w, [], items);
  put(claudeFile(w, "conversion"), claudeLine({ id: "conversion", at: new Date(NOW - HOUR_MS).toISOString(),
    model: "claude-haiku-4-5", input: 400_000, output: 0 }));
  seedMadeHistory(w, [savedMadeTask("recent", NOW - HOUR_MS, 600_000, {})]);
  seedMadeHistory(w, [savedMadeTask("archive-a", NOW - 3 * HOUR_MS, 200_000, {}),
    savedMadeTask("archive-b", NOW - 2 * HOUR_MS, 400_000, {})], TASK_ARCHIVE_FILE);
  return { w, items };
}

test("collect shows a note when a copy name does not permit conversion", async (t) => {
  const { w } = await conversionWorld(t);
  const target = join(dataDir(w), TASK_HISTORY_FILE);
  symlinkSync(target, join(dataDir(w), "tasks-old-prices.jsonl"));
  const before = readFileSync(target, "utf8");

  const { data } = await collectOk(w);
  assert.match(data.note, /private copy/);
  assert.equal(data.counters.tasks_unpriced, 3);
  const status = await dataOf(w, "status");
  assert.equal(status.prices.converted_tasks, 0);
  assert.deepEqual(status.tasks.map((task: { price_from: unknown }) => task.price_from), ["guess", "guess", "guess"]);
  assert.equal(readFileSync(target, "utf8"), before);
});

test("a partial scan saves the current price rule without a history conversion", async (t) => {
  const { w } = await conversionWorld(t);
  const dir = dataDir(w);
  const path = join(dir, TASK_HISTORY_FILE);
  const before = readFileSync(path, "utf8");
  const { data } = await collectOk(w, { io: { budget: { ...DEFAULT_BUDGET, bytes: 1 } } });
  assert.equal(data.state, "counting");
  assert.equal(data.counters.tasks_unpriced, 3);
  const { prices, tasks } = await dataOf(w, "status");
  assert.equal(prices.snapshot_rule, prices.rule);
  assert.equal(prices.converted_tasks, 0);
  assert.deepEqual(tasks.map(({ price_from }: StatusData["tasks"][number]) => price_from), ["guess", "guess", "guess"]);
  assert.equal(existsSync(join(dir, "tasks-old-prices.jsonl")), false);
  assert.ok(readFileSync(path, "utf8") === before, "the task file changed");
});

const HORIZON_ZONE: Zone = { offsetMs: () => -5 * HOUR_MS };
const BACKLOG_PRICE_NOTE = "1 old task still needs a price update because log files are still in the queue.";
const REFUSED_PRICE_NOTE = "1 old task still needs a price update because tokenmeter could not read all Claude and Codex log files.";
const LISTING_PRICE_NOTE = "1 old task still needs a price update because the Claude and Codex log listing did not finish.";

async function seedHorizonHistory(w: World, { made = false, edge = false, prime = false } = {}) {
  const horizon = horizonStartMs(NOW);
  const settled = horizon - DAY_MS - HOUR_MS;
  const newer = edge ? horizon - HOUR_MS : NOW - 3 * HOUR_MS;
  const expired = NOW - (DAYS_HORIZON_DAYS + 2) * DAY_MS;
  const tags: Readonly<Record<string, string>> = made ? { made: "1" } : {};
  const labelOf = (at: number, name: string) => made ? `made:${at.toString(36)}` : name;
  const labels = { settled: labelOf(settled, "settled"), newer: labelOf(newer, "newer"), expired: labelOf(expired, "expired") };
  const recent = join(dataDir(w), TASK_HISTORY_FILE);
  const archive = join(dataDir(w), TASK_ARCHIVE_FILE);
  const newerPath = made ? archive : recent;
  const settledPath = made ? recent : archive;
  const line = (label: string, at: number) => claudeLine({ id: label, at: new Date(at).toISOString(),
    model: "claude-haiku-4-5", cwd: "", input: 400_000, output: 0 });
  put(claudeFile(w, "settled"), line("settled", settled), settled);
  put(claudeFile(w, "newer"), line("newer", newer));
  if (prime) await collectOk(w, { io: { zone: HORIZON_ZONE } });
  seedMadeHistory(w, [savedMadeTask(labels.newer, newer, 200_000, tags), savedMadeTask(labels.expired, expired, 200_000, tags)], basename(newerPath));
  seedMadeHistory(w, [savedMadeTask(labels.settled, settled, 200_000, tags)], basename(settledPath));
  return { labels, newerPath, settledPath };
}

async function assertHorizonPrices(w: World, { labels, newerPath, settledPath }: Awaited<ReturnType<typeof seedHorizonHistory>>,
  settled: "guess" | "days", newer: "guess" | "days"): Promise<void> {
  const { tasks, prices } = await dataOf(w, "status", { io: { zone: HORIZON_ZONE } });
  assert.equal(prices.converted_tasks, Number(settled === "days") + Number(newer === "days"));
  assert.deepEqual(Object.fromEntries(tasks.map(({ label, price_from }: StatusData["tasks"][number]) => [label, price_from])),
    { [labels.settled]: settled, [labels.newer]: newer, [labels.expired]: "guess" });
  const saved = (path: string, label: string): unknown => readFileSync(path, "utf8").trimEnd().split("\n")
    .map((line) => JSON.parse(line)).find((row) => row.label === label)?.models_from;
  assert.equal(saved(settledPath, labels.settled), settled === "days" ? "days" : undefined);
  assert.equal(saved(newerPath, labels.newer), newer === "days" ? "days" : undefined);
  assert.equal(saved(newerPath, labels.expired), undefined);
}

for (const state of ["synced refused log", "session refused log", "session Cursor backlog",
  "synced listing cut", "local horizon day", "synced backlog"] as const) {
  test(`old task price scan gate: ${state}`, async (t) => {
    const w = makeWorld(t);
    const made = state.startsWith("session");
    const listing = state === "synced listing cut";
    const blocked = state === "synced backlog";
    const backlog = state === "session Cursor backlog" || blocked;
    const seed = await seedHorizonHistory(w, { made, edge: state === "local horizon day", prime: backlog || listing });
    const io = { zone: HORIZON_ZONE };
    const cursor = w.sb.path("cursor", "12345", "cursor-usage.jsonl");
    const refused = claudeFile(w, "refused");
    const first = codexFile(w, "first");
    const later = join(w.codex, "2026", "11", "02", "rollout-later.jsonl");
    let cut = false;
    const collect = async (repair = false) => {
      const args = backlog ? [...collectArgs(w), "--cursor-root", w.sb.path("cursor")] : collectArgs(w);
      const run = await cli(w, args, { io: { ...io,
        ...(backlog && !repair ? { budget: { ...DEFAULT_BUDGET, bytes: 1 } } : {}),
        ...(listing && !repair ? { deps: { ...DEPS, nowMs: () => cut ? NOW + DEFAULT_BUDGET.ms : NOW } } : {}),
      } });
      assert.equal(run.code, 0, run.text);
      return run.env.data;
    };
    if (backlog) {
      put(cursor, "{}\n", NOW);
      chmodSync(cursor, 0o600);
    } else if (listing) {
      put(first, "");
      put(later, "");
    } else {
      put(refused, "{}\n");
      chmodSync(refused, 0o000);
    }
    const lstat = fs.lstatSync;
    const clock = listing ? t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
      const info = lstat(...args);
      if (args[0] === first) cut = true;
      return info;
    }) : null;
    syncBuiltinESMExports();
    let pass: Envelope["data"];
    try {
      pass = await collect();
    } finally {
      clock?.mock.restore();
      syncBuiltinESMExports();
    }
    let note = REFUSED_PRICE_NOTE;
    if (listing) note = LISTING_PRICE_NOTE;
    if (backlog) note = BACKLOG_PRICE_NOTE;
    if (blocked) note = "2 old tasks still need a price update because log files are still in the queue.";
    assert.equal(pass.counters.backlog_bytes > 0, backlog);
    assert.equal(pass.counters.unreadable > 0, !listing && !backlog);
    assert.equal(pass.counters.tasks_unpriced, blocked ? 3 : 2);
    assert.equal(pass.note, made && !backlog ? `${SESSION_LOG_NOTE} ${note}` : note);
    await assertHorizonPrices(w, seed, blocked ? "guess" : "days", "guess");
    if (state === "synced refused log") {
      assert.partialDeepStrictEqual(pass.days_backfill, { ran: true, cut: true });
      const days = loadDayRows(dataDir(w), DEPS);
      assert.ok(days.ok);
      for (const route of ["claude", "codex"]) assert.equal(days.value.hasMark(route), true);
      const files = [seed.newerPath, seed.settledPath];
      const before = files.map((path) => [lstatSync(path).ino, readFileSync(path, "utf8")]);
      const next = await collect();
      assert.equal(next.note, note);
      assert.equal(next.counters.tasks_unpriced, 2);
      assert.deepEqual(files.map((path) => [lstatSync(path).ino, readFileSync(path, "utf8")]), before);
    }
    if (!listing && !backlog) chmodSync(refused, 0o600);
    const repaired = await collect(true);
    assert.equal(repaired.counters.tasks_unpriced, 1);
    assert.equal(Object.hasOwn(repaired, "note"), false);
    await assertHorizonPrices(w, seed, "days", "days");
  });
}

for (const rule of [undefined, 2]) {
  test(`estimate waits for collect when the snapshot price rule is ${String(rule)}`, async (t) => {
    const { w, items } = await conversionWorld(t);
    await collectOk(w);
    const before = await dataOf(w, "status");
    assert.notEqual(before.estimates[0]?.basis, "none");
    const path = join(dataDir(w), STATUS_FILE);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.data.prices = rule === undefined ? undefined : { ...saved.data.prices, rule };
    writeFileSync(path, JSON.stringify(saved));

    const options = { stdin: JSON.stringify({ items }) };
    const estimate = await dataOf(w, "estimate", options);
    assert.equal(estimate.estimates[0]?.basis, "none");
    const stale = await dataOf(w, "status");
    assert.equal(stale.prices.snapshot_rule, rule ?? null);
    assert.equal(stale.prices.rule, 1);
    assert.deepEqual(stale.tasks, before.tasks);
    assert.deepEqual(stale.estimates, before.estimates);
    assert.deepEqual(stale.rolling, before.rolling);
    assert.deepEqual(stale.periods, before.periods);

    await collectOk(w);
    const fresh = await dataOf(w, "status");
    assert.equal(fresh.prices.snapshot_rule, fresh.prices.rule);
    assert.deepEqual(fresh.estimates, (await dataOf(w, "estimate", options)).estimates);
  });
}

test("estimate waits for collect after a release adds a model price", async (t) => {
  const w = makeWorld(t);
  const items = [{ key: "queued", tags: {} }];
  const model = "claude-haiku-5-5-qa";
  await syncCostTasks(w, THREE_COSTS.map((task) => ({ ...task, model })), items);
  assert.equal((await collectOk(w)).data.counters.tasks_frozen, 3);
  const before = await dataOf(w, "status");
  assert.equal(before.prices.snapshot_rule, 1);
  assert.deepEqual(before.tasks.map((task: StatusData["tasks"][number]) => task.shares[0]?.weighted), [25.125, 50.125, 100.125]);

  cpSync(new URL("../src/", import.meta.url), w.sb.path("src"), { recursive: true });
  const table = w.sb.path("src", "prices.ts");
  const updated = readFileSync(table, "utf8")
    .replace("export const PRICE_RULE = 1;", "export const PRICE_RULE = 2;")
    .replace("  claude: [\n", `  claude: [\n    [${JSON.stringify(model)}, 3, 0.30, 15],\n`);
  writeFileSync(table, updated);
  const release: typeof import("../src/cli.ts") = await import(pathToFileURL(w.sb.path("src", "cli.ts")).href);
  const options = { runCli: release.runCli, stdin: JSON.stringify({ items }) };

  assert.equal((await dataOf(w, "estimate", options)).estimates[0]?.basis, "none");
  await collectOk(w, { runCli: release.runCli });
  const fresh = await dataOf(w, "status", options);
  assert.equal(fresh.prices.snapshot_rule, 2);
  assert.equal(fresh.prices.rule, 2);
  assert.deepEqual(fresh.tasks.map((task: StatusData["tasks"][number]) => task.shares[0]?.weighted), [753.75, 1503.75, 3003.75]);
  const [estimate]: StatusData["estimates"] = fresh.estimates;
  assert.equal(estimate?.basis, "wide");
  assert.ok(estimate.typical_pct !== null);
  near(estimate.typical_pct * fresh.subscriptions[0].calibration.per_pct_weighted, 1503.75, "typical cost at the new price");
  assert.deepEqual(fresh.estimates, (await dataOf(w, "estimate", options)).estimates);
});

test("a new collect prices history again after a legacy writer drops model rows", async (t) => {
  const { w, items } = await conversionWorld(t);
  await collectOk(w);
  const before = await dataOf(w, "status");
  const dir = dataDir(w);
  const originalCopy = readFileSync(join(dir, "tasks-old-prices.jsonl"), "utf8");
  for (const file of [TASK_HISTORY_FILE, TASK_ARCHIVE_FILE]) {
    const path = join(dir, file);
    const lines = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => {
      const { models: _models, models_from: _from, ...legacy } = JSON.parse(line);
      return JSON.stringify(legacy);
    });
    writeFileSync(path, `${lines.join("\n")}\n`);
  }
  const path = join(dir, STATUS_FILE);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  delete saved.data.prices;
  writeFileSync(path, JSON.stringify(saved));

  const options = { stdin: JSON.stringify({ items }) };
  assert.equal((await dataOf(w, "estimate", options)).estimates[0]?.basis, "none");
  assert.equal((await collectOk(w)).data.counters.tasks_unpriced, 0);
  const after = await dataOf(w, "status");
  assert.equal(after.prices.converted_tasks, 3);
  assert.deepEqual(after.tasks, before.tasks);
  assert.deepEqual(after.estimates, (await dataOf(w, "estimate", options)).estimates);
  assert.equal(readFileSync(join(dir, "tasks-old-prices.jsonl"), "utf8"), originalCopy);
});

for (const fault of ["stage", "archive rename", "archive sync", "recent rename", "after recent rename"] as const) {
  test(`a conversion-only ${fault} failure publishes the history on disk and retries the rest`, async (t) => {
    const { w, items } = await conversionWorld(t);
    const dir = dataDir(w);
    const open = fs.openSync;
    const rename = fs.renameSync;
    const sync = fs.fsyncSync;
    let archiveRenamed = false;
    let failed = false;
    const refuse = () => {
      failed = true;
      throw Object.assign(new Error("write refused"), { code: "EIO" });
    };
    t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (fault === "stage" && dirname(String(args[0])) === dir && basename(String(args[0])).startsWith(`.${TASK_HISTORY_FILE}.`)) refuse();
      return open(...args);
    });
    t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
      if (String(args[1]) === join(dir, TASK_ARCHIVE_FILE)) {
        if (fault === "archive rename") refuse();
        archiveRenamed = true;
      }
      const recent = String(args[1]) === join(dir, TASK_HISTORY_FILE);
      if (fault === "recent rename" && recent) refuse();
      rename(...args);
      if (fault === "after recent rename" && recent) refuse();
    });
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fault === "archive sync" && archiveRenamed && !failed && fs.fstatSync(fd).isDirectory()) refuse();
      sync(fd);
    });
    syncBuiltinESMExports();
    try {
      assert.match((await collectOk(w)).data.note, /task history on disk/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    assert.equal(failed, true);
    const disk = sessionHistory(w);
    assert.deepEqual(disk.map(({ label, models_from }) => [label, models_from ?? null]), [
      ["archive-a", archiveRenamed ? "days" : null], ["archive-b", archiveRenamed ? "days" : null],
      ["recent", fault === "after recent rename" ? "days" : null],
    ]);
    const status = await dataOf(w, "status");
    assert.deepEqual(status.tasks.map((task: StatusData["tasks"][number]) => [task.shares[0]?.weighted, task.price_from]),
      [...disk].reverse().map(({ totals, models_from }) => [totals.claude.weighted, models_from ?? "guess"]));
    const direct = await dataOf(w, "estimate", { stdin: JSON.stringify({ items }) });
    assert.notEqual(direct.estimates[0]?.basis, "none");
    assert.deepEqual(direct.estimates, status.estimates);

    const inodes = () => [TASK_ARCHIVE_FILE, TASK_HISTORY_FILE].map((name) => statSync(join(dir, name)).ino);
    const before = inodes();
    assert.equal(Object.hasOwn((await collectOk(w)).data, "note"), false);
    assert.deepEqual(sessionHistory(w).map(({ models_from }) => models_from), ["days", "days", "days"]);
    if (fault === "after recent rename") assert.deepEqual(inodes(), before);
  });
}

test("collect keeps the last snapshot and saved tokens if the archive returns during the scan", async (t) => {
  const w = makeWorld(t);
  await collectAt(w, NOW - 30 * MINUTE_MS);
  const snapshotPath = join(dataDir(w), STATUS_FILE);
  const lastSnapshot = readFileSync(snapshotPath, "utf8");
  const start = NOW - 2 * HOUR_MS;
  await syncSessionFixture(w, [syncedSessionWindow(start)]);
  put(claudeFile(w, "session"), sessionLine("restored", start));
  seedMadeHistory(w, Array.from({ length: TASK_HISTORY_MAX }, (_, i) =>
    savedMadeTask(`recent${i}`, NOW - HOUR_MS + i, 200, {})));
  const archivePath = join(dataDir(w), TASK_ARCHIVE_FILE);
  const restored = savedMadeTask("restored", NOW - DAY_MS, 200, {});
  let putBack = false;
  const deps = { ...DEPS, suffix: () => {
    if (!putBack) {
      seedMadeHistory(w, [restored], TASK_ARCHIVE_FILE);
      putBack = true;
    }
    return DEPS.suffix();
  } };

  const run = await cli(w, collectArgs(w), { io: { deps } });
  assert.equal(run.code, 1);
  assert.equal(failureOf(run), "history_changed");
  assert.ok(readFileSync(snapshotPath, "utf8") === lastSnapshot, "the last snapshot changed");
  assert.equal(readFileSync(archivePath, "utf8"), `${restored}\n`);
  const retry = await collectOk(w);
  assert.partialDeepStrictEqual(retry.data.counters, { counted: 0, tasks_frozen: 1, tasks_total: TASK_HISTORY_MAX + 2 });
  assert.equal(sessionHistory(w).find(({ label }) => label === "synced")?.totals.claude.weighted, 200);
});

test("a synced task that freezes again while its archive cannot be read counts once after the repair", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const window = syncedSessionWindow(start);
  put(claudeFile(w, "session"), sessionLine("again", start));
  await syncSessionFixture(w, [window]);
  const saved = { ...JSON.parse(savedMadeTask("synced", Date.parse(window.start), 150, {})), end: Date.parse(window.end) };
  const archive = [savedMadeTask("older", NOW - DAY_MS, 100, {}), JSON.stringify(saved)];
  seedMadeHistory(w, archive, TASK_ARCHIVE_FILE);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 0, tasks_total: 2 });

  seedMadeHistory(w, ["{bad", ...archive], TASK_ARCHIVE_FILE);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, tasks_total: 1 });
  seedMadeHistory(w, archive, TASK_ARCHIVE_FILE);
  const repaired = await collectOk(w);
  assert.partialDeepStrictEqual(repaired.data.counters, { tasks_frozen: 0, tasks_total: 2, tasks_archive_refused: 0 });
  assert.equal(Object.hasOwn(repaired.data, "note"), false);
  assert.deepEqual(sessionHistory(w).map(({ label, totals }) => [label, totals.claude.weighted]), [["older", 100], ["synced", 200]]);
});

test("a session task freezes while the archive cannot be read, and each task counts once after the repair", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const made = { made: "1" };
  const again = savedMadeTask(`made:${start.toString(36)}`, start, 150, made);
  const archive = [savedMadeTask("made:older", NOW - DAY_MS, 100, made), again];
  put(claudeFile(w, "session"), sessionLine("again", start));
  seedMadeHistory(w, ["{bad", ...archive], TASK_ARCHIVE_FILE);

  const pass = await collectOk(w);
  assert.partialDeepStrictEqual(pass.data, { note: ARCHIVE_NOTE, counters: { made_new: 1, tasks_frozen: 1, tasks_total: 1 } });
  const lines = readFileSync(join(dataDir(w), TASK_HISTORY_FILE), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((line) => JSON.parse(line).label), [JSON.parse(again).label]);

  seedMadeHistory(w, archive, TASK_ARCHIVE_FILE);
  assert.partialDeepStrictEqual((await collectAt(w, NOW + HOUR_MS)).data.counters, { tasks_frozen: 0, tasks_total: 2 });
  assert.deepEqual(sessionHistory(w).map(({ label, totals }) => [label, totals.claude.weighted]),
    [["made:older", 100], [JSON.parse(again).label, 200]]);
});

test("the archive repair steps keep uniquely saved tasks and use the copy from the new archive", async (t) => {
  const w = makeWorld(t);
  const data = dataDir(w);
  const work = w.sb.path("repair");
  mkdirSync(work);
  const path = join(data, TASK_ARCHIVE_FILE);
  const start = NOW - 2 * HOUR_MS;
  const window = syncedSessionWindow(start);
  const old = [savedMadeTask("older", NOW - DAY_MS, 100, {}), savedMadeTask("synced", Date.parse(window.start), 150, {})];
  seedMadeHistory(w, ["{bad", ...old], TASK_ARCHIVE_FILE);
  fs.renameSync(path, join(work, "original.jsonl"));
  const repaired = readFileSync(join(work, "original.jsonl"), "utf8").split("\n").slice(1).join("\n");
  writeFileSync(join(work, "repaired.jsonl"), repaired);

  // A pass took place before the user stopped the schedule for repair.
  await syncSessionFixture(w, [window]);
  put(claudeFile(w, "session"), sessionLine("repair", start));
  seedMadeHistory(w, Array.from({ length: TASK_HISTORY_MAX }, (_, i) =>
    savedMadeTask(`recent${i}`, NOW - HOUR_MS + i, 200, {})));
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, tasks_total: TASK_HISTORY_MAX + 1 });
  const before = sessionHistory(w).map(({ label }) => label);
  assert.ok(readFileSync(path, "utf8").includes('"label":"synced"'));

  const section = readFileSync(join(import.meta.dirname, "..", "docs", "data.md"), "utf8").split("### Repair the archive\n")[1];
  const merge = section?.split("<<'NODE'\n")[1]?.split("\n   NODE\n")[0];
  assert.ok(merge, "the repair steps must show how to merge both archives");
  const run = await runBin(["--input-type=module", "-", data, work], w.sb.env, merge, process.execPath);
  assert.equal(run.code, 0, run.stderr);
  copyFileSync(join(work, "merged.jsonl"), path);

  const pass = await collectOk(w);
  assert.equal(Object.hasOwn(pass.data, "note"), false);
  assert.equal((await dataOf(w, "doctor")).tasks.archive.error, null);
  const entries = sessionHistory(w);
  const labels = new Set(entries.map(({ label }) => label));
  assert.equal(entries.length, TASK_HISTORY_MAX + 2);
  assert.equal(labels.size, entries.length);
  assert.ok(before.every((label) => labels.has(label)) && labels.has("older"));
  assert.equal(entries.find(({ label }) => label === "synced")?.totals.claude.weighted, 200);
});

test("a rotated task that freezes again counts once after repair and the next rewrite removes its copy", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  const synced = syncedSessionWindow(start);
  await syncSessionFixture(w, [synced]);
  const fill = (count: number, prefix: string) => Array.from({ length: count }, (_, i) =>
    savedMadeTask(`${prefix}${i}`, NOW - HOUR_MS + i, 200, {}));
  seedMadeHistory(w, fill(TASK_HISTORY_MAX, "fill"));
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, tasks_total: TASK_HISTORY_MAX + 1 });
  const path = join(dataDir(w), TASK_ARCHIVE_FILE);
  const archive = readFileSync(path, "utf8");
  assert.ok(archive.includes('"label":"synced"'));

  seedMadeHistory(w, ["{bad"], TASK_ARCHIVE_FILE);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, tasks_archive_refused: 1 });
  writeFileSync(path, archive);
  assert.equal(sessionHistory(w).filter(({ label }) => label === "synced").length, 1);

  const recentPath = join(dataDir(w), TASK_HISTORY_FILE);
  const rows = readFileSync(recentPath, "utf8").trimEnd().split("\n");
  seedMadeHistory(w, [...rows, ...fill(TASK_HISTORY_MAX - rows.length, "extra")]);
  const later = { ...syncedSessionWindow(start + 5 * MINUTE_MS), label: "next" };
  await syncSessionFixture(w, [synced, later]);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, tasks_archive_refused: 0 });
  const loaded = loadTaskHistory(dataDir(w), DEPS);
  assert.ok(loaded.ok);
  const copies = [...loaded.value.recent.entries, ...loaded.value.archive.entries].filter(({ label }) => label === "synced");
  assert.equal(copies.length, 1);
});

test("session tasks still freeze while a rotated archive cannot be read and stay after repair", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  put(claudeFile(w, "session-a"), sessionLine("first", start));
  seedMadeHistory(w, Array.from({ length: TASK_HISTORY_MAX }, (_, i) =>
    savedMadeTask(`made:fill${i}`, NOW - HOUR_MS + i, 200, { made: "1" })));
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 1, tasks_total: TASK_HISTORY_MAX + 1 });
  const path = join(dataDir(w), TASK_ARCHIVE_FILE);
  const archive = readFileSync(path, "utf8");
  const first = `made:${start.toString(36)}`;
  assert.ok(archive.includes(`"label":"${first}"`));

  seedMadeHistory(w, ["{bad"], TASK_ARCHIVE_FILE);
  const later = start + 5 * MINUTE_MS;
  put(claudeFile(w, "session-b"), sessionLine("second", later));
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { tasks_frozen: 2, tasks_archive_refused: 1 });
  writeFileSync(path, archive);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters,
    { tasks_frozen: 0, tasks_total: TASK_HISTORY_MAX + 2, tasks_archive_refused: 0 });
  const second = `made:${later.toString(36)}`;
  const labels = sessionHistory(w).filter(({ label }) => label === first || label === second).map(({ label }) => label);
  assert.equal(labels.length, 2, "the two tasks each count once");
  assert.deepEqual(labels, [first, second]);
});

test("after the repair, a synced task in the archive prevents new session tasks and keeps the saved ones", async (t) => {
  const w = makeWorld(t);
  const first = NOW - 2 * HOUR_MS;
  put(claudeFile(w, "session-a"), sessionLine("first", first));
  seedMadeHistory(w, ["{bad"], TASK_ARCHIVE_FILE);
  assert.partialDeepStrictEqual((await collectOk(w)).data.counters, { made_new: 1, tasks_frozen: 1 });

  seedMadeHistory(w, [savedMadeTask("synced", NOW - DAY_MS, 100, {})], TASK_ARCHIVE_FILE);
  put(claudeFile(w, "session-b"), sessionLine("second", NOW + MINUTE_MS), NOW + HOUR_MS);
  const late = await collectAt(w, NOW + 4 * HOUR_MS);
  assert.partialDeepStrictEqual(late.data.counters, { counted: 1, made_new: 0, tasks_frozen: 0, tasks_total: 2 });
  assert.deepEqual(sessionHistory(w).map(({ label, totals }) => [label, totals.claude.weighted]),
    [["synced", 100], [`made:${first.toString(36)}`, 200]]);
});

test("a lock takeover before publication prevents a session history write", async (t) => {
  const w = makeWorld(t);
  const start = NOW - 2 * HOUR_MS;
  put(claudeFile(w, "session"), sessionLine("takeover", start));
  await collectAt(w, start + 30 * MINUTE_MS);
  const path = join(dataDir(w), "collect.lock");
  const rival = { ...DEPS, nowMs: () => NOW + LOCK_STALE_MS + 1 };
  const original = fs.openSync;
  let replacement: ReturnType<typeof acquireLock> | undefined;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]) === join(dataDir(w), "buckets-2026-11.json") && replacement === undefined) {
      replacement = acquireLock(path, rival);
      assert.ok(replacement.ok);
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(failureOf(await cli(w, collectArgs(w))), "lock_held");
    assert.equal(existsSync(join(dataDir(w), TASK_HISTORY_FILE)), false);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
    if (replacement?.ok) releaseLock(replacement.value, rival);
  }
});

// ---------------------------------------------------------------------------
// Store errors (TP-18)
// ---------------------------------------------------------------------------

test("a damaged store file stops collect with no store write, and status tells it", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const damaged = join(dataDir(w), "buckets-2026-11.json");
  writeFileSync(damaged, "{not json", { mode: 0o600 });
  put(claudeFile(w, "sess-late"), claudeLine({ id: "late", at: "2026-11-03T09:00:00Z", model: "claude-sonnet-5-5" }));
  const before = folderState(dataDir(w));

  const run = await cli(w, collectArgs(w));
  assert.equal(run.code, 1);
  assert.deepEqual(run.env, { schema: SCHEMA_ID, ok: false, error: errorRecord("store_corrupt") });
  const after = folderState(dataDir(w));
  sameExcept(before, after, "status.json");
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir(w), "status.json"), "utf8")), {
    version: 2,
    stopped: "store_corrupt",
    data: null,
    report: null,
  });
  for (const command of ["status", "usage", "tasks"]) {
    assert.equal(failureOf(await cli(w, [command])), "store_corrupt", command);
  }
  // The doctor still answers, and shows the stop.
  const doctor = await cli(w, ["doctor"]);
  assert.equal(doctor.code, 0);
  assert.deepEqual(doctor.env.data.snapshot, { state: "stopped", stopped: "store_corrupt", at: null });
  assert.equal(doctor.env.data.counters, null);

  // Repaired: the next collect clears the stop.
  writeFileSync(damaged, JSON.stringify({ version: 1, rows: {} }), { mode: 0o600 });
  await collectOk(w);
  assert.equal((await dataOf(w, "status")).collect.state, "ok");
});

test("a damaged task window file stops collect the same way", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  writeFileSync(join(dataDir(w), "windows.json"), '{"version":1,"windows":"x","open":[]}', { mode: 0o600 });
  assert.equal(failureOf(await cli(w, collectArgs(w))), "store_corrupt");
  assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt");
});

function seedV1Store(w: World): string {
  const dir = dataDir(w);
  const snapshot = join(dir, "status.json");
  const saved = JSON.parse(readFileSync(snapshot, "utf8")) as {
    version: number;
    data: Record<string, unknown>;
    report: Record<string, unknown>;
  };
  assert.equal(saved.version, 2);
  delete saved.data["routes"];
  delete saved.data["routes_extra"];
  for (const field of ["model_folds", "other_models", "bad_key"]) delete saved.report[field];
  const old = JSON.stringify({ ...saved, version: 1, data: { ...saved.data, version: 1 } });
  writeFileSync(snapshot, old);
  for (const name of readdirSync(dir)) {
    if (!/^(?:buckets-|dedupe-|codex-dedupe-|store\.json$|ledger\.json$)/.test(name)) continue;
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: 1 }));
  }
  const dayFile = join(dir, "days.json");
  const { days } = JSON.parse(readFileSync(dayFile, "utf8")) as { days: Record<string, { routes: object; models: object }> };
  const legacy = Object.fromEntries(Object.entries(days).map(([date, { routes, models }]) => [date, { ...routes, models }]));
  writeFileSync(dayFile, JSON.stringify({ version: 1, backfilled: true, cutThrough: null, days: legacy }));
  writeFileSync(join(dir, "windows.json"), '{"version":1,"windows":[],"open":[]}', { mode: 0o600 });
  const start = NOW - 60_000;
  const task = { version: 1, label: "A-1", tags: {}, start, end: NOW, shared: false, claude: [1, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0] };
  writeFileSync(join(dir, "tasks.jsonl"), `${JSON.stringify(task)}\n`, { mode: 0o600 });
  return old;
}

test("TP-12: status answers on a v1 store before its first v2 collect", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const old = seedV1Store(w);
  const run = await cli(w, ["status"]);
  assert.equal(run.code, 0);
  assert.equal(run.env.schema, "tokenmeter.v1");
  assert.deepEqual(run.env.data.routes, []);
  const { counters } = await dataOf(w, "doctor");
  assert.deepEqual([counters.model_folds, counters.other_models, counters.bad_key], [0, 0, 0]);
  assert.equal(readFileSync(join(dataDir(w), "status.json"), "utf8"), old);
  await collectOk(w);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir(w), "store.json"), "utf8")), { version: 2 });
});

test("TP-14 / TP-18: status and usage keep the v1 schema and read the saved route totals", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "proxy"), fixtureText("claude-proxy-open.jsonl"));
  await collectOk(w);

  const status = await cli(w, ["status"]);
  const usage = await cli(w, ["usage"]);
  assert.equal(status.code, 0, status.text);
  assert.equal(usage.code, 0, usage.text);
  assert.deepEqual([status.env.schema, usage.env.schema], ["tokenmeter.v1", "tokenmeter.v1"]);
  const routes: StatusData["routes"] = status.env.data.routes;
  assert.deepEqual(routes?.map(({ id }) => id), ["proxy", "cursor", "kimi"]);
  assert.ok((routes[0]?.tokens.week.output ?? 0) > 0);
  assert.deepEqual(usage.env.data.routes, routes);
});

test("TP-18: a route total can exceed the safe integer limit for one bucket", async (t) => {
  const w = makeWorld(t);
  await collectOk(w);
  const bucket = [2 ** 52, 0, 0, 0, 0];
  const slot = slotOf(NOW);
  const rows = { [bucketKey(slot, "cursor", "model", "one")]: bucket, [bucketKey(slot, "cursor", "model", "two")]: bucket };
  writeFileSync(join(dataDir(w), "buckets-2026-11.json"), JSON.stringify({ version: 2, rows }), { mode: 0o600 });
  await collectOk(w);

  const { routes }: StatusOutputData = await dataOf(w, "status");
  assert.equal(routes.find(({ id }) => id === "cursor")?.tokens.week.input, 2 ** 53);
});

test("doctor reports model folds, other models and bad keys from the last collect", async (t) => {
  const w = makeWorld(t);
  const lines = Array.from({ length: ROUTE_MAX_MODELS_PER_MONTH + 1 }, (_, index) =>
    claudeLine({ id: `fold-${index}`, at: "2026-11-03T09:00:00Z", model: `model-${index}` }));
  put(claudeFile(w, "fold"), lines.join(""));
  await collectOk(w);
  const { counters } = await dataOf(w, "doctor");
  assert.deepEqual([counters.model_folds, counters.other_models, counters.bad_key], [1, 1, 0]);
});

test("a snapshot with damaged route data or counters gives store_corrupt", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { data: StatusData; report: Record<string, unknown> };
  const tokens = at(saved.data.subscriptions, 0).tokens;
  const route = { id: "proxy", label: "Proxy", root: "ok", tokens };
  const badRoutes = [
    null, [{ ...route, id: "claude" }], [route, route],
    [{ ...route, tokens: { ...tokens, week: { ...tokens.week, input: -1 } } }],
  ];
  for (const routes of badRoutes) {
    writeFileSync(path, JSON.stringify({ ...saved, data: { ...saved.data, routes } }));
    assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt");
  }
  for (const field of ["model_folds", "other_models", "bad_key"]) {
    writeFileSync(path, JSON.stringify({ ...saved, report: { ...saved.report, [field]: -1 } }));
    assert.equal(failureOf(await cli(w, ["doctor"])), "store_corrupt", field);
  }
});

test("TP-14: a store newer than the CLI is refused, with no write at all", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  writeFileSync(join(dataDir(w), "store.json"), JSON.stringify({ version: 3 }), { mode: 0o600 });
  const before = folderState(dataDir(w));
  const run = await cli(w, collectArgs(w));
  assert.equal(run.code, 1);
  assert.deepEqual(run.env, { schema: SCHEMA_ID, ok: false, error: errorRecord("store_newer") });
  assert.deepEqual(folderState(dataDir(w)), before);
});

test("a snapshot that a newer tokenmeter wrote is refused by every read, and never overwritten", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  writeFileSync(path, JSON.stringify({ version: 3, anything: true }), { mode: 0o600 });
  for (const command of ["status", "usage", "tasks", "doctor"]) {
    assert.equal(failureOf(await cli(w, [command])), "store_newer", command);
  }
  assert.equal(failureOf(await cli(w, ["estimate"], { stdin: '{"items":[]}' })), "store_newer");
  // Damage somewhere else: collect stops, and the newer snapshot stays as it is.
  writeFileSync(join(dataDir(w), "buckets-2026-11.json"), "{not json", { mode: 0o600 });
  put(claudeFile(w, "sess-late"), claudeLine({ id: "late", at: "2026-11-03T09:00:00Z", model: "claude-sonnet-5-5" }));
  const before = folderState(dataDir(w));
  assert.equal(failureOf(await cli(w, collectArgs(w))), "store_corrupt");
  assert.deepEqual(folderState(dataDir(w)), before);
});

test("a damaged, over-size or wrongly shaped snapshot gives store_corrupt", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const good = readFileSync(path, "utf8");
  const parsed = JSON.parse(good) as { data: { subscriptions: unknown[] } };
  const cases: readonly string[] = [
    "{not json",
    "x".repeat(MIB + 1),
    JSON.stringify({ version: 1, stopped: null, data: null, report: null }),
    JSON.stringify({ version: 1, stopped: "store_corrupt", data: parsed.data, report: null }),
    JSON.stringify({ ...parsed, data: { ...parsed.data, subscriptions: [] } }),
    JSON.stringify({ ...JSON.parse(good), report: { files: -1 } }),
  ];
  for (const text of cases) {
    writeFileSync(path, text, { mode: 0o600 });
    assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt", text.slice(0, 40));
  }
  writeFileSync(path, good, { mode: 0o600 });
  assert.equal((await cli(w, ["status"])).code, 0);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Damage = (data: any) => void;

test("a snapshot with a damaged task, share, estimate or token row gives store_corrupt for status and tasks", async (t) => {
  const w = await collectedTasks(t);
  const path = join(dataDir(w), "status.json");
  const good = readFileSync(path, "utf8");
  const damages: ReadonlyArray<readonly [string, Damage]> = [
    ["a null task row", (data) => { data.tasks[0] = null; }],
    ["shares that are not a list", (data) => { data.tasks[0].shares = "x"; }],
    ["a null share row", (data) => { data.tasks[0].shares[0] = null; }],
    ["a share of an unknown subscription", (data) => { data.tasks[0].shares[0].subscription = "gemini"; }],
    ["tokens with no week", (data) => { data.subscriptions[0].tokens = {}; }],
    ["a null week of tokens", (data) => { data.subscriptions[1].tokens.week = null; }],
    ["a week total that is not a number", (data) => { data.subscriptions[0].tokens.week.weighted = "many"; }],
    ["a null estimate row", (data) => { data.estimates[0] = null; }],
  ];
  for (const [name, damage] of damages) {
    const body = JSON.parse(good);
    damage(body.data);
    writeFileSync(path, JSON.stringify(body), { mode: 0o600 });
    for (const command of ["status", "tasks"]) {
      assert.equal(failureOf(await cli(w, [command])), "store_corrupt", `${name}: ${command}`);
    }
  }
  writeFileSync(path, good, { mode: 0o600 });
  assert.equal((await cli(w, ["tasks"])).code, 0);
});

test("a snapshot from an older build reads a counter it lacks as 0, and still refuses a bad value", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8")) as { report: Record<string, unknown> };
  assert.ok("codex_quota_full" in saved.report);

  const older = { ...saved.report };
  delete older["codex_quota_full"];
  writeFileSync(path, JSON.stringify({ ...saved, report: older }), { mode: 0o600 });
  const status = await cli(w, ["status"]);
  assert.equal(status.code, 0, status.text);
  const doctor = await cli(w, ["doctor"]);
  assert.equal(doctor.code, 0, doctor.text);
  assert.equal(doctor.env.data.counters.codex_quota_full, 0);
  assert.equal(doctor.env.data.counters.counted, saved.report["counted"], "the other counters are as saved");

  for (const bad of ["x", -1, 1.5, null]) {
    writeFileSync(path, JSON.stringify({ ...saved, report: { ...saved.report, codex_quota_full: bad } }), { mode: 0o600 });
    assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt", String(bad));
  }
  // A counter that every build has is still required.
  const lacking = { ...saved.report };
  delete lacking["counted"];
  writeFileSync(path, JSON.stringify({ ...saved, report: lacking }), { mode: 0o600 });
  assert.equal(failureOf(await cli(w, ["status"])), "store_corrupt");
});

test("a collect that is already running gives lock_held and changes nothing", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const lock = acquireLock(join(dataDir(w), "collect.lock"), DEPS);
  assert.ok(lock.ok);
  const before = folderState(dataDir(w));
  const run = await cli(w, [...collectArgs(w), "--min-age", "60"]);
  assert.deepEqual(run.env, { schema: SCHEMA_ID, ok: false, error: errorRecord("lock_held") });
  assert.equal(run.code, 1);
  assert.deepEqual(folderState(dataDir(w)), before);
  releaseLock(lock.value, DEPS);
  assert.equal((await cli(w, collectArgs(w))).code, 0);
});

test("main catches everything: an unexpected failure gives internal_error with no message text", async (t) => {
  const w = makeWorld(t);
  const boom: FsDeps = {
    ...DEPS,
    nowMs: () => {
      throw new Error(`${CANARY} secret failure text`);
    },
  };
  const run = await cli(w, collectArgs(w), { io: { deps: boom } });
  assert.equal(run.code, 1);
  assert.deepEqual(run.env, { schema: SCHEMA_ID, ok: false, error: errorRecord("internal_error") });
  assert.equal(run.text.includes(CANARY), false);
});

// ---------------------------------------------------------------------------
// The bin, as a child process (real clock)
// ---------------------------------------------------------------------------

// A Claude row ten minutes old, so that the child finds it inside every period.
function recentClaudeRow(id: string): string {
  return claudeLine({ id, at: new Date(Date.now() - 10 * MINUTE_MS).toISOString(), model: "claude-sonnet-5-5", input: 1234, output: 56 });
}

function childCollect(w: World): Promise<ChildRun> {
  return runBin(["collect", "--claude-root", w.claude, "--codex-root", w.sb.path("no-codex")], w.sb.env);
}

test("bin: one JSON line on stdout, nothing on stderr, and the exit codes 0, 1 and 2", async (t) => {
  const w = makeWorld(t);
  const missing = await runBin(["status"], w.sb.env);
  assert.equal(missing.code, 1);
  assert.equal(envelopeOf(missing).error.code, "not_collected");
  const usage = await runBin(["status", "--bogus"], w.sb.env);
  assert.equal(usage.code, 2);
  assert.equal(envelopeOf(usage).error.code, "usage_error");
  const none = await runBin([], w.sb.env);
  assert.equal(none.code, 2);
  const ok = await childCollect(w);
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(envelopeOf(ok).ok, true);
  const status = await runBin(["status"], w.sb.env);
  assert.equal(status.code, 0);
  assert.equal(envelopeOf(status).data.subscriptions[1].root, "root_missing");
});

test("TP-14: status answers within 3 s from the snapshot alone, whatever the rest of the store holds", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "sess-now"), recentClaudeRow("now"), Date.now());
  const collected = await childCollect(w);
  assert.equal(collected.code, 0, collected.stdout);

  // Files that any read would reject or take long over: status must not open them.
  const month = new Date().toISOString().slice(0, 7);
  writeFileSync(join(dataDir(w), "ledger.json"), "x".repeat(34 * MIB), { mode: 0o600 });
  for (const name of [`buckets-${month}.json`, "dedupe-2026-01-01.json", "windows.json", "tasks.jsonl", "tasks-archive.jsonl"]) {
    writeFileSync(join(dataDir(w), name), "{not json", { mode: 0o600 });
  }
  const times: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const run = await runBin(["status"], w.sb.env);
    assert.equal(run.code, 0, run.stdout.slice(0, 200));
    assert.equal(envelopeOf(run).data.subscriptions[0].tokens.week.input, 1234);
    times.push(run.ms);
  }
  t.diagnostic(`status ms: ${times.map((ms) => ms.toFixed(0)).join(", ")}`);
  assert.ok(Math.max(...times) < 3000, `status took ${Math.max(...times).toFixed(0)} ms`);
});

function statuslineJson(sevenDayPct: number, resetSeconds: number): string {
  return JSON.stringify({ model: { id: `m-${CANARY}` }, rate_limits: { seven_day: { used_percentage: sevenDayPct, resets_at: resetSeconds } } });
}

test("bin record then status: a lower percent from a second session does not win, and the missing 5 hour window shows absent", async (t) => {
  const w = makeWorld(t);
  const collected = await childCollect(w);
  assert.equal(collected.code, 0, collected.stdout);
  // Real statusline input today has a seven_day window and no five_hour window.
  const reset = Math.round((Date.now() + 3 * DAY_MS) / 1000);
  for (const pct of [6, 6, 4, 6]) {
    const run = await runBin(["record"], w.sb.env, statuslineJson(pct, reset));
    assert.equal(run.code, 0);
    assert.equal(run.stderr, "");
  }
  const claude = envelopeOf(await runBin(["status"], w.sb.env)).data.subscriptions[0];
  assert.equal(claude.quota.seven_day.pct, 6);
  assert.equal(claude.quota.seven_day.resets_at, reset * 1000);
  assert.equal(claude.quota.five_hour, null);
  assert.equal(claude.quota.unknown.five_hour, "absent");
  assert.equal(claude.quota.source, "record");

  // A lower reading in the next period, with a new reset time, does replace it.
  const next = await runBin(["record"], w.sb.env, statuslineJson(2, reset + 4 * 24 * 3600));
  assert.equal(next.code, 0);
  assert.equal(envelopeOf(await runBin(["status"], w.sb.env)).data.subscriptions[0].quota.seven_day.pct, 2);
});

// ---------------------------------------------------------------------------
// statusline: the line (pure)
// ---------------------------------------------------------------------------

const WEEK_MS = 7 * DAY_MS;
const AGE_3M = { weighted: 2667, writtenAt: NOW - 3 * MINUTE_MS };
const LINE_ASCII = /^[\x20-\x7e]+$/;

function reading(pct: number, resetsAt: number, at: number = NOW): QuotaReading {
  return { known: true, usedPercent: pct, resetsAt, at };
}

test("statusline line: week percent, forecast at the reset, and today's tokens with the snapshot age", () => {
  const week = reading(40, NOW + 3 * DAY_MS);
  assert.equal(
    renderStatusline({ nowMs: NOW, week, today: AGE_3M }),
    "Claude wk 40% | 70% by reset | today 2.7k, 3m ago",
  );
});

test("statusline line: a forecast that runs out before the reset says when", () => {
  const week = reading(80, NOW + 3 * DAY_MS);
  assert.equal(
    renderStatusline({ nowMs: NOW, week, today: AGE_3M }),
    "Claude wk 80% | 140% by reset, runs out in 24h | today 2.7k, 3m ago",
  );
  assert.equal(renderStatusline({ nowMs: NOW, week: reading(95, NOW + 3 * DAY_MS), today: null }), "Claude wk 95% | 166% by reset, runs out in 5h");
  assert.equal(renderStatusline({ nowMs: NOW, week: reading(60, NOW + 68 * HOUR_MS), today: null }), "Claude wk 60% | 101% by reset, runs out in 2d");
  assert.equal(renderStatusline({ nowMs: NOW, week: reading(99.9, NOW + WEEK_MS - 128 * HOUR_MS), today: null }), "Claude wk 100% | 131% by reset, runs out in 7m");
});

test("statusline line: with no snapshot only the quota and the forecast show", () => {
  const week = reading(40, NOW + 3 * DAY_MS);
  assert.equal(renderStatusline({ nowMs: NOW, week, today: null }), "Claude wk 40% | 70% by reset");
});

test("statusline line: no forecast in the first 3 percent of the week", () => {
  const week = reading(2, NOW + WEEK_MS - HOUR_MS);
  assert.equal(renderStatusline({ nowMs: NOW, week, today: AGE_3M }), "Claude wk 2% | today 2.7k, 3m ago");
  assert.equal(renderStatusline({ nowMs: NOW, week, today: null }), "Claude wk 2%");
});

test("statusline line: after a reset inside the week the forecast counts from it, or is not known yet", () => {
  const week = (hours: number): QuotaReading => ({
    known: true, usedPercent: 10, resetsAt: NOW + 3 * DAY_MS, at: NOW, start: { at: NOW - hours * HOUR_MS, usedPercent: 0 },
  });
  assert.equal(renderStatusline({ nowMs: NOW, week: week(2), today: AGE_3M }), "Claude wk 10% | forecast not known yet | today 2.7k, 3m ago");
  assert.equal(renderStatusline({ nowMs: NOW, week: week(8), today: null }), "Claude wk 10% | 100% by reset, runs out in 3d");
});

test("statusline line: a window with a reason code shows unknown, whatever the reason", () => {
  const reasons = ["missing", "unsafe", "too_large", "bad_shape", "out_of_range", "stale", "absent", "bad_percent", "bad_reset"] as const;
  for (const reason of reasons) {
    const week: QuotaReading = { known: false, reason };
    assert.equal(renderStatusline({ nowMs: NOW, week, today: null }), "Claude wk ?", reason);
    assert.equal(renderStatusline({ nowMs: NOW, week, today: AGE_3M }), "Claude wk ? | today 2.7k, 3m ago", reason);
  }
});

test("statusline line: token counts are short, and the age uses minutes, hours or days", () => {
  const week: QuotaReading = { known: false, reason: "missing" };
  const counts: readonly [number, string][] = [
    [0, "0"],
    [842, "842"],
    [1000, "1k"],
    [1500, "1.5k"],
    [12_345, "12.3k"],
    [123_456, "123k"],
    [1_000_000, "1M"],
    [45_600_000, "45.6M"],
    [5_500_000_000, "5.5B"],
  ];
  for (const [weighted, text] of counts) {
    const line = renderStatusline({ nowMs: NOW, week, today: { weighted, writtenAt: NOW - 5 * MINUTE_MS } });
    assert.equal(line, `Claude wk ? | today ${text}, 5m ago`);
  }
  const ages: readonly [number, string][] = [
    [0, "<1m ago"],
    [59_000, "<1m ago"],
    [MINUTE_MS, "1m ago"],
    [59 * MINUTE_MS, "59m ago"],
    [HOUR_MS, "1h ago"],
    [47 * HOUR_MS, "47h ago"],
    [2 * DAY_MS, "2d ago"],
    [-5 * MINUTE_MS, "<1m ago"],
  ];
  for (const [age, text] of ages) {
    const line = renderStatusline({ nowMs: NOW, week, today: { weighted: 5, writtenAt: NOW - age } });
    assert.equal(line, `Claude wk ? | today 5, ${text}`);
  }
});

for (const [weighted, text] of [
  [999.49, "999"],
  [999.5, "1k"],
  [999_499, "999k"],
  [999_500, "1M"],
  [999_999, "1M"],
  [999_499_999, "999M"],
  [999_500_000, "1B"],
  [999_000_000_000, "999B"],
  [999_000_000_001, ">999B"],
] as const) {
  test(`statusline line: shows ${weighted} tokens as ${text}`, () => {
    const line = renderStatusline({
      nowMs: NOW, week: { known: false, reason: "missing" }, today: { weighted, writtenAt: NOW },
    });
    assert.equal(line, `Claude wk ? | today ${text}, <1m ago`);
  });
}

test("statusline line: the worst case is plain ASCII and at most 80 characters", () => {
  const extreme = renderStatusline({
    nowMs: NOW,
    week: reading(100, NOW + WEEK_MS - 6 * HOUR_MS),
    today: { weighted: 123_456_789_012, writtenAt: NOW - 3 * DAY_MS },
  });
  assert.equal(extreme, "Claude wk 100% | >999% by reset, runs out in <1m | today 123B, 3d ago");
  const cases = [
    extreme,
    renderStatusline({ nowMs: NOW, week: reading(40, NOW + 3 * DAY_MS), today: AGE_3M }),
    renderStatusline({ nowMs: NOW, week: reading(100, NOW + 3 * DAY_MS), today: { weighted: 9.99e11, writtenAt: NOW - 400 * DAY_MS } }),
    renderStatusline({ nowMs: NOW, week: { known: false, reason: "stale" }, today: null }),
  ];
  for (const line of cases) {
    assert.match(line, LINE_ASCII);
    assert.ok(line.length <= 80, `${line.length} characters: ${line}`);
  }
});

// ---------------------------------------------------------------------------
// statusline: the command, in this process
// ---------------------------------------------------------------------------

function fullStatusline(weekPct: number, weekResetSeconds: number, fiveResetSeconds: number = Math.round((NOW + 2 * HOUR_MS) / 1000)): string {
  return JSON.stringify({
    session_id: `sess-${CANARY}`,
    transcript_path: `/home/${CANARY}/t.jsonl`,
    cwd: `/work/${CANARY}`,
    model: { id: `m-${CANARY}`, display_name: `Model ${CANARY}` },
    workspace: { current_dir: `/w/${CANARY}`, project_dir: `/p/${CANARY}` },
    version: `1.${CANARY}`,
    output_style: { name: `style ${CANARY}` },
    cost: { total_cost_usd: 1.25, total_api_duration_ms: (apiMs += 1000), note: CANARY },
    rate_limits: {
      plan_label: CANARY,
      five_hour: { used_percentage: 10, resets_at: fiveResetSeconds, note: CANARY },
      seven_day: { used_percentage: weekPct, resets_at: weekResetSeconds, note: CANARY },
    },
  });
}

const WEEK_RESET_SECONDS = Math.round((NOW + 3 * DAY_MS) / 1000);

function lineIo(w: World, stdin: PassThrough, stdout: Writable, nowMs: number, patch: Partial<RecordIo> = {}): RecordIo {
  return {
    stdin,
    stdout,
    env: w.sb.env,
    platform: "linux",
    homeDir: w.sb.home,
    deps: { ...DEPS, nowMs: () => nowMs },
    deadlineMs: RECORD_DEADLINE_MS,
    ...patch,
  };
}

interface Printed {
  readonly text: string;
  readonly ended: boolean;
}

async function statuslineWith(w: World, stdin: string, nowMs: number = NOW, patch: Partial<RecordIo> = {}): Promise<Printed> {
  const input = new PassThrough();
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback): void {
      chunks.push(chunk);
      callback();
    },
  });
  const done = runStatusline(lineIo(w, input, sink, nowMs, patch));
  input.end(stdin);
  await done;
  return { text: Buffer.concat(chunks).toString("utf8"), ended: sink.writableEnded };
}

async function recordWith(w: World, stdin: string, nowMs: number = NOW): Promise<void> {
  const input = new PassThrough();
  const sink = new Writable({
    write(_chunk: Buffer, _encoding, callback): void {
      callback();
    },
  });
  const done = runRecord(lineIo(w, input, sink, nowMs));
  input.end(stdin);
  await done;
}

function filesOf(dir: string): readonly [string, string][] {
  return readdirSync(dir)
    .sort()
    .map((name): [string, string] => [name, readFileSync(join(dir, name), "utf8")]);
}

test("statusline: one line and one newline, the output is ended, and the week and forecast come from the stdin limits", async (t) => {
  const w = makeWorld(t);
  const printed = await statuslineWith(w, fullStatusline(40, WEEK_RESET_SECONDS));
  assert.equal(printed.text, "Claude wk 40% | 70% by reset\n");
  assert.equal(printed.ended, true);
});

test("statusline: a reset inside the week starts the forecast again", async (t) => {
  const w = makeWorld(t);
  await statuslineWith(w, fullStatusline(80, WEEK_RESET_SECONDS), NOW - 12 * HOUR_MS);
  await statuslineWith(w, fullStatusline(80, WEEK_RESET_SECONDS), NOW - 11 * HOUR_MS);
  const dropped = await statuslineWith(w, fullStatusline(0, WEEK_RESET_SECONDS), NOW - 10 * HOUR_MS);
  assert.equal(dropped.text, "Claude wk 0% | forecast not known yet\n");
  const printed = await statuslineWith(w, fullStatusline(20, WEEK_RESET_SECONDS));
  assert.equal(printed.text, "Claude wk 20% | 164% by reset, runs out in 40h\n");
});

test("statusline: the rate limits are stored exactly as record stores them", async (t) => {
  const byRecord = makeWorld(t);
  const byLine = makeWorld(t);
  const input = fullStatusline(40, WEEK_RESET_SECONDS);
  await recordWith(byRecord, input);
  await statuslineWith(byLine, input);
  const stored = folderState(dataDir(byLine));
  assert.ok(stored.has(QUOTA_LATEST_FILE), "the latest quota file is there");
  assert.ok([...stored.keys()].some((name) => /^quota-\d{4}-\d{2}\.jsonl$/.test(name)), "a sample file is there");
  assert.deepEqual([...stored], [...folderState(dataDir(byRecord))]);
  assert.equal(lstatSync(dataDir(byLine)).mode & 0o777, 0o700);
});

test("statusline: with a snapshot the line adds today's tokens and the age of the snapshot", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const printed = await statuslineWith(w, fullStatusline(40, WEEK_RESET_SECONDS), NOW + 3 * MINUTE_MS);
  assert.equal(printed.text, "Claude wk 40% | 70% by reset | today 2.8k, 3m ago\n");
});

test("statusline: it reads the quota file when stdin carries no limits", async (t) => {
  const w = makeWorld(t);
  recordPoints(w, 12, 40);
  const printed = await statuslineWith(w, JSON.stringify({ model: { id: `m-${CANARY}` } }), NOW + MINUTE_MS);
  assert.match(printed.text, /^Claude wk 40% \| 7\d% by reset\n$/);
});

test("statusline: a stale quota or no quota shows unknown", async (t) => {
  const w = makeWorld(t);
  recordPoints(w, 12, 40);
  const later = await statuslineWith(w, "", WEEK_RESET + MINUTE_MS);
  assert.equal(later.text, "Claude wk ?\n");
  const empty = makeWorld(t);
  mkdirSync(dataDir(empty), { mode: 0o700 });
  assert.equal((await statuslineWith(empty, "")).text, "Claude wk ?\n");
});

test("statusline: a damaged or wrongly shaped snapshot is left out of the line", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  const path = join(dataDir(w), "status.json");
  const good = readFileSync(path, "utf8");
  const stdin = fullStatusline(40, WEEK_RESET_SECONDS);
  const bad = [
    "{not json",
    good.replace(/"weighted":[0-9.e+-]+/, '"weighted":"x"'),
    good.replace(/"weighted":[0-9.e+-]+/, '"weighted":-5'),
    JSON.stringify({ version: 1, stopped: "store_corrupt", data: null, report: null }),
  ];
  for (const text of bad) {
    assert.notEqual(text, good);
    writeFileSync(path, text, { mode: 0o600 });
    const printed = await statuslineWith(w, stdin);
    assert.equal(printed.text, "Claude wk 40% | 70% by reset\n", text.slice(0, 40));
  }
});

test("statusline: a missing data folder prints a short line, stores nothing and makes no folder", async (t) => {
  const w = makeWorld(t);
  const printed = await statuslineWith(w, JSON.stringify({ model: { id: `m-${CANARY}` } }));
  assert.equal(printed.text, `${NO_DATA_LINE}\n`);
  assert.equal(printed.ended, true);
  assert.equal(existsSync(dataDir(w)), false);
  const nothing = await statuslineWith(w, "");
  assert.equal(nothing.text, `${NO_DATA_LINE}\n`);
  assert.equal(existsSync(dataDir(w)), false);
});

test("statusline: an unsafe data folder (open to others, a link, a foreign owner) prints a short line and writes nothing", async (t) => {
  const w = makeWorld(t);
  const input = fullStatusline(40, WEEK_RESET_SECONDS);

  const open = w.sb.path("open");
  mkdirSync(open, { mode: 0o700 });
  chmodSync(open, 0o777);
  const real = w.sb.path("real");
  mkdirSync(real, { mode: 0o700 });
  const link = w.sb.path("link");
  symlinkSync(real, link);
  const mine = w.sb.path("mine");
  mkdirSync(mine, { mode: 0o700 });

  const cases: readonly [string, string, Partial<RecordIo>][] = [
    ["open", open, {}],
    ["link", link, {}],
    ["foreign", mine, { deps: { ...DEPS, uid: DEPS.uid + 1 } }],
  ];
  for (const [name, folder, patch] of cases) {
    const printed = await statuslineWith(w, input, NOW, { env: { ...w.sb.env, TOKENMETER_DATA_DIR: folder }, ...patch });
    assert.equal(printed.text, `${NO_DATA_LINE}\n`, name);
  }
  assert.deepEqual(readdirSync(open), []);
  assert.deepEqual(readdirSync(real), []);
  assert.deepEqual(readdirSync(mine), []);
});

test("statusline: it does not collect, even when sources sit in the default roots", async (t) => {
  const w = makeWorld(t);
  put(join(w.sb.home, ".claude", "projects", "-work-proj", "sess-a.jsonl"), fixtureText("claude-basic.jsonl"));
  put(join(w.sb.home, ".codex", "sessions", "2026", "11", "03", "rollout-a.jsonl"), fixtureText("codex-basic.jsonl"));
  const printed = await statuslineWith(w, fullStatusline(40, WEEK_RESET_SECONDS));
  assert.equal(printed.text, "Claude wk 40% | 70% by reset\n");
  const names = readdirSync(dataDir(w));
  assert.ok(names.length > 0);
  assert.ok(names.every((name) => name === QUOTA_LATEST_FILE || name === "quota-sessions.json" || /^quota-\d{4}-\d{2}\.jsonl$/.test(name)), names.join(","));
});

test("statusline: input that is not JSON, empty or over 64 KiB still gives one line", async (t) => {
  const w = makeWorld(t);
  recordPoints(w, 12, 40);
  const inputs = ["", "not json at all", "[1,2,3]", `{"pad":"${"p".repeat(70 * 1024)}"}`];
  for (const stdin of inputs) {
    const printed = await statuslineWith(w, stdin, NOW + MINUTE_MS);
    assert.match(printed.text, /^Claude wk 40% \| 7\d% by reset\n$/, stdin.slice(0, 20));
  }
});

test("statusline: a canary in the other stdin fields is not printed and not stored", async (t) => {
  const w = makeWorld(t);
  const printed = await statuslineWith(w, fullStatusline(40, WEEK_RESET_SECONDS));
  assert.ok(printed.text.length > 0);
  assert.equal(printed.text.includes(CANARY), false);
  const files = filesOf(dataDir(w));
  assert.ok(files.length >= 2);
  for (const [name, text] of files) {
    assert.equal(text.includes(CANARY), false, name);
    for (const word of ["sess-", "transcript", "display_name", "/work/", "current_dir", "output_style"]) {
      assert.equal(text.includes(word), false, `${name} holds ${word}`);
    }
  }
});

// ---------------------------------------------------------------------------
// statusline: the bin, as a child process (real clock)
// ---------------------------------------------------------------------------

function realStatusline(weekPct: number): string {
  const now = Date.now();
  return fullStatusline(weekPct, Math.round((now + 3 * DAY_MS) / 1000), Math.round((now + 2 * HOUR_MS) / 1000));
}

test("bin statusline: one line, exit 0, nothing on stderr, and the limits are stored", async (t) => {
  const w = makeWorld(t);
  const run = await runBin(["statusline"], w.sb.env, realStatusline(40));
  assert.equal(run.code, 0);
  assert.equal(run.stderr, "");
  assert.match(run.stdout, /^Claude wk 40% \| \d+% by reset(?:, runs out in \d+[mhd])?\n$/);
  assert.match(run.stdout.trimEnd(), LINE_ASCII);
  assert.ok(run.stdout.trimEnd().length <= 80);
  assert.equal(run.stdout.includes(CANARY), false);
  assert.ok(existsSync(join(dataDir(w), QUOTA_LATEST_FILE)));
  assert.equal(lstatSync(dataDir(w)).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(w.sb.home), [], "nothing is written under the sandbox home");
});

test("bin statusline: with a snapshot from collect the line adds today's tokens", async (t) => {
  const w = makeWorld(t);
  put(claudeFile(w, "sess-now"), recentClaudeRow("now"), Date.now());
  assert.equal((await childCollect(w)).code, 0);
  const run = await runBin(["statusline"], w.sb.env, realStatusline(40));
  assert.equal(run.code, 0);
  assert.equal(run.stderr, "");
  assert.match(run.stdout, / \| today \d+(?:\.\d)?[kMB]?, <1m ago\n$/);
});

test("bin statusline: a missing data folder and an empty stdin print a short line and exit 0", async (t) => {
  const w = makeWorld(t);
  const run = await runBin(["statusline"], w.sb.env);
  assert.equal(run.code, 0);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, `${NO_DATA_LINE}\n`);
  assert.equal(existsSync(dataDir(w)), false);
});

test("bin statusline: an unsafe data folder prints a short line, exits 0 and writes nothing", async (t) => {
  const w = makeWorld(t);
  mkdirSync(dataDir(w), { mode: 0o700 });
  chmodSync(dataDir(w), 0o777);
  const run = await runBin(["statusline"], w.sb.env, realStatusline(40));
  assert.equal(run.code, 0);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, `${NO_DATA_LINE}\n`);
  assert.deepEqual(readdirSync(dataDir(w)), []);

  const blocker = w.sb.path("blocker");
  writeFileSync(blocker, "a file, not a folder");
  const blocked = await runBin(["statusline"], { ...w.sb.env, TOKENMETER_DATA_DIR: join(blocker, "data") }, realStatusline(40));
  assert.equal(blocked.code, 0);
  assert.equal(blocked.stderr, "");
  assert.equal(blocked.stdout, `${NO_DATA_LINE}\n`);
});

test("bin statusline: extra arguments are ignored and the exit code stays 0", async (t) => {
  const w = makeWorld(t);
  const run = await runBin(["statusline", "--bogus", "x"], w.sb.env, realStatusline(40));
  assert.equal(run.code, 0);
  assert.equal(run.stderr, "");
  assert.match(run.stdout, /^Claude wk 40% /);
});

test("bin statusline: with Node too old it still prints a short line, exits 0 and leaves stderr empty", async (t) => {
  const w = makeWorld(t);
  const preload = w.sb.path("old-node.cjs");
  writeFileSync(
    preload,
    'Object.defineProperty(process, "versions", { value: { ...process.versions, node: "20.11.0" }, configurable: true });\n',
  );
  const run = await runBin(["statusline"], { ...w.sb.env, NODE_OPTIONS: `--require=${preload}` }, realStatusline(40));
  assert.equal(run.code, 0);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "tokenmeter: needs Node 22.0\n");
  assert.equal(existsSync(dataDir(w)), false, "no store work on an old Node");
});

test("bin statusline: when the module cannot be imported it still prints a short line and exits 0", async (t) => {
  const w = makeWorld(t);
  const shimDir = w.sb.path("shim", "bin");
  mkdirSync(shimDir, { recursive: true });
  const shim = join(shimDir, "tokenmeter.js");
  copyFileSync(BIN, shim);
  chmodSync(shim, 0o755);
  const run = await runBin(["statusline"], w.sb.env, realStatusline(40), shim);
  assert.equal(run.code, 0);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "tokenmeter: unavailable\n");
});

test("bin statusline: the median start stays near a bare Node start", async (t) => {
  const w = makeWorld(t);
  const baseline = writeBaselineScript(w.sb.path("baseline.js"));
  const { baselineMs, commandMs } = await measurePaired(
    TIMING_RUNS,
    async () => {
      const run = await runBin([], w.sb.env, "", baseline);
      assert.equal(run.code, 0);
      return run.ms;
    },
    async (i) => {
      const run = await runBin(["statusline"], w.sb.env, realStatusline(30 + i / 4));
      assert.equal(run.code, 0);
      assert.equal(run.stderr, "");
      return run.ms;
    },
  );
  const verdict = judgeTiming(commandMs, baselineMs);
  t.diagnostic(verdict.detail);
  assert.ok(verdict.ok, verdict.detail);
});

test("TP-52: estimate accepts new provider IDs and rejects an unknown ID", async (t) => {
  const w = makeWorld(t);
  await collectOk(w);
  for (const subscription of ["proxy", "cursor", "gemini", "kimi", "devin", "together", "proxy_other"]) {
    const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ subscription, items: [{ key: "open", tags: {} }] }) });
    assert.equal(run.code, 0, subscription);
    assert.equal(run.env.data.estimates[0].subscription, subscription);
    assert.equal(run.env.data.estimates[0].basis, "none");
  }
  const run = await cli(w, ["estimate"], { stdin: JSON.stringify({ subscription: "arbitrary", items: [] }) });
  assert.equal(run.env.error.code, "usage_error");
});

test("TP-54: statusline stays Claude only with every task provider in status", async (t) => {
  const w = makeWorld(t);
  await syncCostTasks(w, THREE_COSTS, TWO_OPEN);
  await collectOk(w);
  const status = await cli(w, ["status"]);
  assert.equal(status.code, 0);
  assert.equal(status.env.data.provider_estimates.length, 10);
  await statuslineWith(w, fullStatusline(40, WEEK_RESET_SECONDS));
  const { text } = await statuslineWith(w, fullStatusline(40, WEEK_RESET_SECONDS));
  assert.match(text, /^Claude wk 40%/);
  assert.doesNotMatch(text, /codex|cursor|gemini|kimi/i);
  assert.ok(text.trimEnd().length <= 80);
});

// ---------------------------------------------------------------------------
// Devin through Subswitch
// ---------------------------------------------------------------------------

const DEVIN_AT = NOW - 2 * HOUR_MS;

function devinFolder(w: World): string {
  const cache = w.sb.env.XDG_CACHE_HOME;
  assert.ok(cache !== undefined);
  return join(cache, "subswitch", "devin-usage");
}

function putDevin(w: World, records: readonly Readonly<Record<string, unknown>>[]): void {
  const file = join(devinFolder(w), "1234", "devin-usage.jsonl");
  mkdirSync(dirname(assertGuarded(file)), { recursive: true, mode: 0o700 });
  const ts = new Date(DEVIN_AT).toISOString();
  put(file, records.map((record, index) => `${JSON.stringify({
    v: 1, ts, day: ts.slice(0, 10), runId: `run-${index}`, model: "swe-test", inputTokens: 11, outputTokens: 7,
    source: "acp", countScope: "prompt", outcome: "end_turn", ...record,
  })}\n`).join(""));
  chmodSync(file, 0o600);
}

function devinLimitOf(data: Envelope["data"]) {
  return data.limits.find(({ id }: LimitJson) => id === "devin");
}

function devinWindows(data: Envelope["data"]) {
  return [data.rolling.d1, data.rolling.d7, data.rolling.d30].map(({ providers }: RollingJson["d1"]) => {
    const entry = providers.find((provider) => provider.id === "devin");
    return entry === undefined ? null : [entry.in, entry.out, entry.estimated, entry.uncounted];
  });
}

test("TP-11, TP-25: status, usage and doctor show the Devin use, its signs and the reported limit", async (t) => {
  const w = makeWorld(t);
  putDevin(w, [{}, { source: "estimate" }, { countScope: undefined }, { outcome: "quota", limitBasis: "reported", retryAfterSeconds: 60 }]);
  const { data: collected } = await collectOk(w);
  assert.equal(collected.counters.roots.devin, "scanned");
  assert.equal(collected.counters.skipped.devin_no_scope, 1);

  const row = {
    id: "devin", has_limit: true, state: "unknown", reason: "no_percent", last_good_at: null, windows: [],
    use_d30: {
      in: 33, out: 21, estimated: true, prompts: 4, prompts_without_count: 2, prompts_by_model: { "swe-test": 4 }, note: DEVIN_NOTE, uncounted: true,
    }, scope: "subswitch_only", root: "ok",
    last_limit: { at: DEVIN_AT, retry_at: DEVIN_AT + 60_000 }, last_uncounted_at: DEVIN_AT,
  };
  for (const command of ["status", "usage"]) {
    const data = await dataOf(w, command);
    assert.deepEqual(devinLimitOf(data), row, command);
    assert.deepEqual(devinWindows(data), Array(3).fill([33, 21, true, true]), command);
    const [day] = data.periods.days;
    assert.partialDeepStrictEqual(day.subs.devin, { in: 33, out: 21, estimated: true, prompts: 4, prompts_without_count: 2 });
    assert.deepEqual(day.models["swe-test"].routes, { devin: [22, 14] });
    assert.deepEqual(day.models["swe-test:estimate"].routes, { devin: [11, 7] });
  }
  assert.equal((await dataOf(w, "doctor")).roots.devin, "scanned");
});

test("Devin prompts with no full token count show as prompts by model in each period, with null tokens and a note", async (t) => {
  const w = makeWorld(t);
  putDevin(w, [
    { countScope: undefined, inputTokens: 19_685, outputTokens: 16 }, { countScope: undefined, model: "glm" }, { countScope: undefined },
    // This limit stopped the start. It sets the limit, but it is no prompt.
    { outcome: "quota", limitBasis: "reported", retryAfterSeconds: 60, source: "estimate", inputTokens: 0, outputTokens: 0 },
  ]);
  await collectOk(w);
  const use = {
    in: null, out: null, estimated: false, prompts: 3, prompts_without_count: 3, prompts_by_model: { "swe-test": 2, glm: 1 }, note: DEVIN_NOTE,
  };
  for (const command of ["status", "usage"]) {
    const { periods, rolling, limits } = await dataOf(w, command);
    for (const list of [periods.days, periods.weeks, periods.months]) {
      const row = list.at(-1);
      assert.deepEqual(row.subs.devin, { raw: null, ...use }, command);
      assert.deepEqual([row.subs.total.in, row.subs.total.out], [0, 0], command);
    }
    for (const { providers } of [rolling.d1, rolling.d7, rolling.d30]) {
      assert.deepEqual(providers.find(({ id }: { id: string }) => id === "devin"),
        { id: "devin", raw: null, ...use, cache_hit_rate: null, uncounted: true }, command);
    }
    assert.partialDeepStrictEqual(limits.find(({ id }: LimitJson) => id === "devin"), {
      use_d30: { ...use, uncounted: true }, last_limit: { at: DEVIN_AT, retry_at: DEVIN_AT + 60_000 },
    });
  }
});

test("TP-26: an unsafe Devin folder gives a row with the sign in each window and hides no Claude use, and a missing one gives nothing", async (t) => {
  const w = makeWorld(t);
  await collectOk(w);
  const none = await dataOf(w, "status");
  assert.equal(devinLimitOf(none), undefined);
  assert.deepEqual(devinWindows(none), [null, null, null]);
  assert.equal("devin" in (await dataOf(w, "doctor")).roots, false);

  putDevin(w, [{}]);
  chmodSync(devinFolder(w), 0o777);
  put(claudeFile(w, "sess-a"), claudeLine({
    id: "a", at: new Date(DEVIN_AT).toISOString(), model: "claude-opus-4-8", input: 10, output: 5,
  }));
  await collectOk(w);
  const data = await dataOf(w, "status");
  for (const { providers } of [data.rolling.d1, data.rolling.d7, data.rolling.d30]) {
    assert.partialDeepStrictEqual(providers.find(({ id }: { id: string }) => id === "claude"), { in: 10, out: 5 });
  }
  assert.partialDeepStrictEqual(devinLimitOf(data), {
    root: "unsafe", use_d30: { in: 0, out: 0, uncounted: true, estimated: false }, last_limit: null, last_uncounted_at: null,
  });
  assert.deepEqual(devinWindows(data), Array(3).fill([0, 0, false, true]));
  assert.equal((await dataOf(w, "doctor")).roots.devin, "unsafe");
});

test("a Devin file that collect cannot read sets the sign in each window until it is repaired", async (t) => {
  const w = makeWorld(t);
  putDevin(w, [{}]);
  const file = join(devinFolder(w), "1234", "devin-usage.jsonl");
  for (const [mode, input, uncounted] of [[0o600, 11, false], [0o640, 11, true], [0o600, 11, false]] as const) {
    chmodSync(file, mode);
    await collectOk(w);
    for (const command of ["status", "usage"]) {
      const data = await dataOf(w, command);
      assert.deepEqual(devinWindows(data), Array(3).fill([input, 7, false, uncounted]), command);
      assert.partialDeepStrictEqual(devinLimitOf(data), { root: "ok", use_d30: { uncounted }, last_uncounted_at: null });
    }
  }
});

test("TP-27: with a damaged days file, the Devin row stays with null use and null times", async (t) => {
  const w = makeWorld(t);
  putDevin(w, [{ outcome: "quota", limitBasis: "reported" }]);
  await collectOk(w);
  writeFileSync(join(w.sb.dataDir, "days.json"), "{", { mode: 0o600 });
  const data = await dataOf(w, "status");
  assert.equal(data.rolling, null);
  assert.partialDeepStrictEqual(devinLimitOf(data), { root: "ok", use_d30: null, last_limit: null, last_uncounted_at: null });
});

test("TP-29: a snapshot with Devin use has no Devin ID in its lists and no new counter", async (t) => {
  const plain = makeWorld(t);
  const devin = makeWorld(t);
  putDevin(devin, [{}]);
  const saved = async (w: World) => {
    await cli(w, ["tasks", "sync"], { stdin: SYNC_BODY });
    await collectOk(w);
    return JSON.parse(readFileSync(join(w.sb.dataDir, STATUS_FILE), "utf8"));
  };
  const [before, after] = [await saved(plain), await saved(devin)];
  assert.deepEqual(Object.keys(after.report), Object.keys(before.report));
  assert.deepEqual(Object.keys(after.data), Object.keys(before.data));
  for (const list of ["routes", "routes_extra", "provider_estimates", "provider_queue", "subscriptions"]) {
    assert.equal(JSON.stringify(after.data[list] ?? []).includes("devin"), false, list);
  }
});

// ---------------------------------------------------------------------------
// cost, and usage with a session
// ---------------------------------------------------------------------------

const costId = (n: number): string => `abcdef00-1111-4222-8333-${String(n).padStart(12, "0")}`;
const COST_AT = new Date(NOW - HOUR_MS).toISOString();
const BY_ID_HINT = "No log of this session is in the log folders. The agent can have deleted it, or the ID is wrong.";
const HERE_HINT = "No session of this folder was found. Give the ID of a session.";
const BAD_ID_HINT = "Give a full session ID, or the 12 characters that tokenmeter sessions shows.";

// Tokens of one request. `input` of a Codex record includes the cached ones.
interface Use {
  readonly input?: number;
  readonly write5m?: number;
  readonly write1h?: number;
  readonly read?: number;
  readonly output?: number;
  readonly tool?: string;
}

const claudeUse = (use: Use): object => ({
  input_tokens: use.input ?? 1000, output_tokens: use.output ?? 100,
  cache_creation_input_tokens: (use.write5m ?? 0) + (use.write1h ?? 0), cache_read_input_tokens: use.read ?? 0,
  cache_creation: { ephemeral_1h_input_tokens: use.write1h ?? 0 },
});

const costReply = (name: string, cwd: string, use: Use = {}): object => ({
  type: "assistant", timestamp: COST_AT, cwd, requestId: `req_${name}`,
  message: {
    id: `msg_01${name}`, model: "claude-sonnet-5-6", usage: claudeUse(use),
    content: use.tool === undefined ? [] : [{ type: "tool_use", name: use.tool, id: `toolu_${name}`, input: {} }],
  },
});

const jsonLines = (rows: readonly object[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

// The logs stand in the default folders under the sandbox home.
function costWorld(t: TestContext) {
  const sb = makeSandbox(t);
  const cwd = sb.path("work", "webapp");
  mkdirSync(cwd, { recursive: true });
  const claudeRoot = join(sb.home, ".claude", "projects");
  const codexRoot = join(sb.home, ".codex", "sessions");
  const folderOf = (n: number, root = claudeRoot, project = cwd) => join(root, folderKey(project), costId(n));
  const run = async (args: readonly string[], env: Record<string, string> = {}, io: Partial<CliIo> = {}) =>
    cliText(sb, args, { io: { env: { ...sb.env, ...env }, cwd: () => cwd, ...io } });
  return {
    sb, cwd, claudeRoot, codexRoot, folderOf, run,
    async json(args: readonly string[], env?: Record<string, string>, io?: Partial<CliIo>) {
      const result = await run([...args, "--format", "json"], env, io);
      return { ...result, env: JSON.parse(result.text) as Envelope & { readonly error: { readonly sessions?: unknown } } };
    },
    lead(n: number, rows: readonly object[] = [costReply(`a${n}`, cwd)], options: { root?: string; project?: string } = {}) {
      const project = options.project ?? cwd;
      const head = { type: "user", cwd: project, timestamp: COST_AT };
      put(`${folderOf(n, options.root, project)}.jsonl`, jsonLines([head, ...rows]));
    },
    rollout(n: number, records: readonly (readonly [string, Use])[] = [], options: { parent?: number; model?: string; packed?: boolean } = {}) {
      const meta = {
        id: costId(n), session_id: costId(options.parent ?? n), cwd, cli_version: "0.160.0",
        parent_thread_id: options.parent === undefined ? undefined : costId(options.parent),
      };
      const rows = records.map(([response, use]) => ({
        timestamp: COST_AT, type: "token_usage_record",
        payload: {
          thread_id: costId(n), response_id: response, model: options.model ?? "gpt-6.1-sol",
          usage: { input_tokens: use.input, cached_input_tokens: use.read ?? 0, output_tokens: use.output, total_tokens: (use.input ?? 0) + (use.output ?? 0) },
        },
      }));
      const name = `rollout-2026-11-03T10-00-00-${costId(n)}.jsonl${options.packed === true ? ".zst" : ""}`;
      const text = jsonLines([{ timestamp: COST_AT, type: "session_meta", payload: meta }, ...rows]);
      // On a Node with no zstd the bytes are never read, so the text stands for them.
      const packs = options.packed === true && typeof zlib.zstdCompressSync === "function";
      put(join(codexRoot, "2026", "11", "03", name), packs ? zlib.zstdCompressSync(Buffer.from(text)) : text);
    },
  };
}

test("cost takes a full ID in either case or the short ID, and usage with an ID gives the same bytes", async (t) => {
  const w = costWorld(t);
  w.lead(1);
  const id = costId(1);
  for (const format of [[], ["--format", "json"], ["--format", "text", "--claude-root", w.claudeRoot]]) {
    const full = await w.run(["cost", id, ...format]);
    assert.equal(full.code, 0, full.text);
    for (const other of [["cost", id.toUpperCase()], ["cost", shortIdOf("claude", id)], ["usage", id]]) {
      assert.deepEqual(await w.run([...other, ...format]), full, other.join(" "));
    }
  }
  assert.match((await w.run(["cost", id])).text, /^Session [0-9a-f]{12} cost <\$0\.01\./);
  assert.equal((await w.json(["cost", id])).env.data.session.selected_by, "argument");
});

test("usage with no ID stays as it is, and a flag of cost is still a usage error there", async (t) => {
  const w = makeWorld(t);
  seedFixtures(w);
  await collectOk(w);
  assert.ok(Array.isArray((await dataOf(w, "usage")).subscriptions));
  for (const flag of [["--claude-root", w.claude], ["--codex-root", w.codex], ["--format", "json"]]) {
    const run = await cli(w, ["usage", ...flag]);
    assert.equal(run.code, 2, run.text);
    assert.equal(run.env.error.hint, `${errorRecord("usage_error").hint} Run tokenmeter --help.`);
  }
});

test("with no ID the variable of a session chooses it, before the folder", async (t) => {
  const w = costWorld(t);
  w.lead(1);
  w.rollout(2, [["r1", { input: 1000, output: 100 }]]);
  for (const name of ["CODEX_THREAD_ID", "CODEX_SESSION_ID"]) {
    const run = await w.json(["cost"], { [name]: costId(2) });
    assert.deepEqual([run.env.data.session.id, run.env.data.session.selected_by], [shortIdOf("codex", costId(2)), "environment"], name);
  }
  const claude = await w.json(["cost"], { CLAUDE_CODE_SESSION_ID: costId(1) });
  assert.deepEqual([claude.env.data.session.agent, claude.env.data.session.selected_by], ["claude", "environment"]);
});

test("with no current folder cost shows the session of a given ID or of the variable, and else a list", async (t) => {
  const w = costWorld(t);
  w.lead(1);
  assert.equal((await w.json(["cost"])).env.data.session.selected_by, "folder");
  const deleted: Partial<CliIo> = { cwd: () => assert.fail("the folder is deleted") };
  // An io with no cwd at all, as other callers of runCli have it.
  const absent: Partial<CliIo> = {};
  Object.defineProperty(absent, "cwd", { value: undefined, enumerable: true });
  for (const io of [deleted, absent]) {
    const none = await w.json(["cost"], {}, io);
    assert.equal(none.code, 1, none.text);
    assert.deepEqual([none.env.error.code, none.env.error.hint], ["session_not_found", HERE_HINT]);
    assert.equal((none.env.error.sessions as unknown[]).length, 1);
    assert.equal((await w.run(["cost", costId(1)], {}, io)).code, 0);
    const { session } = (await w.json(["cost"], { CLAUDE_CODE_SESSION_ID: costId(1) }, io)).env.data;
    assert.deepEqual([session.id, session.selected_by], [shortIdOf("claude", costId(1)), "environment"]);
  }
});

test("a folder with no session lists the 10 last sessions and exits 1", async (t) => {
  const w = costWorld(t);
  for (let n = 1; n <= 12; n += 1) w.lead(n, undefined, { project: w.sb.path("work", `other${n}`) });
  const json = await w.json(["cost"]);
  assert.equal(json.code, 1, json.text);
  assert.equal((json.env.error.sessions as unknown[]).length, 10);
  const text = await w.run(["cost"]);
  assert.equal(text.code, 1);
  assert.ok(text.text.startsWith(`${HERE_HINT}\n\nThe last sessions on this computer:\nAgent        ID`), text.text);
  assert.equal(text.text.split("\n").filter((line) => line.startsWith("Claude Code  ")).length, 10);
});

test("a failure with a list writes it in error.sessions, with these fields only", async (t) => {
  const w = costWorld(t);
  w.lead(1);
  w.rollout(1);
  const row = (agent: "claude" | "codex") =>
    `{"id":"${shortIdOf(agent, costId(1))}","agent":"${agent}","folder":"webapp","last_write_at":${NOW - HOUR_MS}}`;
  const run = await w.run(["cost", costId(1), "--format", "json"]);
  assert.equal(run.code, 1);
  assert.equal(run.text, `{"schema":"tokenmeter.v1","ok":false,"error":{"code":"session_ambiguous","hint":`
    + `"Claude Code and Codex both give a session ID here, so tokenmeter chooses none. Give the ID of one session.",`
    + `"sessions":[${row("claude")},${row("codex")}]}}\n`);
});

test("a log root comes from the flag, else the variable, else the home folder", async (t) => {
  const w = costWorld(t);
  const replies = (count: number) => Array.from({ length: count }, (_, at) => costReply(`r${at}`, w.cwd));
  const variable = w.sb.path("variable");
  const flag = w.sb.path("flag");
  w.lead(1, replies(1));
  w.lead(1, replies(2), { root: join(variable, "projects") });
  w.lead(1, replies(3), { root: flag });
  const requests = async (args: readonly string[], env?: Record<string, string>) =>
    (await w.json(["cost", costId(1), ...args], env)).env.data.requests;
  const env = { CLAUDE_CONFIG_DIR: variable };
  assert.deepEqual([await requests([]), await requests([], env), await requests(["--claude-root", flag], env)], [1, 2, 3]);
});

test("a relative log root variable is unusable and reads no home log, unless the other root has the ID", async (t) => {
  const w = costWorld(t);
  w.lead(1);
  w.rollout(2, [["r1", { input: 1000, output: 100 }]]);
  for (const env of [{ CLAUDE_CONFIG_DIR: "relative" }, { CODEX_HOME: "relative" }]) {
    assert.equal((await w.json(["cost"], env)).env.error.code, "log_root_unusable");
  }
  assert.equal((await w.json(["cost", costId(1)], { CLAUDE_CONFIG_DIR: "relative" })).env.error.code, "log_root_unusable");
  assert.equal((await w.json(["cost", costId(2)], { CLAUDE_CONFIG_DIR: "relative" })).code, 0);
  assert.equal((await w.json(["cost", costId(1)], { CODEX_HOME: w.sb.path("nowhere") })).code, 0);
});

test("an answer with a lower bound exits 0", async (t) => {
  const w = costWorld(t);
  w.lead(1, [costReply("a", w.cwd, { tool: "WebSearch" })]);
  const run = await w.run(["cost", costId(1)]);
  assert.equal(run.code, 0, run.text);
  assert.match(run.text, /^Session [0-9a-f]{12} cost at least <\$0\.01\./);
});

test("each failure of cost has its code, hint and exit code, in text and in JSON", async (t) => {
  const w = costWorld(t);
  w.lead(1);
  w.rollout(2, [], { packed: true });
  const linked = w.sb.path("linked-target");
  put(linked, "{}\n");
  // A linked lead log stands alone in its root: a newer one stops the choice of a search with no ID there.
  const unsafe = w.sb.path("unsafe-root");
  mkdirSync(join(unsafe, folderKey(w.cwd)), { recursive: true });
  symlinkSync(linked, `${w.folderOf(3, unsafe)}.jsonl`);
  const kimi = join(w.sb.home, ".kimi-code", "sessions", "wd_work_aabbccddeeff", `session_${costId(4)}`, "agents", "main");
  put(join(kimi, "wire.jsonl"), "{}\n");
  // The Kimi reader takes private files only.
  chmodSync(join(kimi, "wire.jsonl"), 0o600);
  const empty = w.sb.path("empty-root");
  mkdirSync(empty);
  // A linked project folder is not read, so a search that found nothing is not complete.
  const hidden = w.sb.path("linked-root");
  mkdirSync(hidden);
  symlinkSync(empty, join(hidden, "-work-hidden"));
  const both = { CLAUDE_CODE_SESSION_ID: costId(1), CODEX_THREAD_ID: costId(2) };
  const broken: Partial<CliIo> = { deps: { ...DEPS, nowMs: () => { throw new Error(CANARY); } } };
  const absent = costId(99);
  const nowhere = { cwd: () => w.sb.path("work") };
  interface Case {
    readonly args: readonly string[];
    readonly code: string;
    readonly hint: string;
    readonly env?: Record<string, string>;
    readonly io?: Partial<CliIo>;
    readonly list?: true;
  }
  const cases: readonly Case[] = [
    { args: ["cost", CANARY], code: "usage_error", hint: BAD_ID_HINT },
    { args: ["cost", ""], code: "usage_error", hint: BAD_ID_HINT },
    { args: ["cost"], env: { CLAUDE_CODE_SESSION_ID: CANARY }, code: "usage_error",
      hint: "A session variable of Claude Code or Codex does not hold a session ID. Give the ID of the session." },
    { args: ["cost", absent], code: "session_not_found", hint: BY_ID_HINT },
    { args: ["cost", absent, "--claude-root", empty], code: "session_not_found",
      hint: `${BY_ID_HINT} A flag, CLAUDE_CONFIG_DIR or CODEX_HOME sets the folder, so tokenmeter searched only that folder.` },
    // A compressed log would leave the search of the folder incomplete.
    { args: ["cost", "--codex-root", empty], io: nowhere, code: "session_not_found", hint: HERE_HINT, list: true },
    { args: ["cost"], env: both, code: "session_ambiguous", list: true,
      hint: "Claude Code and Codex both give a session ID here, so tokenmeter chooses none. Give the ID of one session." },
    { args: ["cost", absent, "--claude-root", hidden], code: "search_incomplete", list: true,
      hint: "tokenmeter could not search all logs, so it can not name the session. The session can still exist." },
    { args: ["cost", absent, "--claude-root", CANARY], code: "log_root_unusable",
      hint: "A log folder from a flag, CLAUDE_CONFIG_DIR or CODEX_HOME is not an absolute path to a folder. tokenmeter used no other folder." },
    { args: ["cost", costId(3), "--claude-root", unsafe], code: "session_unreadable",
      hint: "The log of this session exists, but tokenmeter could not read it or refused it as not safe." },
    { args: ["cost", costId(2)], io: { zstd: null }, code: "session_unreadable",
      hint: "The log of this session is compressed. Node 22.15 or newer can read it." },
    { args: ["cost", shortIdOf("kimi", costId(4))], code: "agent_not_supported",
      hint: "This is a Kimi session. tokenmeter can not calculate the cost of a Kimi session yet." },
    { args: ["cost", costId(1)], io: broken, code: "internal_error", hint: errorRecord("internal_error").hint },
  ];
  for (const { args, code, hint, env, io, list } of cases) {
    const label = `${code} ${args.join(" ")}`;
    const exit = code === "usage_error" ? 2 : 1;
    const json = await w.json(args, env, io);
    const { sessions, ...error } = json.env.error;
    assert.deepEqual([json.code, json.env.ok, error, Array.isArray(sessions)], [exit, false, { code, hint }, list === true], label);
    const text = await w.run(args, env, io);
    assert.equal(text.code, exit, label);
    // A hint wraps at 80 columns, and the list comes after an empty line.
    assert.equal((text.text.split("\n\n")[0] ?? "").trimEnd().replaceAll("\n", " "), hint, label);
    for (const out of [json.text, text.text]) assert.ok(!out.includes(CANARY) && !out.includes(w.sb.root), label);
  }
});

test("cost reads a compressed Codex log", { skip: typeof zlib.zstdCompressSync !== "function" }, async (t) => {
  const w = costWorld(t);
  w.rollout(2, [["r1", { input: 1000, output: 100 }]], { packed: true });
  const run = await w.run(["cost", costId(2)]);
  assert.equal(run.code, 0, run.text);
  assert.match(run.text, /^Session [0-9a-f]{12} cost <\$0\.01\./);
  assert.match(run.text, /^Main session +1 +1k +0 +0 +100 /m);
});

test("a bad format value and a second session are usage errors", async (t) => {
  const w = costWorld(t);
  for (const args of [["cost", "--format", "table"], ["usage", costId(1), "--format", "xml"]]) {
    const run = await w.run(args);
    assert.deepEqual([run.code, JSON.parse(run.text).error], [2, errorRecord("usage_error")], args.join(" "));
  }
  for (const args of [["cost", costId(1), costId(2)], ["usage", costId(1), costId(2)], ["cost", "--week-start", "mon"]]) {
    const run = await w.run(args);
    assert.deepEqual([run.code, JSON.parse(run.text).error.code], [2, "usage_error"], args.join(" "));
  }
});

// Two equal Claude sessions, collected with a week at 10 percent: each one used 5.
async function shareWorld(t: TestContext) {
  const w = costWorld(t);
  w.lead(1);
  w.lead(2);
  const world: World = { sb: w.sb, claude: w.claudeRoot, codex: w.codexRoot };
  recordPoints(world, 5, 10);
  await collectOk(world);
  return {
    ...w,
    async shares(args: readonly string[] = [], env?: Record<string, string>) {
      const run = await w.json(["cost", costId(1), ...args], env);
      assert.equal(run.code, 0, run.text);
      return run.env.data.week_shares as { agent: string; pct: number | null; reason: string | null }[];
    },
  };
}

test("the answer has the share of one week, in percent of the calibration of the snapshot", async (t) => {
  const w = await shareWorld(t);
  const [share] = await w.shares();
  assert.ok(share !== undefined && share.pct !== null && Math.abs(share.pct - 5) < 1e-6, JSON.stringify(share));
  assert.deepEqual([share.agent, share.reason], ["claude", null]);
  assert.match((await w.run(["cost", costId(1)])).text, /\nAbout 5% of one Claude week, at the rate of this week\.\n/);
  const state = () => [readdirSync(w.sb.root, { recursive: true }).sort(), folderState(w.sb.dataDir)];
  const before = state();
  await w.shares();
  assert.deepEqual(state(), before);
});

test("a log root that is not the default one hides the share, and the cost still shows", async (t) => {
  const w = await shareWorld(t);
  const other = w.sb.path("other");
  w.lead(1, undefined, { root: join(other, "projects") });
  const hidden = [{ agent: "claude", pct: null, reason: "other_log_folder" }];
  assert.deepEqual(await w.shares(["--claude-root", join(other, "projects")]), hidden);
  assert.deepEqual(await w.shares([], { CLAUDE_CONFIG_DIR: other }), hidden);
  assert.ok((await w.run(["cost", costId(1), "--claude-root", join(other, "projects")])).text
    .includes("\nShare of the week: not known. The log folder is not the default one.\n"));
  // The default folder by another name keeps the share, and so does another folder of the other agent.
  for (const [args, env] of [
    [["--claude-root", `${w.claudeRoot}/`], {}],
    [[], { CLAUDE_CONFIG_DIR: join(w.sb.home, ".claude", ".") }],
    [["--codex-root", other], {}],
  ] as const) {
    const [share] = await w.shares(args, env);
    assert.equal(share?.reason, null, JSON.stringify([args, env]));
  }
});

test("a missing, linked or damaged data folder hides only the share, and no folder is made", async (t) => {
  const w = await shareWorld(t);
  const total = (await w.json(["cost", costId(1)])).env.data.cost_usd as number;
  const expect = async (reason: string, args: readonly string[] = []) => {
    const run = await w.json(["cost", costId(1), ...args]);
    assert.deepEqual([run.code, run.env.data.cost_usd, run.env.data.week_shares], [0, total, [{ agent: "claude", pct: null, reason }]], reason);
  };
  const missing = w.sb.path("no-data");
  await expect("not_collected", ["--data-dir", missing]);
  assert.equal(existsSync(missing), false);
  const empty = w.sb.path("empty-data");
  mkdirSync(empty, { mode: 0o700 });
  await expect("not_collected", ["--data-dir", empty]);
  const link = w.sb.path("linked-data");
  symlinkSync(w.sb.dataDir, link);
  await expect("data_unreadable", ["--data-dir", link]);
  writeFileSync(join(w.sb.dataDir, STATUS_FILE), "{ damaged");
  await expect("data_unreadable");
  assert.ok((await w.run(["cost", costId(1)])).text.includes("\nShare of the week: not known. The saved data could not be read.\n"));
});

test("a calibration that is not ready, or saved prices of another rule, give not_ready", async (t) => {
  const w = await shareWorld(t);
  const path = join(w.sb.dataDir, STATUS_FILE);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  saved.data.prices.rule += 1;
  writeFileSync(path, JSON.stringify(saved));
  assert.deepEqual(await w.shares(), [{ agent: "claude", pct: null, reason: "not_ready" }]);
  // No rate limit of Codex was seen, so its calibration is not ready.
  w.rollout(3, [["r1", { input: 1000, output: 100 }]]);
  const codex = await w.json(["cost", costId(3)]);
  assert.deepEqual(codex.env.data.week_shares, [{ agent: "codex", pct: null, reason: "not_ready" }]);
  assert.ok((await w.run(["cost", costId(3)])).text.includes("\nShare of the week: not known. There is not enough data yet.\n"));
});

// The words of each line, so that the column widths do not matter here.
const wordsOf = (text: string): string[] => text.split("\n").map((line) => line.trim().replace(/ +/g, " "));

test("a Claude session with a subagent and a compact gives its numbers in text and in JSON", async (t) => {
  const w = costWorld(t);
  w.lead(1, [costReply("a", w.cwd, { input: 100_000, write5m: 10_000, write1h: 20_000, read: 50_000, output: 4200 })]);
  put(join(w.folderOf(1), "subagents", "agent-x.jsonl"), jsonLines([costReply("b", w.cwd, { input: 150_000, output: 20_000 })]));
  const call = (uuid: string, parentUuid: string | null, part: object): object =>
    ({ type: "attachment", uuid, parentUuid, timestamp: COST_AT, cwd: w.cwd, attachment: { type: "model_call", source: "compact", ...part } });
  put(join(w.folderOf(1), "subagents", "model-calls", "calls.jsonl.record"), jsonLines([
    call("sent", null, { sent: { model: "claude-sonnet-5-6" } }),
    call("came", "sent", { came: { requestId: "req_compact", usage: claudeUse({ input: 100_000, read: 50_000, output: 12_200 }) } }),
  ]));

  const run = await w.run(["cost", costId(1)]);
  assert.equal(run.code, 0, run.text);
  const id = shortIdOf("claude", costId(1));
  const lines = wordsOf(run.text);
  assert.deepEqual(lines.slice(0, 2), [`Session ${id} cost $1.18.`, `Claude Code ${id}, folder webapp.`]);
  for (const line of [
    "Main session 2 200k 30k 100k 16.4k $0.68",
    "of that, compacts 1 100k 0 50k 12.2k $0.33",
    "Subagents (1) 1 150k 0 0 20k $0.50",
    "Total 3 350k 30k 100k 36.4k $1.18",
    "claude-sonnet-5-6 3 350k 30k 100k 36.4k $1.18",
    "Share of the week: not known. Run tokenmeter collect first.",
  ]) assert.ok(lines.includes(line), `${line}\n${run.text}`);

  const { data } = (await w.json(["cost", costId(1)])).env;
  assert.deepEqual([data.requests, data.tokens, data.cost_usd, data.partial, data.reasons], [
    3, { input: 350_000, cache_write_5m: 10_000, cache_write_1h: 20_000, cache_read: 100_000, output: 36_400 }, 1.179, false, [],
  ]);
  assert.deepEqual([data.lead.cost_usd, data.lead.compact.cost_usd, data.subagents.count, data.subagents.cost_usd], [0.679, 0.327, 1, 0.5]);
  assert.deepEqual(data.week_shares, [{ agent: "claude", pct: null, reason: "not_collected" }]);
  assert.equal(existsSync(w.sb.dataDir), false);
});

test("a Codex session with a child gives its numbers in text and in JSON", async (t) => {
  const w = costWorld(t);
  w.rollout(1, [["r1", { input: 100_000, read: 40_000, output: 10_000 }]]);
  w.rollout(2, [["r2", { input: 100_000, output: 12_000 }]], { parent: 1, model: "gpt-6-luna" });

  const run = await w.run(["usage", costId(1)]);
  assert.equal(run.code, 0, run.text);
  const id = shortIdOf("codex", costId(1));
  const lines = wordsOf(run.text);
  assert.deepEqual(lines.slice(0, 2), [`Session ${id} cost $0.24.`, `Codex ${id}, folder webapp.`]);
  for (const line of [
    "Main session 1 60k 0 40k 10k $0.22",
    "Subagents (1) 1 100k 0 0 12k $0.02",
    "Total 2 160k 0 40k 22k $0.24",
    "gpt-6.1-sol 1 60k 0 40k 10k $0.22",
    "gpt-6-luna 1 100k 0 0 12k $0.02",
  ]) assert.ok(lines.includes(line), `${line}\n${run.text}`);
  assert.ok(!run.text.includes("Claude Code"), run.text);

  const { data } = (await w.json(["cost", costId(1)])).env;
  assert.deepEqual([data.session.agent, data.requests, data.cost_usd, data.lead.cost_usd, data.subagents.count, data.subagents.cost_usd],
    ["codex", 2, 0.24, 0.224, 1, 0.016]);
  assert.equal(data.claude_code_total_higher_pct, null);
});

test("bin cost as a child process takes the session of the folder that it starts in", (t) => {
  const w = costWorld(t);
  // The child has the real clock, so its log is one hour old by that clock.
  const written = Date.now() - HOUR_MS;
  put(`${w.folderOf(1)}.jsonl`, jsonLines([{ ...costReply("a", w.cwd), timestamp: new Date(written).toISOString() }]), written);
  const env = { ...w.sb.env, CODEX_HOME: join(w.sb.home, ".codex") };
  for (const [variables, selectedBy] of [[{}, "folder"], [{ CLAUDE_CODE_SESSION_ID: costId(1) }, "environment"]] as const) {
    const child = runGuardedBin(["cost", "--format", "json"], { ...env, ...variables }, "", [], w.cwd);
    assert.deepEqual([child.status, child.stderr], [0, ""], child.stdout);
    const { session } = (JSON.parse(child.stdout) as Envelope).data;
    assert.deepEqual([session.id, session.selected_by], [shortIdOf("claude", costId(1)), selectedBy]);
  }
});

test("a Claude session with Codex replies through the proxy has one share for each subscription", async (t) => {
  const w = costWorld(t);
  const proxy = (name: string): object => ({ type: "assistant", timestamp: COST_AT, cwd: w.cwd,
    message: { id: `resp_${name}`, model: "gpt-6.1-sol", usage: claudeUse({ input: 100_000, output: 10_000 }) } });
  // Two equal sessions, so the first one has one half of each week.
  w.lead(1, [costReply("a", w.cwd), proxy("a")]);
  w.lead(2, [costReply("b", w.cwd), proxy("b")]);
  const world: World = { sb: w.sb, claude: w.claudeRoot, codex: w.codexRoot };
  recordPoints(world, 5, 10);
  assert.ok(storeAppServerReading(w.sb.dataDir, [
    { window: "week", at: NOW, usedPercent: 20, resetsAt: WEEK_RESET, reached: false },
  ], DEPS).ok);
  await collectOk(world);
  const run = await w.json(["cost", costId(1)]);
  assert.equal(run.code, 0, run.text);
  const shares = run.env.data.week_shares as { agent: string; pct: number; reason: string | null }[];
  assert.deepEqual(shares.map(({ agent, pct, reason }) => [agent, Math.round(pct * 1e6) / 1e6, reason]),
    [["claude", 5, null], ["codex", 10, null]]);
});

test("a Kimi search that is not complete gives search_incomplete for an ID that no log has", async (t) => {
  const w = costWorld(t);
  w.lead(1);
  const wire = join(w.sb.home, ".kimi-code", "sessions", "wd_work_aabbccddeeff", `session_${costId(4)}`, "agents", "main", "wire.jsonl");
  put(wire, "{}\n");
  chmodSync(wire, 0o600);
  const failure = async () => {
    const run = await w.json(["cost", costId(99)]);
    return [run.code, run.env.error.code];
  };
  assert.deepEqual(await failure(), [1, "session_not_found"]);
  // The Kimi reader takes private files only, so it can not look into this one.
  chmodSync(wire, 0o644);
  assert.deepEqual(await failure(), [1, "search_incomplete"]);
});
