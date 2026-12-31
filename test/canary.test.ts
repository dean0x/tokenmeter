import "./isolate.ts";

// TP-10 and the static checks of step 8.
//
// The canary is a marker that sits in every text field of the fixtures. This file
// also puts it in corrupt lines and in over-long lines of both source kinds. It
// must appear in no stdout, no stderr and no data file after any command, record
// and statusline included. The one place where the canary of the input is on
// stdout is the pass-through of record: record copies its stdin, byte for byte.
//
// The static checks limit network and child process modules to exact source files.
// They also check credential file names and debug output.
// The package has no `.jsonl` files outside the fixtures and names no tool that uses it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { CURSOR_ROUTE_ID_PREFIX, ERROR_CODES, PROVIDERS_REGISTRY, TASK_HISTORY_MAX, asRow, folderKey, ok, parseJson, sanitizeModel, switchKeys } from "../src/core.ts";
import { type CliIo, runCli } from "../src/cli.ts";
import { COMMANDS, isCommandName, renderHelp } from "../src/commands.ts";
import { REASON_CODES } from "../src/cost.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { writeAppServerSetting, writeSwitch } from "../src/config.ts";
import { appendProviderEstimateLines, readProviderEstimateLog } from "../src/estimate-log.ts";
import { REFRESH_INTERVAL_MS, writeRefreshState } from "../src/gate.ts";
import { readHud } from "../src/hud.ts";
import type { HttpsRequest } from "../src/https.ts";
import { createKimiAdapter } from "../src/kimi-limits.ts";
import { readLimitsState, writeLimitsState } from "../src/limits-store.ts";
import { refresh } from "../src/refresh.ts";
import { AGY_USAGE_ARGS, AGY_VERSION_ARGS, GROK_USAGE_ARGS, GROK_VERSION_ARGS } from "../src/spawn.ts";
import {
  AGY_CANARY, AGY_CANARY_REPLY, GROK_CANARY, grokCanaryReply, writeFakeAgy, writeFakeGrok,
} from "./fixtures/fake-agy.mjs";
import { type FsDeps, defaultDeps } from "../src/fsafe.ts";
import type { Zone } from "../src/periods.ts";
import { storeAppServerReading } from "../src/quota.ts";
import { shortIdOf } from "../src/sessions.ts";
import { LEDGER_FILE, fileKeyOf, loadDayRows } from "../src/store.ts";
import { TASK_ARCHIVE_FILE, TASK_HISTORY_FILE } from "../src/tasks.ts";
import { JOURNAL_FILE } from "../src/commit.ts";
import { changeDevinDb, makeDevinDb } from "./fixtures/devin-db.ts";
import { writeFakeCodex } from "./fixtures/fake-codex.mjs";
import { type Sandbox, assertGuarded, installSuiteGuard, makeSandbox, runGuardedBin } from "./helpers.ts";
import { observeStarts, probeStarts } from "./spawn-probe.ts";

const verifyNetworkGuard = installSuiteGuard();

const NOW = Date.parse("2026-11-03T12:00:00Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const KIB = 1024;
const FIXTURES = join(import.meta.dirname, "fixtures");
const REPO = resolve(import.meta.dirname, "..");
const BIN = join(REPO, "bin", "tokenmeter.js");
const CANARY = "CANARY-7f3e";
// npm provenance needs the repository field to name the source repository.
const PUBLIC_REPOSITORY = { type: "git", url: "git+https://github.com/dean0x/tokenmeter.git" } as const;
const UTC: Zone = { offsetMs: () => 0 };
const DEPS: FsDeps = { ...defaultDeps(), nowMs: () => NOW };
// More than the line cap of 1 MiB.
const OVER_LONG_BYTES = 1536 * KIB;
const MAX_WALK_ENTRIES = 100_000;

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

// Every file under `root`, by name, without following links. The walk is bounded.
function filesUnder(root: string): readonly string[] {
  const found: string[] = [];
  const pending: string[] = [root];
  let visited = 0;
  while (pending.length > 0 && visited < MAX_WALK_ENTRIES) {
    const dir = pending.pop();
    if (dir === undefined) break;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      visited += 1;
      assert.ok(visited <= MAX_WALK_ENTRIES, "file walk exceeds its limit");
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile()) {
        found.push(path);
      }
    }
  }
  assert.equal(pending.length, 0, "file walk did not finish");
  return found.sort();
}

function plant(path: string, text: string, mtimeMs: number): void {
  assertGuarded(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

// The fixtures have their times on this day. The in-process runs use the fixed
// clock NOW, which is on this day. A child process uses the real clock, so its
// fixtures are moved to a day shortly before the real now: a day far from the real
// now is outside the scan horizon, and the scan would skip it.
const FIXTURE_DATE = "2026-11-03";

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// The day before the real now. Every fixture time (up to 09:12) is then in the past.
function realFixtureDate(): string {
  return utcDate(Date.now() - DAY_MS);
}

function fixtureText(name: string, date: string = FIXTURE_DATE): string {
  return readFileSync(join(FIXTURES, name), "utf8").replaceAll(`${FIXTURE_DATE}T`, `${date}T`);
}

// ---------------------------------------------------------------------------
// The sources: the fixtures, corrupt lines and over-long lines
// ---------------------------------------------------------------------------

interface World {
  readonly sb: Sandbox;
  readonly claude: string;
  readonly codex: string;
}

function makeWorld(t: TestContext): World {
  const sb = makeSandbox(t);
  return { sb, claude: sb.path("src-claude"), codex: sb.path("src-codex") };
}

// A model name or a folder name is a label that the output shows by design, when
// it has the shape of a name. So the canary goes into text that has no such shape.
const CANARY_TEXT = `${CANARY} some text`;

const CLAUDE_CORRUPT = [
  `{"type":"assistant","timestamp":"2026-11-03T10:00:00Z","message":{"id":"msg_c1","model":"${CANARY_TEXT}","usage":{"input_tokens":${CANARY}`,
  `["${CANARY}", 1, 2]`,
  `"${CANARY}"`,
  `{"type":"assistant","timestamp":"${CANARY}","requestId":"${CANARY}","cwd":"${CANARY_TEXT}","message":{"id":"${CANARY}","model":"${CANARY_TEXT}","usage":{"input_tokens":"${CANARY}","output_tokens":{"${CANARY}":1}}}}`,
  `\u0000\u0001 ${CANARY} \u001b[31m \u001b]52;c;${CANARY}\u0007`,
  "",
].join("\n");

const CODEX_CORRUPT = [
  `{"type":"session_meta","payload":{"id":"${CANARY}","cwd":5,"instructions":"${CANARY}"`,
  `{"type":"event_msg","payload":{"type":"token_count","info":"${CANARY}","rate_limits":{"limit_id":"${CANARY}","primary":{"used_percent":"${CANARY}","window_minutes":"${CANARY}","resets_at":"${CANARY}"}}}}`,
  `{"type":"turn_context","payload":{"model":"${CANARY_TEXT}","instructions":["${CANARY}"],"cwd":{"${CANARY}":1}}}`,
  `not json ${CANARY}`,
  "",
].join("\n");

// One line over the line cap, with the canary at the start, the middle and the end.
function overLongLine(type: string): string {
  const filler = "a".repeat(OVER_LONG_BYTES / 2);
  return `{"type":"${type}","note":"${CANARY}${filler}${CANARY}${filler}${CANARY}"}\n`;
}

function kimiWirePath(box: Sandbox): string {
  return join(box.home, ".kimi-code", "sessions", "wd_project_012345abcdef",
    "session_00000000-0000-0000-0000-000000000001", "agents", "main", "wire.jsonl");
}

// The Codex day folder and the fixture times are on `date`.
function plantSources(w: World, mtimeMs: number, date: string = FIXTURE_DATE): void {
  const day = join(w.codex, ...date.split("-"));
  plant(join(w.claude, "-work-proj", "sess-a.jsonl"), fixtureText("claude-basic.jsonl", date), mtimeMs);
  plant(join(w.claude, "-work-proj", "sess-proxy.jsonl"), fixtureText("claude-proxy.jsonl", date), mtimeMs);
  plant(join(w.claude, "-work-proj", "sess-open.jsonl"), fixtureText("claude-proxy-open.jsonl", date), mtimeMs);
  plant(join(w.claude, "-work-proj", "sess-corrupt.jsonl"), CLAUDE_CORRUPT, mtimeMs);
  plant(join(w.claude, "-work-proj", "sess-long.jsonl"), overLongLine("assistant"), mtimeMs);
  plant(join(day, "rollout-a-parent.jsonl"), fixtureText("codex-basic.jsonl", date), mtimeMs);
  plant(join(day, "rollout-b-child.jsonl"), fixtureText("codex-child.jsonl", date), mtimeMs);
  plant(join(day, "rollout-c-own.jsonl"), fixtureText("codex-child-own-meta.jsonl", date), mtimeMs);
  plant(join(day, "rollout-d-corrupt.jsonl"), CODEX_CORRUPT, mtimeMs);
  plant(join(day, "rollout-e-long.jsonl"), overLongLine("event_msg"), mtimeMs);
  const kimi = kimiWirePath(w.sb);
  const stamp = Date.parse(`${date}T08:00:00Z`);
  const usage = { inputOther: 500, output: 30, inputCacheRead: 0, inputCacheCreation: 0 };
  const model = `kimi-code/${CANARY}`;
  assert.equal(sanitizeModel(model), model, "the Kimi model passes general model syntax");
  const base = { type: "usage.record", agentId: "main", usageScope: "turn", time: stamp, usage, model, text: CANARY };
  plant(kimi, [base, { ...base, model: "kimi-code/k3.1-pro" }, { ...base, type: CANARY },
    { ...base, agentId: CANARY }, { ...base, usageScope: CANARY }, { ...base, time: CANARY },
    { ...base, usage: { ...usage, output: CANARY } }].map((line) => JSON.stringify(line)).join("\n") + "\n", mtimeMs);
  chmodSync(kimi, 0o600);
}

// ---------------------------------------------------------------------------
// The logs of cost
// ---------------------------------------------------------------------------

const costUuid = (n: number): string => `11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;
const COST_CLAUDE = costUuid(1);
const COST_CODEX = costUuid(2);
const COST_CHILD = costUuid(3);
const COST_OLD_CODEX = costUuid(4);
// Cost shows the last part of a folder and of a model name. The marker stands in the parts before them.
const COST_CWD = `/Users/${CANARY}/private-${CANARY}/webapp`;
const COST_MODEL = `${CANARY}/claude-sonnet-5-6`;
const COST_GPT = `${CANARY}/gpt-6.1-sol`;

const jsonLines = (rows: readonly object[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

// A reply with the marker in each field that cost reads or passes over. `key` gives it IDs of its own.
function costReply(key: string, at: string, row: object = {}, message: object = {}): object {
  return {
    type: "assistant", timestamp: at, cwd: COST_CWD, requestId: `req_${key}${CANARY}`, sessionId: CANARY, uuid: CANARY,
    parentUuid: CANARY, gitBranch: CANARY, version: CANARY, slug: CANARY, ...row,
    message: {
      id: `msg_01${key}${CANARY}`, role: CANARY, model: COST_MODEL, stop_reason: CANARY,
      content: [
        { type: "text", text: CANARY },
        { type: "tool_use", id: `toolu_${key}${CANARY}`, name: "WebFetch", input: { url: CANARY, prompt: CANARY } },
        { type: "tool_use", id: CANARY, name: CANARY, input: { [CANARY]: CANARY } },
        { type: CANARY, [CANARY]: CANARY },
      ],
      usage: { input_tokens: 10, output_tokens: 5, speed: CANARY, inference_geo: CANARY, service_tier: CANARY, cache_creation: { [CANARY]: 1 } },
      ...message,
    },
  };
}

// One good reply, and then one reply for each field that holds the marker where a value must stand.
function costClaudeLead(at: string): string {
  const rows = [
    { type: "user", timestamp: CANARY_TEXT, cwd: COST_CWD, message: { content: CANARY } },
    costReply("good", at),
    costReply("type", at, { type: CANARY }),
    costReply("apierror", at, { isApiErrorMessage: CANARY }),
    costReply("time", CANARY),
    costReply("request", at, { requestId: CANARY_TEXT }),
    costReply("id", at, {}, { id: CANARY_TEXT }),
    costReply("model", at, {}, { model: CANARY_TEXT }),
    costReply("tokens", at, {}, { usage: { input_tokens: CANARY, output_tokens: { [CANARY]: 1 } } }),
    costReply("creation", at, {}, { usage: { input_tokens: 1, output_tokens: 1, cache_creation: CANARY } }),
    costReply("fork", at, { forkedFrom: { sessionId: `fork-${CANARY}`, messageUuid: CANARY } }),
    costReply("forktext", at, { forkedFrom: { sessionId: CANARY_TEXT } }),
    costReply("asked", at, { requestSessionId: `asked-${CANARY}` }),
    costReply("askedtext", at, { requestSessionId: CANARY_TEXT }),
    costReply("relay", at, {}, { id: `${CURSOR_ROUTE_ID_PREFIX}${CANARY}` }),
    costReply("cwd", at, { cwd: { [CANARY]: 1 } }),
  ];
  return jsonLines(rows) + CLAUDE_CORRUPT + overLongLine("assistant");
}

function costCompactLog(at: string): string {
  const call = (uuid: string, parentUuid: string | null, attachment: object) =>
    ({ type: "attachment", uuid, parentUuid, timestamp: at, cwd: COST_CWD, attachment: { type: CANARY, ...attachment } });
  const came = (requestId: string) => ({ source: "compact", came: { requestId, content: CANARY, usage: { input_tokens: 10, output_tokens: 5, note: CANARY } } });
  return jsonLines([
    call(`sent-${CANARY}`, null, { source: "compact", sent: { model: COST_MODEL, system: CANARY, messages: [CANARY] } }),
    call(`came-${CANARY}`, `sent-${CANARY}`, came(`req_compact_${CANARY}`)),
    call(`bad-${CANARY}`, `came-${CANARY}`, came(CANARY_TEXT)),
    call(CANARY_TEXT, `sent-${CANARY}`, { source: CANARY, came: CANARY }),
  ]);
}

interface CostThread {
  readonly id: string;
  readonly main?: string;
  readonly version?: string;
  // The folder of the first row.
  readonly cwd?: string;
}

function costCodexLog(thread: CostThread, at: string): string {
  const { id, main = id, version = "0.160.0", cwd = COST_CWD } = thread;
  const usage = { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15, [CANARY]: CANARY };
  const record = (key: string, payload: object, time: string = at) => ({ timestamp: time, type: "token_usage_record",
    payload: { thread_id: id, response_id: `resp_${key}${id.slice(-2)}${CANARY}`, model: COST_GPT, note: CANARY, usage, ...payload } });
  const event = (payload: object) => ({ timestamp: at, type: "event_msg", payload });
  const count = (info: unknown) => event({ type: "token_count", info,
    rate_limits: { limit_id: CANARY, plan_type: CANARY, rate_limit_reached_type: CANARY, primary: { used_percent: CANARY } } });
  const records = [
    record("good", {}),
    record("thread", { thread_id: `other-${CANARY}` }),
    record("threadtext", { thread_id: CANARY_TEXT }),
    record("response", { response_id: CANARY_TEXT }),
    record("model", { model: CANARY_TEXT }),
    record("usage", { usage: { input_tokens: CANARY, output_tokens: CANARY } }),
    record("nousage", { usage: CANARY }),
    record("time", {}, CANARY),
  ];
  const rows = [
    { timestamp: at, type: "session_meta", payload: {
      id, session_id: main, parent_thread_id: main === id ? undefined : main, forked_from_id: `fork-${CANARY}`, cwd, cli_version: version,
      originator: CANARY, instructions: CANARY, model_provider: CANARY, git: { branch: CANARY, repository_url: CANARY },
    } },
    { type: "turn_context", payload: { model: COST_GPT, cwd: CANARY, effort: CANARY, summary: CANARY } },
    event({ type: "thread_settings_applied", thread_settings: { service_tier: CANARY, model: CANARY } }),
    // An old version has no usage record, so cost counts its events.
    ...(version === "0.160.0" ? records : []),
    count({ last_token_usage: usage, total_token_usage: usage, model_context_window: CANARY, [CANARY]: CANARY }),
    count({ last_token_usage: CANARY, total_token_usage: CANARY }),
    count(CANARY),
    { timestamp: at, type: "response_item", payload: { type: "message", content: CANARY } },
  ];
  return jsonLines(rows) + CODEX_CORRUPT + overLongLine("event_msg");
}

// The marker is in the folder names and file names too.
function plantCostLogs(claudeRoot: string, codexRoot: string, date: string): void {
  const at = `${date}T09:00:00Z`;
  const mtime = Date.parse(at);
  const project = join(claudeRoot, folderKey(COST_CWD));
  const session = join(project, COST_CLAUDE);
  plant(`${session}.jsonl`, costClaudeLead(at), mtime);
  plant(join(session, "subagents", `agent-${CANARY}.jsonl`), jsonLines([costReply("sub", at)]), mtime);
  plant(join(session, "subagents", "model-calls", "calls.jsonl.record"), costCompactLog(at), mtime);
  plant(join(session, "subagents", `notes-${CANARY}.txt`), CANARY, mtime);
  plant(join(project, `${CANARY}.jsonl`), CANARY, mtime);
  plant(join(claudeRoot, `-other-${CANARY}`, `${CANARY}.jsonl`), CANARY, mtime);
  const day = join(codexRoot, ...date.split("-"));
  const rollout = (thread: CostThread) =>
    plant(join(day, `rollout-${CANARY}-${thread.id}.jsonl`), costCodexLog(thread, at), mtime);
  rollout({ id: COST_CODEX });
  rollout({ id: COST_CHILD, main: COST_CODEX });
  rollout({ id: COST_OLD_CODEX, version: "0.100.0" });
  plant(join(day, `rollout-${date}T09-00-00-${CANARY}.jsonl`), CANARY, mtime);
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

interface Step {
  readonly name: string;
  readonly args: readonly string[];
  readonly stdin: string;
}

function syncBody(date: string): string {
  return JSON.stringify({
    windows: [
      { label: "T-DONE", start: `${date}T07:00:00Z`, end: `${date}T09:00:00Z`, match: { folders: ["/work/alpha"] }, tags: { type: "feature" } },
      { label: "T-OPEN", start: `${date}T07:30:00Z`, match: { folders: ["/work/beta"] }, tags: { type: "bug" } },
    ],
    open: [{ key: "I-1", tags: { type: "feature" } }],
  });
}
const ESTIMATE_BODY = JSON.stringify({ items: [{ key: "I-1", tags: { type: "feature" } }, { key: "I-2", tags: {} }] });

// The logs of cost stand in their own folders, so the counts of collect do not change.
function costSteps(w: World, date: string, format: "json" | "text"): readonly Step[] {
  const roots = [w.sb.path("cost-logs", "claude"), w.sb.path("cost-logs", "codex")] as const;
  plantCostLogs(...roots, date);
  const flags = ["--claude-root", roots[0], "--codex-root", roots[1], "--format", format];
  return ([
    ["cost", COST_CLAUDE], ["usage", COST_CLAUDE], ["cost", COST_CODEX], ["usage", COST_OLD_CODEX],
  ] as const).map(([command, id], index) => ({ name: `${command} session ${index} ${format}`, args: [command, id, ...flags], stdin: "" }));
}

// The commands that print the JSON envelope. The task windows are on `date`.
function jsonSteps(w: World, date: string = FIXTURE_DATE): readonly Step[] {
  const roots = ["--claude-root", w.claude, "--codex-root", w.codex];
  return [
    { name: "collect", args: ["collect", ...roots], stdin: "" },
    { name: "status", args: ["status"], stdin: "" },
    { name: "usage", args: ["usage"], stdin: "" },
    { name: "tasks sync", args: ["tasks", "sync"], stdin: syncBody(date) },
    { name: "collect (tasks known)", args: ["collect", ...roots], stdin: "" },
    { name: "tasks", args: ["tasks"], stdin: "" },
    { name: "estimate", args: ["estimate"], stdin: ESTIMATE_BODY },
    { name: "doctor", args: ["doctor", ...roots], stdin: "" },
    ...costSteps(w, date, "json"),
  ];
}

// A statusline JSON with the canary in every field that is not a rate limit.
function statuslineJson(withCanary: boolean): string {
  const mark = withCanary ? CANARY : "plain";
  const now = Date.now();
  return JSON.stringify({
    session_id: `sess-${mark}`,
    transcript_path: `/home/${mark}/t.jsonl`,
    cwd: `/work/${mark}`,
    model: { id: `m-${mark}`, display_name: `Model ${mark}` },
    workspace: { current_dir: `/w/${mark}`, project_dir: `/p/${mark}` },
    version: `1.${mark}`,
    cost: { total_cost_usd: 1.25, note: mark },
    rate_limits: {
      plan_label: mark,
      five_hour: { used_percentage: 12.5, resets_at: Math.round((now + 2 * HOUR_MS) / 1000), note: mark },
      seven_day: { used_percentage: 40, resets_at: Math.round((now + 3 * DAY_MS) / 1000), note: mark },
    },
  });
}

interface Output {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runChild(args: readonly string[], env: NodeJS.ProcessEnv, input: string, preloads: readonly string[] = []): Output {
  const child = runGuardedBin(args, env, input, preloads);
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return { code: child.status, stdout: child.stdout, stderr: child.stderr };
}

async function runHere(w: World, step: Step, deps = DEPS, env = w.sb.env, cwd?: string): Promise<Output> {
  const out: string[] = [];
  const errs: string[] = [];
  const io: CliIo = {
    stdin: Readable.from(step.stdin === "" ? [] : [Buffer.from(step.stdin, "utf8")]),
    stdout: { write: (text) => out.push(text) },
    stderr: { write: (text) => errs.push(text) },
    env,
    platform: "linux",
    homeDir: w.sb.home,
    deps,
    zone: UTC,
    budget: DEFAULT_BUDGET,
    ...(cwd === undefined ? {} : { cwd: () => cwd }),
  };
  const code = await runCli(step.args, io);
  return { code, stdout: out.join(""), stderr: errs.join("") };
}

function jsonObject(text: string): Record<string, unknown> {
  const parsed = parseJson(text);
  const row = parsed.ok ? asRow(parsed.value) : null;
  assert.ok(row !== null, "expected a JSON object");
  return row;
}

function countersOf(collectStdout: string): Record<string, unknown> {
  const counters = asRow(asRow(jsonObject(collectStdout).data)?.counters);
  assert.ok(counters !== null, "collect reports counters");
  return counters;
}

// Without these counts, a clean output would prove nothing: the sources, the
// corrupt lines and the over-long lines must have been read.
function assertBadLinesWereRead(collectStdout: string): void {
  const counters = countersOf(collectStdout);
  assert.equal(asRow(counters.skipped)?.cursor_route, 2, "the open proxy fixture was read");
  for (const key of ["counted", "bad_json", "not_object", "skipped_long"]) {
    const count = counters[key];
    assert.ok(typeof count === "number" && count > 0, `collect reports ${key} above zero`);
  }
}

function assertCleanText(text: string, where: string): void {
  assert.doesNotMatch(text, /fake-agy-canary|fake-grok-canary|canary-7f3e|conversation_id/i, `${where}: unexpected reply text`);
}

function assertNoCanaryStored(step: string, dataDir: string): void {
  for (const file of filesUnder(dataDir)) {
    const name = relative(dataDir, file);
    assertCleanText(name, `${step}: file name`);
    assertCleanText(readFileSync(file, "utf8"), `${step}: ${name}`);
  }
}

function assertKimiRows(stdout: string): void {
  const models = asRow(jsonObject(stdout).data)?.models;
  assert.ok(Array.isArray(models));
  const rows = models.flatMap((value: unknown) => {
    const row = asRow(value);
    const tokens = asRow(asRow(row?.routes)?.kimi)?.week;
    return typeof tokens === "number" && tokens > 0 ? [{ model: row?.name, tokens }] : [];
  });
  assert.deepEqual(rows.map(({ tokens }) => tokens), [530, 530]);
  assert.equal(rows.find(({ model }) => model === "other")?.tokens, 530);
}

// ---------------------------------------------------------------------------
// TP-10
// ---------------------------------------------------------------------------

const FIXTURE_NAMES = [
  "claude-basic.jsonl",
  "claude-proxy.jsonl",
  "claude-proxy-open.jsonl",
  "codex-basic.jsonl",
  "codex-child.jsonl",
  "codex-child-own-meta.jsonl",
  "cursor-same-run.jsonl",
] as const;

test("TP-10: the fixtures carry the canary in their text fields", () => {
  for (const name of FIXTURE_NAMES) {
    const lines = fixtureText(name).split("\n").filter((line) => line !== "");
    assert.ok(lines.some((line) => line.includes(CANARY)), name);
  }
});

test("TP-10: the JSON commands print and store no canary, and the bad lines were really read and counted", async (t) => {
  const w = makeWorld(t);
  plantSources(w, NOW - HOUR_MS);
  const dataDir = w.sb.dataDir;
  for (const step of jsonSteps(w)) {
    const run = await runHere(w, step);
    assert.equal(run.code, 0, `${step.name}: ${run.stdout.slice(0, 200)}`);
    assertCleanText(run.stdout, `${step.name}: stdout`);
    assert.equal(run.stdout.split("\n").length, 2, `${step.name}: one line of JSON`);
    assert.equal(run.stderr, "", `${step.name}: stderr`);
    assertNoCanaryStored(step.name, dataDir);
    if (step.name === "collect") {
      assertBadLinesWereRead(run.stdout);
    }
    if (step.name === "status" || step.name === "usage") assertKimiRows(run.stdout);
  }
  assert.ok(filesUnder(dataDir).length >= 3, "the data folder holds files");
});

const DEVIN_PORT = "48731";

// A model name with the shape of a name shows by design, so the names here have a space.
const DEVIN_RECORD = {
  v: 1, ts: `${FIXTURE_DATE}T09:00:00.000Z`, day: FIXTURE_DATE, runId: `run-${CANARY}`, model: CANARY_TEXT, resolvedModel: CANARY_TEXT,
  inputTokens: 11, outputTokens: 7, source: "acp", countScope: "prompt", outcome: "end_turn",
  cwd: `/work/${CANARY}`, prompt: CANARY_TEXT, port: Number(DEVIN_PORT), [CANARY]: { note: CANARY_TEXT },
};

// Text of each kind in each place that a record can hold it. The last line has no newline.
function devinCanaryLines(): string {
  const good = DEVIN_RECORD;
  const rows = [
    good,
    { ...good, runId: `limit-${CANARY}`, outcome: "quota", limitBasis: "reported", retryAfterSeconds: 60, message: CANARY_TEXT },
    { ...good, runId: CANARY_TEXT, countScope: CANARY_TEXT },
    { ...good, runId: `tokens-${CANARY}`, inputTokens: CANARY },
    { ...good, runId: `limit-text-${CANARY}`, outcome: "quota", limitBasis: CANARY, retryAfterSeconds: CANARY },
    { ...good, outcome: CANARY_TEXT },
    { ...good, ts: CANARY_TEXT },
    { ...good, runId: `old-${CANARY}`, ts: "2026-09-10T09:00:00.000Z", day: "2026-09-10" },
    { ...good, runId: undefined },
    { ...good, runId: `estimate-${CANARY}`, source: "estimate", countScope: undefined },
    { ...good, runId: `long-${CANARY}`, prompt: CANARY_TEXT.repeat(KIB) },
  ];
  // The reader parses only lines that hold "outcome".
  return [...rows.map((row) => JSON.stringify(row)), `"outcome" ${CANARY}`, `["outcome","${CANARY}"]`,
    JSON.stringify({ ...good, runId: `open-${CANARY}` })].join("\n");
}

test("TP-28: no text, run ID, port or path of a Devin record is stored or printed", async (t) => {
  const w = makeWorld(t);
  for (const root of [w.claude, w.codex]) mkdirSync(assertGuarded(root), { recursive: true });
  const cache = w.sb.env.XDG_CACHE_HOME;
  assert.ok(cache !== undefined);
  const devin = join(cache, "subswitch", "devin-usage");
  const file = join(devin, DEVIN_PORT, "devin-usage.jsonl");
  const plantDevin = (path: string, text: string): void => {
    mkdirSync(dirname(assertGuarded(path)), { recursive: true, mode: 0o700 });
    plant(path, text, NOW - HOUR_MS);
    chmodSync(path, 0o600);
  };
  const oneLine = (runId: string): string => `${JSON.stringify({ ...DEVIN_RECORD, runId })}\n`;
  plantDevin(file, devinCanaryLines());
  plantDevin(join(devin, DEVIN_PORT, "devin-usage.1.jsonl"), oneLine(`rotated-${CANARY}`));
  plantDevin(join(devin, CANARY, "devin-usage.jsonl"), oneLine(`folder-${CANARY}`));
  plant(join(w.claude, "-work-proj", "sess-devin.jsonl"), `${JSON.stringify({
    type: "assistant", timestamp: DEVIN_RECORD.ts, cwd: `/work/${CANARY}`, requestId: `req_${CANARY}`,
    message: { id: `msg_devin_${CANARY}`, model: CANARY_TEXT, content: CANARY_TEXT, usage: { input_tokens: 11, output_tokens: 7 } },
  })}\n`, NOW - HOUR_MS);
  const assertNoDevinDetail = (text: string, where: string): void => {
    assertCleanText(text, where);
    assert.doesNotMatch(text, new RegExp(`\\b${DEVIN_PORT}\\b|devin-usage`), `${where}: port or file name`);
    assert.equal(text.includes(cache), false, `${where}: path`);
  };
  const assertCleanRun = (name: string, run: Output, code: number): void => {
    assert.equal(run.code, code, `${name}: ${run.stdout.slice(0, 200)}`);
    assertNoDevinDetail(run.stdout, `${name}: stdout`);
    assert.equal(run.stderr, "", `${name}: stderr`);
    for (const stored of filesUnder(w.sb.dataDir)) {
      const storedName = relative(w.sb.dataDir, stored);
      assertNoDevinDetail(storedName, `${name}: file name`);
      assertNoDevinDetail(readFileSync(stored, "utf8"), `${name}: ${storedName}`);
    }
  };
  const steps = [
    ...jsonSteps(w),
    { name: "sessions", args: ["sessions"], stdin: "" },
    { name: "sessions table", args: ["sessions", "--format", "table"], stdin: "" },
    ...costSteps(w, FIXTURE_DATE, "text"),
  ];
  for (const step of steps) {
    const run = await runHere(w, step);
    assertCleanRun(step.name, run, 0);
    if (step.name === "collect") {
      const counters = countersOf(run.stdout);
      // Nothing of the folder is read: only the copy in the transcript is skipped.
      assert.deepEqual([counters.skipped, counters.counted, asRow(counters.roots)?.devin], [{ devin_route: 1 }, 0, undefined]);
    }
    if (step.name === "status") assert.doesNotMatch(run.stdout, /devin/i);
  }
  assertCleanRun("statusline", runChild(["statusline"], w.sb.env, statuslineJson(false), [clockAt(NOW)]), 0);
  assertNoDevinDetail(JSON.stringify(readHud(BIN, () => ok(null), { env: w.sb.env, deps: DEPS })), "hud");
});

function plantMadeSessions(w: World, repo: string): string {
  const cwd = join(repo, "src");
  const remote = `https://${CANARY}@example.invalid/sample.git`;
  mkdirSync(assertGuarded(cwd), { recursive: true });
  plant(join(repo, ".git", "config"), `[remote "origin"]\n\turl = ${remote}\n`, NOW);

  const project = join(w.claude, "project");
  const claudeRow = (id: string, minute: string, isSidechain: boolean) => JSON.stringify({
    type: "assistant", timestamp: `${FIXTURE_DATE}T07:${minute}:00Z`, cwd, isSidechain,
    sessionId: `${CANARY}-${id}`, gitBranch: `branch-${CANARY}`, requestId: `req-${id}`,
    message: { id: `msg-${id}`, model: "claude-sonnet-5-5", usage: { input_tokens: 1000, output_tokens: 10 } },
  }) + "\n";
  const session = join(project, `session-${CANARY}`);
  plant(`${session}.jsonl`, claudeRow("parent", "50", false), NOW - HOUR_MS);
  plant(join(session, "subagents", "agent-sample.jsonl"), claudeRow("child", "51", true), NOW - HOUR_MS);

  const [meta, ...rows] = fixtureText("codex-basic.jsonl").replaceAll('"/work/alpha"', JSON.stringify(cwd)).split("\n");
  assert.ok(meta !== undefined);
  const row = jsonObject(meta);
  const payload = { ...asRow(row.payload), id: `codex-${CANARY}`,
    git: { commit_hash: CANARY, branch: CANARY, repository_url: remote } };
  plant(join(w.codex, ...FIXTURE_DATE.split("-"), "rollout-sample.jsonl"),
    [JSON.stringify({ ...row, payload }), ...rows].join("\n"), NOW - HOUR_MS);
  return cwd;
}

test("made tasks keep only the sanitized repo name from session folders in task files and output", async (t) => {
  const sb = makeSandbox(t);
  const w = { sb, claude: sb.path("home", ".claude", "projects"), codex: sb.path("home", ".codex", "sessions") };
  const rawRepo = "Sample Répo";
  const repo = "Sample-R-po";
  const cwd = plantMadeSessions(w, sb.path("home", CANARY, rawRepo));
  const tags = { made: "1", repo };
  const label = `made:${repo}:${Date.parse(`${FIXTURE_DATE}T07:50:00Z`).toString(36)}`;
  const read = (file: string) => readFileSync(sb.path("data", file), "utf8");
  function clean(text: string, where: string): void {
    assertCleanText(text, where);
    // The sanitized repo name is the only folder name that may appear here.
    assert.equal(text.includes(rawRepo), false, `${where}: raw repo name`);
  }

  async function check(step: Step): Promise<Output> {
    const out = await runHere(w, step);
    assert.equal(out.code, 0, step.name);
    clean(out.stdout, `${step.name}: stdout`);
    clean(out.stderr, `${step.name}: stderr`);
    return out;
  }
  const collect: Step = { name: "collect", args: ["collect", "--claude-root", w.claude, "--codex-root", w.codex], stdin: "" };
  const first = await check(collect);
  assert.partialDeepStrictEqual(countersOf(first.stdout), { made_new: 2, repo_found: 2, tasks_frozen: 2 });
  for (const name of ["status", "usage", "tasks"]) {
    const { stdout } = await check({ name, args: [name], stdin: "" });
    const tasks = asRow(jsonObject(stdout).data)?.tasks;
    assert.ok(Array.isArray(tasks));
    assert.deepEqual(asRow(tasks.find((task: unknown) => asRow(task)?.label === label))?.tags, tags, name);
  }
  const history = read("tasks.jsonl").trimEnd().split("\n").map(jsonObject);
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((row) => row.tags), [tags, tags]);
  assert.equal(history[0]?.label, label);
  const made = jsonObject(read("made-tasks.json")).records;
  assert.ok(Array.isArray(made));
  assert.deepEqual(made.map((record: unknown) => asRow(record)?.repo), [repo, repo]);
  const firstAt = Date.parse(`${FIXTURE_DATE}T07:50:00Z`);
  const lastAt = Date.parse(`${FIXTURE_DATE}T07:51:00Z`);
  assert.equal(asRow(made[0])?.last, lastAt, "the subagent row reached the parent span");
  assert.deepEqual(asRow(made[0])?.folders, [[fileKeyOf(folderKey(cwd)), firstAt, lastAt]]);
  for (const name of ["tasks.jsonl", "status.json"]) assert.doesNotMatch(read(name), /"folderTimes"/);
  for (const name of ["tasks.jsonl", "made-tasks.json", "status.json"]) clean(read(name), name);

  // Buckets and the Codex ledger keep folder keys by design. These files are not task records.
  const key = folderKey(cwd);
  assert.ok(key.includes(CANARY), "the cwd marker fits in the key");
  for (const name of ["buckets-2026-11.json", LEDGER_FILE]) assert.ok(read(name).includes(key), name);

  for (const step of [
    { name: "sessions", args: ["sessions"], stdin: "" },
    { name: "sessions table", args: ["sessions", "--format", "table"], stdin: "" },
    { name: "config", args: ["config"], stdin: "" },
    { name: "tasks sync", args: ["tasks", "sync"], stdin: syncBody(FIXTURE_DATE) },
    { name: "tasks sync-source", args: ["tasks", "sync-source", "sample"], stdin: "{}" },
    { ...collect, name: "collect after sync" },
    { name: "estimate", args: ["estimate"], stdin: ESTIMATE_BODY },
    { name: "doctor", args: ["doctor", ...collect.args.slice(1)], stdin: "" },
    ...costSteps(w, FIXTURE_DATE, "text"),
  ]) await check(step);
  for (const name of ["estimates-2026-11.jsonl", "provider-estimates-2026-11.jsonl"]) {
    const text = read(name);
    assert.ok(text.includes('"key":"I-1"'), `${name}: estimate was logged`);
    clean(text, name);
  }
  for (const name of ["tasks.jsonl", "made-tasks.json", "status.json"]) clean(read(name), name);
  assert.doesNotMatch(read("windows.json"), /"folderTimes"/);

  for (const name of ["record", "statusline"]) {
    const out = runChild([name], sb.env, statuslineJson(false), [clockAt(NOW)]);
    assert.equal(out.code, 0, name);
    clean(out.stdout, `${name}: stdout`);
    clean(out.stderr, `${name}: stderr`);
  }
  clean(JSON.stringify(readHud(BIN, () => ok(null), { env: sb.env, deps: DEPS })), "hud");
});

function seedFullHistory(w: World, tags: Readonly<Record<string, string>>, firstExtra: Record<string, unknown> = {}): void {
  const lines = Array.from({ length: TASK_HISTORY_MAX }, (_, i) => {
    const start = NOW - DAY_MS + i;
    return JSON.stringify({ version: 2, label: `history-${i}`, tags, start, end: start + 1000, shared: false,
      claude: [1, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0], ...(i === 0 ? firstExtra : {}) });
  });
  plant(w.sb.path("data", TASK_HISTORY_FILE), `${lines.join("\n")}\n`, NOW);
}

async function collectHistory(w: World): Promise<Output> {
  const out = await runHere(w, { name: "collect", args: ["collect", "--claude-root", w.claude, "--codex-root", w.codex], stdin: "" });
  assert.equal(out.code, 0, "collect succeeds");
  return out;
}

async function collectAfterSync(w: World): Promise<Output> {
  const sync = await runHere(w, { name: "tasks sync", args: ["tasks", "sync"], stdin: syncBody(FIXTURE_DATE) });
  assert.equal(sync.code, 0, "sync provides a task to freeze");
  return collectHistory(w);
}

function assertTextAbsent(text: string, marker: string, where: string): void {
  assert.ok(!text.includes(marker), `${where}: unexpected text`);
}

function assertTextAbsentFromFiles(dataDir: string, marker: string): void {
  for (const file of filesUnder(dataDir)) {
    const name = relative(dataDir, file);
    assertTextAbsent(name, marker, "file name");
    assertTextAbsent(readFileSync(file, "utf8"), marker, name);
  }
}

test("archive rotation does not copy an unknown field or its path", async (t) => {
  const w = makeWorld(t);
  const path = `/work/${CANARY}/old-task`;
  seedFullHistory(w, {}, { oldPath: path });
  assert.ok(readFileSync(w.sb.path("data", TASK_HISTORY_FILE), "utf8").includes(path), "the old line holds the path");

  const out = await collectAfterSync(w);
  const archive = readFileSync(w.sb.path("data", TASK_ARCHIVE_FILE), "utf8");
  assert.equal(jsonObject(archive.split("\n", 1)[0] ?? "").label, "history-0", "the old task moved to the archive");
  for (const marker of ["oldPath", CANARY]) {
    assertTextAbsent(out.stdout, marker, "collect stdout");
    assertTextAbsent(out.stderr, marker, "collect stderr");
    assertTextAbsentFromFiles(w.sb.dataDir, marker);
  }
});

test("the docs steps remove an old repo name from both task files after rotation", async (t) => {
  const w = makeWorld(t);
  const repo = "old.repo";
  seedFullHistory(w, { repo });
  const before = await collectAfterSync(w);
  assert.equal(countersOf(before.stdout).tasks_total, TASK_HISTORY_MAX + 1);
  for (const name of [TASK_HISTORY_FILE, TASK_ARCHIVE_FILE]) {
    assert.ok(readFileSync(w.sb.path("data", name), "utf8").includes(repo), `${name}: fixture has the old name`);
  }

  const off = await runHere(w, { name: "repo tags off", args: ["config", "repo_tags", "off"], stdin: "" });
  assert.equal(off.code, 0);
  const page = readFileSync(join(REPO, "docs", "data.md"), "utf8");
  const step = page.match(/^Move .+ out of the data folder\.$/m)?.[0];
  assert.ok(step !== undefined, "docs/data.md has a file removal step");
  const names = new Set(Array.from(step.matchAll(/`([^`]+)`/g), ([, name]) => name));
  const backup = w.sb.path("backup");
  mkdirSync(backup);
  for (const name of readdirSync(w.sb.dataDir)) {
    const pattern = name.replace(/\d{4}-\d{2}(?=\.jsonl$)/, "YYYY-MM");
    if (names.has(name) || names.has(pattern)) renameSync(w.sb.path("data", name), join(backup, name));
  }
  assertTextAbsentFromFiles(w.sb.dataDir, repo);

  const out = await collectHistory(w);
  assert.equal(countersOf(out.stdout).tasks_total, 1, "collect rebuilds a history without the old tasks");
  assertTextAbsent(out.stdout, repo, "collect stdout");
  assertTextAbsent(out.stderr, repo, "collect stderr");
  assertTextAbsentFromFiles(w.sb.dataDir, repo);
});

test("proxy collection and parser re-read keep reply text out of output and the store", async (t) => {
  const w = makeWorld(t);
  const { dataDir } = w.sb;
  plant(join(w.claude, "-work-proj", "sess-proxy.jsonl"), fixtureText("claude-proxy.jsonl"), NOW - HOUR_MS);
  const step = { name: "collect", args: ["collect", "--claude-root", w.claude, "--codex-root", w.codex], stdin: "" };
  async function collectWithoutText(phase: string): Promise<Record<string, unknown>> {
    const run = await runHere(w, step);
    assert.equal(run.code, 0, phase);
    assert.equal(run.stdout.includes(CANARY), false, phase);
    assert.doesNotMatch(run.stdout, /resp_|\|(?:codex|proxy)/, phase);
    assert.equal(run.stderr, "", phase);
    assertNoCanaryStored(phase, dataDir);
    const snapshot = readFileSync(join(dataDir, "status.json"), "utf8");
    assert.doesNotMatch(snapshot, /resp_|\|(?:codex|proxy)/, phase);
    assert.deepEqual(asRow(jsonObject(snapshot).data)?.codex_raw, {
      today: 225, week: 225, month: 225, utc_days: { [FIXTURE_DATE]: 225 },
    });
    return countersOf(run.stdout);
  }

  assert.equal((await collectWithoutText("first collect")).counted, 3);
  const path = join(dataDir, LEDGER_FILE);
  const ledger = jsonObject(readFileSync(path, "utf8"));
  const files = asRow(ledger.files);
  assert.ok(files !== null);
  const [[key, value] = []] = Object.entries(files);
  const entry = asRow(value);
  assert.ok(key !== undefined && entry !== null);
  assert.equal(entry.rev, 3);
  writeFileSync(path, JSON.stringify({ ...ledger, files: { [key]: { ...entry, rev: 1 } } }));

  const replay = await collectWithoutText("re-read");
  assert.equal(replay.counted, 0);
  assert.ok(typeof replay.repeats === "number" && replay.repeats > 0, "the proxy file was read again");
  assert.equal((await collectWithoutText("next collect")).repeats, 0);
});

test("TP-10: in child processes, no command prints a canary to stdout or stderr or stores one, record and statusline included", (t) => {
  const w = makeWorld(t);
  // The children use the real clock, so the sources are planted shortly before the real now.
  const date = realFixtureDate();
  plantSources(w, Date.now() - HOUR_MS, date);
  const dataDir = w.sb.dataDir;
  const env = w.sb.env;

  for (const step of jsonSteps(w, date)) {
    const run = runChild(step.args, env, step.stdin);
    assert.equal(run.code, 0, `${step.name}: ${run.stdout.slice(0, 200)}`);
    assertCleanText(run.stdout, `${step.name}: stdout`);
    assert.equal(run.stderr, "", `${step.name}: stderr`);
    assertNoCanaryStored(step.name, dataDir);
    if (step.name === "collect") assertBadLinesWereRead(run.stdout);
  }

  // record: with a clean input, its output is that input and nothing else.
  const clean = statuslineJson(false);
  const plain = runChild(["record"], env, clean);
  assert.equal(plain.code, 0);
  assert.equal(plain.stdout, clean);
  assert.equal(plain.stderr, "");
  assertNoCanaryStored("record (clean input)", dataDir);

  // record: the canary of the input is on stdout only as the copy of the input.
  const marked = statuslineJson(true);
  const copy = runChild(["record"], env, marked);
  assert.equal(copy.code, 0);
  assert.equal(copy.stdout, marked);
  assert.equal(copy.stderr, "");
  assertNoCanaryStored("record (canary input)", dataDir);

  // statusline: the line holds numbers and fixed words only.
  const line = runChild(["statusline"], env, marked);
  assert.equal(line.code, 0);
  assert.match(line.stdout, /^Claude wk 40% /);
  assert.equal(line.stdout.includes(CANARY), false, "statusline: stdout");
  assert.equal(line.stderr, "");
  assertNoCanaryStored("statusline", dataDir);

  // The commands after record and statusline.
  for (const name of ["status", "usage", "doctor"]) {
    const args = name === "doctor" ? [name, "--claude-root", w.claude, "--codex-root", w.codex] : [name];
    const run = runChild(args, env, "");
    assert.equal(run.code, 0, name);
    assert.equal(run.stdout.includes(CANARY), false, `${name}: stdout`);
    assert.equal(run.stderr, "", `${name}: stderr`);
  }
  assert.deepEqual(filesUnder(w.sb.home), [kimiWirePath(w.sb)], "nothing is written under the sandbox home");
});

const SESSION_UUID = "00000000-0000-0000-0000-000000000007";
const SESSION_MODELS = [`claude-${CANARY}`, `codex-${CANARY}`, `kimi-code/${CANARY}`] as const;

function markSessionName(t: TestContext, path: string, name: string, control: "ESC" | "CR"): void {
  try {
    renameSync(path, join(dirname(path), name));
  } catch (error: unknown) {
    const code = asRow(error)?.code;
    assert.ok(code === "EINVAL" || code === "ENOENT", `Unexpected ${control} file name error: ${code}`);
    t.diagnostic(`The file system refused ${control} in a session file name (${code}).`);
  }
}

function plantSessions(t: TestContext, box: Sandbox, control: "ESC" | "CR"): void {
  const at = NOW - 60_000;
  const [claude, codex, kimi] = SESSION_MODELS;
  for (const model of SESSION_MODELS) assert.equal(sanitizeModel(model), model);
  const write = (path: string, row: object) => plant(path, `${JSON.stringify(row)}\n`, at);
  const fields = { cwd: `/${CANARY}/project`, hostname: `${CANARY}.example`, text: "\0\x1b[31m\x1b]52;c;not-output\x07\r" };

  const transcript = box.path("home", ".claude", "projects", CANARY, `${SESSION_UUID}.jsonl`);
  write(transcript, { ...fields, type: "assistant", message: { model: claude, usage: { input_tokens: 60 } } });
  if (control === "CR") markSessionName(t, transcript, `${SESSION_UUID}-${CANARY}\r.jsonl`, control);

  const rollout = box.path("home", ".codex", "sessions", ...utcDate(at).split("-"), `rollout-${CANARY}-${SESSION_UUID}.jsonl`);
  write(rollout, { ...fields, type: "event_msg", payload: { type: "token_count", info: {
    model: codex, last_token_usage: { total_tokens: 80 }, model_context_window: 100,
  } } });
  if (control === "ESC") markSessionName(t, rollout, basename(rollout).replace("rollout-", "rollout-\x1b"), control);

  const wire = box.path("home", ".kimi-code", "sessions", `wd_${CANARY}_012345abcdef`,
    `session_${SESSION_UUID}`, "agents", "main", "wire.jsonl");
  write(wire, { ...fields, type: "usage.record", agentId: "main", usageScope: "turn", time: at, model: kimi,
    usage: { inputOther: 90, inputCacheRead: 0, inputCacheCreation: 0, output: 10 },
  });
  chmodSync(wire, 0o600);
}

function assertSessionRows(text: string, format: "json" | "table"): void {
  if (format === "json") {
    const reply = jsonObject(text);
    const rows = asRow(reply.data)?.sessions;
    assert.equal(reply.ok, true);
    assert.ok(Array.isArray(rows));
    assert.deepEqual(rows.map((row: unknown) => [asRow(row)?.provider, asRow(row)?.tokens]),
      [["claude", 60], ["codex", 80], ["kimi", 90]]);
  } else {
    const rows = text.split("\n").filter((line) => /^(?:Claude|Codex|Kimi) +/.test(line));
    assert.deepEqual(rows.map((line) => {
      const [provider, , , tokens] = line.split(/ +/);
      return [provider, tokens];
    }), [["Claude", "60"], ["Codex", "80"], ["Kimi", "90"]]);
  }
}

for (const control of ["ESC", "CR"] as const) {
  test(`sessions (TP-26, TP-28, TP-29, TP-34, TP-35): guard both output modes with ${control} in a file name`, (t) => {
    const box = makeSandbox(t);
    plantSessions(t, box, control);
    const snapshot = () => filesUnder(box.home).map((file) => [file, readFileSync(file)] as const);
    const before = snapshot();
    const env = { ...box.env, PATH: box.path("bin") };
    assert.equal(existsSync(box.dataDir), false);

    for (const format of ["json", "table"] as const) {
      const flags = format === "json" ? [] : ["--format", format];
      const { result: run, starts } = observeStarts(box, `sessions-${format}`, (preload) =>
        runChild(["sessions", ...flags], env, "", [preload, clockAt(NOW)]));
      assert.equal(run.code, 0, format);
      assertSessionRows(run.stdout, format);
      assert.equal(run.stderr, "", format);
      for (const [stream, text] of [["stdout", run.stdout], ["stderr", run.stderr]] as const) {
        assertCleanText(text, `${format}: ${stream}`);
        assert.equal(text.includes(SESSION_UUID), false, `${format}: ${stream} has a raw ID`);
        assert.doesNotMatch(text, /not-output/, `${format}: ${stream}`);
      }
      if (format === "table") assert.match(run.stdout, /^[\x20-\x7e\n]+\n$/);
      assert.deepEqual(starts, [], format);
      assert.deepEqual(snapshot(), before, format);
      assert.equal(existsSync(box.dataDir), false, format);
    }
  });
}

const SIX_MINUTES = 360_000;
const BUCKET = { id: AGY_CANARY, name: AGY_CANARY, window: "weekly", remaining_fraction: 0.75,
  reset_time: new Date(NOW + DAY_MS).toISOString().replace(".000Z", "Z") };
const AGY_SUCCESS = { ...AGY_CANARY_REPLY, status: "SUCCESS", duration_seconds: AGY_CANARY, command: { name: "usage", data: {
  description: AGY_CANARY, groups: [{ name: AGY_CANARY, description: AGY_CANARY, buckets: [BUCKET] }],
} } };

function clockAt(at: number): string {
  return `--import=data:text/javascript,${encodeURIComponent(`Date.now = () => ${at};`)}`;
}

for (const inChild of [false, true]) {
  for (const [label, reply, exitCode, expected] of [
    ["unrecognized text", AGY_CANARY_REPLY, 0, "shape"],
    ["token use", { ...AGY_SUCCESS, usage: { ...AGY_SUCCESS.usage, output_tokens: 1 } }, 0, "shape"],
    ["agent turn", { ...AGY_SUCCESS, num_turns: 1 }, 0, "shape"],
    ["process error", AGY_SUCCESS, 1, "error"],
  ] as const) {
    test(`TP-58: ${label} never exposes agy reply text (${inChild ? "child" : "in process"})`,
      { skip: process.platform === "win32" }, async (t) => {
        const w = makeWorld(t);
        const { sb: box } = w;
        const env = { ...box.env, PATH: box.path("bin") };
        const replies = box.path("agy-replies.json");
        writeFakeAgy(env.PATH, "reply", "parent");
        const step = async (args: readonly string[], at: number): Promise<Output> =>
          inChild ? runChild(args, env, "", [clockAt(at)])
            : runHere(w, { name: args.join(" "), args, stdin: "" }, { ...DEPS, nowMs: () => at }, env);
        assert.equal((await step(["collect", "--claude-root", w.claude, "--codex-root", w.codex], NOW)).code, 0);
        assert.ok(writeAppServerSetting(box.dataDir, "off").ok);
        assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on").ok);
        const log = readProviderEstimateLog(box.dataDir, NOW, DEPS);
        assert.equal(appendProviderEstimateLines(box.dataDir, [{ at: NOW, key: "I-1", subscription: "gemini",
          unit: "pct", basis: "pct_delta", low: 1, typical: 2, high: 3 }], log, DEPS).appended, 1);

        for (const [at, body, code, outcome] of [
          [NOW, AGY_SUCCESS, 0, "ok"], [NOW + SIX_MINUTES, reply, exitCode, expected],
        ] as const) {
          const deps = { ...DEPS, nowMs: () => at };
          plant(replies, JSON.stringify({ version: `agy 1.5.22 ${AGY_CANARY}\n`, usage: JSON.stringify(body),
            stderr: AGY_CANARY, exitCode: code }), at);
          if (inChild) {
            const out = await step(["refresh"], at);
            assert.deepEqual(out, { code: 0, stdout: "", stderr: "" });
          } else {
            assert.ok((await refresh(box.dataDir, { homeDir: box.home, env }, deps)).ok);
          }
          const state = readLimitsState(box.dataDir, deps);
          assert.ok(state.ok);
          assert.equal(state.value.gemini?.outcome, outcome);
          const current = jsonObject(readFileSync(box.path("data", "provider-limits.json"), "utf8"));
          assert.equal(asRow(asRow(current.providers)?.gemini)?.good_at, NOW);
          for (const name of ["status", "usage", "doctor"]) {
            const out = await step([name], at);
            assert.equal(out.code, 0, name);
            assertCleanText(out.stdout + out.stderr, name);
          }
          const hud = readHud(BIN, () => ok(null), { env, deps });
          assert.equal(hud.providers.find(({ id }) => id === "gemini")?.state, outcome === "ok" ? "known" : "unknown");
          assertCleanText(JSON.stringify(hud), "hud");
          const line = runChild(["statusline"], env, "", [clockAt(at)]);
          assert.equal(line.code, 0);
          assertCleanText(line.stdout + line.stderr, "statusline");
          assertNoCanaryStored(label, box.dataDir);
        }
        for (const file of ["agy-version.json", "config.json", "limits-state.json", "limits-gemini-2026-11.jsonl",
          "provider-estimates-2026-11.jsonl"]) assert.ok(existsSync(box.path("data", file)), file);
        assert.equal(readFileSync(box.path("data", "agy-usage-calls"), "utf8").trim().split("\n").length, 2);
      });
  }
}

// The marker is in each text field of this good reply, and in a field that tokenmeter does not know.
const GROK_GOOD = { ...grokCanaryReply(NOW), [GROK_CANARY]: GROK_CANARY };
const GROK_VERSION_LINE = `grok 2.0.25 ${GROK_CANARY}\n`;
const grokText = (fields: Readonly<Record<string, unknown>> = {}) => JSON.stringify({ ...GROK_GOOD, ...fields });

// `changed` gives the program file a new time, so the version check runs again. The counts are the runs of two passes.
const GROK_LEAK_CASES = [
  { label: "a good reply", usage: grokText(), outcome: "ok" },
  { label: "a status with other text", usage: grokText({ status: GROK_CANARY }), outcome: "shape" },
  { label: "a status with no limit", usage: grokText({ status: "apiKey" }), outcome: "unsupported" },
  { label: "a period with other text", usage: grokText({ period: GROK_CANARY }), outcome: "shape" },
  { label: "a percent with text", usage: grokText({ usedPercent: GROK_CANARY }), outcome: "bad_percent" },
  { label: "a reset time with text", usage: grokText({ resetsAt: GROK_CANARY }), outcome: "bad_reset" },
  { label: "a partial failure", usage: grokText({ partialFailure: GROK_CANARY }), outcome: "error" },
  { label: "text that is not JSON", usage: GROK_CANARY, outcome: "shape" },
  { label: "a failed usage run", usage: grokText(), exitCode: 1, changed: false, versionRuns: 1, outcome: "error" },
  { label: "a failed version run", usage: grokText(), exitCode: 1, usageRuns: 1, outcome: "error" },
  { label: "a refused version line", usage: grokText(), version: `${GROK_CANARY} 2.0.25\n`, usageRuns: 1, outcome: "shape" },
  { label: "an old version", usage: grokText(), version: `grok 1.9.9 ${GROK_CANARY}\n`, usageRuns: 1, outcome: "old" },
] as const;

for (const inChild of [false, true]) {
  for (const leak of GROK_LEAK_CASES) {
    const { label, usage, outcome, version = GROK_VERSION_LINE, exitCode = 0, changed = true,
      versionRuns = 2, usageRuns = 2 } = { version: undefined, exitCode: undefined, changed: undefined,
      versionRuns: undefined, usageRuns: undefined, ...leak };
    test(`TP-20: ${label} never exposes Grok reply text (${inChild ? "child" : "in process"})`,
      { skip: process.platform === "win32" }, async (t) => {
        const w = makeWorld(t);
        const { sb: box } = w;
        const env = { ...box.env, PATH: box.path("bin") };
        const replies = box.path("grok-replies.json");
        const program = writeFakeGrok(env.PATH, box.dataDir, "reply", "parent");
        const step = async (args: readonly string[], at: number): Promise<Output> =>
          inChild ? runChild(args, env, "", [clockAt(at)])
            : runHere(w, { name: args.join(" "), args, stdin: "" }, { ...DEPS, nowMs: () => at }, env);
        assert.equal((await step(["collect", "--claude-root", w.claude, "--codex-root", w.codex], NOW)).code, 0);
        assert.ok(writeAppServerSetting(box.dataDir, "off").ok);

        // The second pass is one hour later, the shortest time between two Grok attempts.
        for (const [at, body, line, code, expected] of [
          [NOW, grokText(), GROK_VERSION_LINE, 0, "ok"], [NOW + HOUR_MS, usage, version, exitCode, outcome],
        ] as const) {
          const deps = { ...DEPS, nowMs: () => at };
          plant(replies, JSON.stringify({ version: line, usage: body, stderr: GROK_CANARY, exitCode: code }), at);
          if (at !== NOW && changed) utimesSync(program, at / 1000, at / 1000);
          if (inChild) {
            assert.deepEqual(await step(["refresh"], at), { code: 0, stdout: "", stderr: "" });
          } else {
            assert.ok((await refresh(box.dataDir, { homeDir: box.home, env }, deps)).ok);
          }
          const state = readLimitsState(box.dataDir, deps);
          assert.ok(state.ok);
          assert.equal(state.value.grok?.outcome, expected);
          const current = jsonObject(readFileSync(box.path("data", "provider-limits.json"), "utf8"));
          assert.equal(asRow(asRow(current.providers)?.grok)?.good_at, expected === "ok" ? at : NOW);
          for (const name of ["status", "usage", "doctor"]) {
            const out = await step([name], at);
            assert.equal(out.code, 0, name);
            assertCleanText(out.stdout + out.stderr, name);
          }
          const hud = readHud(BIN, () => ok(null), { env, deps });
          // Without a current value there is no Grok row.
          assert.equal(hud.providers.find(({ id }) => id === "grok")?.state, expected === "ok" ? "known" : undefined);
          assertCleanText(JSON.stringify(hud), "hud");
          const statusline = runChild(["statusline"], env, "", [clockAt(at)]);
          assert.equal(statusline.code, 0);
          assertCleanText(statusline.stdout + statusline.stderr, "statusline");
          assertNoCanaryStored(label, box.dataDir);
        }
        // The counts show that each text of the fake program was read.
        const runs = (command: string) => readFileSync(box.path("data", `grok-${command}-calls`), "utf8").trim().split("\n").length;
        assert.deepEqual([runs("version"), runs("usage")], [versionRuns, usageRuns]);
        for (const file of ["grok-start.json", "grok-version.json", "config.json", "limits-state.json",
          "limits-grok-2026-11.jsonl"]) assert.ok(existsSync(box.path("data", file)), file);
      });
  }
}

// Two windows whose paths give one key, with the canary in both paths and so in the key.
function collisionBody(date: string): string {
  return JSON.stringify({
    windows: [
      { label: "T-1", start: `${date}T07:00:00Z`, end: `${date}T09:00:00Z`, match: { folders: [`/work/${CANARY}/a-b`] }, tags: {} },
      { label: "T-2", start: `${date}T07:30:00Z`, match: { folders: [`/work/${CANARY}/a/b`] }, tags: {} },
    ],
    open: [],
  });
}

// The warning line names the windows only: no path, no folder key, no canary.
// The data folder is not checked here: it stores the folder key by design, and
// this key holds the canary.
function assertCleanWarning(where: string, run: Output): void {
  assert.equal(run.code, 0, `${where}: ${run.stdout.slice(0, 200)}`);
  assert.match(run.stderr, /^tokenmeter: warning: 1 folder key comes from .*\(windows T-1, T-2\)/, `${where}: the warning`);
  for (const [name, text] of [["stdout", run.stdout], ["stderr", run.stderr]] as const) {
    assert.equal(text.includes(CANARY), false, `${where}: ${name} holds the canary`);
    assert.equal(text.includes("/work"), false, `${where}: ${name} holds a path`);
    assert.equal(text.includes("-work-"), false, `${where}: ${name} holds a folder key`);
  }
}

test("TP-10: the folder collision warning of tasks sync holds no path, no folder key and no canary", async (t) => {
  const w = makeWorld(t);
  const here = await runHere(w, { name: "tasks sync (collision)", args: ["tasks", "sync"], stdin: collisionBody(FIXTURE_DATE) });
  assertCleanWarning("in process", here);
  const child = runChild(["tasks", "sync"], w.sb.env, collisionBody(realFixtureDate()));
  assertCleanWarning("child process", child);
});

// ---------------------------------------------------------------------------
// Static checks of the package (step 8)
// ---------------------------------------------------------------------------

const MAX_FILE_BYTES = 4 * 1024 * 1024;

function commandOutput(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const run = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 15_000, maxBuffer: MAX_FILE_BYTES });
  // A full buffer can leave status 0 and set run.error.
  const cause = `status ${run.status}, signal ${run.signal}, error ${run.error?.name ?? "none"}`;
  assert.ok(run.error === undefined && run.status === 0, `${command} ${args[0]} failed: ${cause}`);
  return run.stdout;
}

function gitFiles(root: string, args: readonly string[], env: NodeJS.ProcessEnv): readonly string[] {
  return commandOutput("git", ["ls-files", "-z", ...args], root, env).split("\0").filter(Boolean);
}

function sourceFiles(): readonly string[] {
  return [...filesUnder(join(REPO, "src")), ...filesUnder(join(REPO, "bin"))];
}

function readAll(files: readonly string[]): readonly (readonly [string, string])[] {
  return files.map((file): [string, string] => [relative(REPO, file), readFileSync(file, "utf8")]);
}

test("static: no .jsonl file in the repo outside test/fixtures", (t) => {
  const { env } = makeSandbox(t);
  const all = gitFiles(REPO, ["--cached", "--others", "--exclude-standard"], env).filter((name) => name.endsWith(".jsonl"));
  assert.ok(all.length >= 4, "the fixtures are found");
  for (const name of all) assert.ok(name.startsWith("test/fixtures/"), `${name} is outside test/fixtures`);
});

// Check the disk too: local Git excludes can hide logs in source folders.
test("static: no .jsonl file on disk in src or bin", () => {
  const files = sourceFiles();
  assert.ok(files.length >= 14, "the shipped files are found");
  assert.deepEqual(files.filter((file) => file.endsWith(".jsonl")).map((file) => relative(REPO, file)), []);
});

function kimiCanaryHome(box: Sandbox, expiresAt: number): void {
  const dir = join(box.home, ".kimi-code", "credentials");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "kimi-code.json"), JSON.stringify({ access_token: `${CANARY}.${randomUUID()}`,
    refresh_token: `${CANARY}.${randomUUID()}`, expires_at: expiresAt }), { mode: 0o600 });
  mkdirSync(box.dataDir, { mode: 0o700 });
  assert.ok(writeAppServerSetting(box.dataDir, "off").ok);
  assert.ok(writeSwitch(box.dataDir, PROVIDERS_REGISTRY.kimi.limits.switchKey, "on").ok);
}

test("TP-65, TP-66: a Kimi reply saves fixed fields and a bad reply preserves the last good sample", async (t) => {
  const w = makeWorld(t);
  kimiCanaryHome(w.sb, Math.floor(NOW / 1_000) + 3_600);
  let ratio: number | string = 0.25;
  const transport: HttpsRequest = (_options, respond) => ({ on() {}, destroy() {}, end() {
    const window = { used_ratio: ratio, reset_time: new Date(NOW + 3_600_000).toISOString() };
    const body = { usages: { limit_5h: window, limit_month_total: window, limit_month_code: window },
      boosterWallet: { balance: "canary-7f3e-reply" } };
    respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      statusCode: 200, headers: { "content-type": "application/json" },
    }));
  } });
  const options = { homeDir: w.sb.home, env: { ...w.sb.env, PATH: w.sb.path("no-bin") }, adapters: { kimi: createKimiAdapter(transport) } };
  const step = { name: "doctor", args: ["doctor"], stdin: "" } as const;
  assert.ok((await refresh(w.sb.dataDir, options, DEPS)).ok);
  const saved = join(w.sb.dataDir, "provider-limits.json");
  const good = readFileSync(saved, "utf8");
  assert.equal(asRow(asRow(jsonObject(good).providers)?.kimi)?.good_at, NOW);
  ratio = "canary-7f3e-bad-ratio";
  const later = { ...DEPS, nowMs: () => NOW + 300_000 };
  assert.ok((await refresh(w.sb.dataDir, options, later)).ok);
  assert.equal(readFileSync(saved, "utf8"), good);
  const run = await runHere(w, step, later);
  const limits = asRow(asRow(jsonObject(run.stdout).data)?.limits);
  assert.deepEqual(limits?.kimi, { switch: "on", last_attempt_at: later.nowMs(), outcome: "bad_percent", state: "unknown" });
  assertCleanText(run.stdout + run.stderr, "Kimi doctor");
  assertNoCanaryStored("Kimi refresh", w.sb.dataDir);
});

for (const [debug, outcome] of [["", "ok"], ["http", "error"]] as const) {
  test(`TP-65, TP-66: a guarded Kimi child gives ${outcome} without token or reply text`, (t) => {
    const box = makeSandbox(t);
    kimiCanaryHome(box, Math.floor(Date.now() / 1_000) + 3_600);
    const preload = new URL("./fixtures/kimi-refresh-preload.mjs", import.meta.url).href;
    const env = { ...box.env, PATH: box.path("no-bin"), NODE_DEBUG: debug };
    const child = runGuardedBin(["doctor"], env, "", [`--import=${preload}`]);
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    const limits = asRow(asRow(jsonObject(child.stdout).data)?.limits);
    assert.equal(asRow(limits?.kimi)?.outcome, outcome);
    assertCleanText(child.stdout + child.stderr, "guarded Kimi doctor");
    assertNoCanaryStored("guarded Kimi refresh", box.dataDir);
  });
}

const KIMI_SWITCH = PROVIDERS_REGISTRY.kimi.limits.switchKey;

const KIMI_SOURCE_WORDS = [".kimi-code/credentials", "kimi-code.json", "kimi-code-env-0e4f99c69cc27850.json",
  "api.kimi.com", "api.kimi.ai", "access_token", "expires_at"];

const NETWORK_MODULES = ["http", "https", "http2", "net", "dns", "tls", "dgram"];
const KEYCHAIN_SOURCE_WORDS = ["/usr/bin/security", "generic-password"];
const SPAWN_SOURCE = join("src", "spawn.ts");
const BANNED_SOURCE_WORDS = ["WebSocket", "auth.json", "credentials.json", ".netrc", "oauth/token", "child_process", "node:sqlite", "cursor.sh",
  ...KEYCHAIN_SOURCE_WORDS, ...KIMI_SOURCE_WORDS];
const SOURCE_GUARD_EXCEPTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  [join("src", "https.ts"), ["node:https", "node:tls"]],
  [join("src", "kimi-limits.ts"), KIMI_SOURCE_WORDS],
  [SPAWN_SOURCE, ["child_process"]],
  [join("src", "devin-read.ts"), ["node:sqlite"]],
]);

function moduleSpecifiers(text: string): readonly string[] {
  return Array.from(text.matchAll(/\b(?:from|import|require)\s*(?:\(\s*)?(["'`])([^"'`]+)\1/g), (match) => match[2] ?? "");
}

function assertSourceBoundary(text: string, name: string): void {
  const allowed = SOURCE_GUARD_EXCEPTIONS.get(name) ?? [];
  for (const word of BANNED_SOURCE_WORDS) {
    if (!allowed.includes(word)) assert.equal(text.includes(word), false, `${name} holds ${word}`);
  }
  for (const specifier of text.match(/node:[a-z0-9_]+/g) ?? []) {
    if (!allowed.includes(specifier)) {
      assert.equal(NETWORK_MODULES.includes(specifier.slice("node:".length)), false, `${name} holds ${specifier}`);
    }
  }
  for (const specifier of moduleSpecifiers(text)) {
    assert.equal(NETWORK_MODULES.includes(specifier), false, `${name} holds ${specifier}`);
  }
  assert.equal(/fetch\s*\(/.test(text), false, `${name} uses fetch`);
}

test("static: the network module ban rejects bare and node: specifiers", () => {
  for (const source of [
    'import https from "https";',
    "const net = require('net');",
    'import "http2";',
    'const http2 = await import("node:http2");',
  ]) {
    assert.throws(() => assertSourceBoundary(source, "probe"), /probe holds /, source);
  }
  assert.doesNotThrow(() => assertSourceBoundary('type ProviderKind = "agy" | "https";', "probe"));
});

test("TP-78: the transport has only the exact HTTPS and TLS exceptions", () => {
  const transport = join("src", "https.ts");
  const credfile = join("src", "credfile.ts");
  const allowed = 'import "node:https"; import "node:tls";';
  assert.doesNotThrow(() => assertSourceBoundary(allowed, transport));
  assert.throws(() => assertSourceBoundary(allowed, credfile), /holds node:https/);
  assert.throws(() => assertSourceBoundary('import "https";', transport), /holds https/);
  assert.throws(() => assertSourceBoundary('import "node:http";', transport), /holds node:http/);
  assert.throws(() => assertSourceBoundary('const name = "auth.json";', credfile), /holds auth\.json/);
  assert.throws(() => assertSourceBoundary('fetch("/");', transport), /uses fetch/);
});

test("TP-78: only the Kimi adapter can name its credential fields, slots and hosts", () => {
  const adapter = join("src", "kimi-limits.ts");
  for (const word of KIMI_SOURCE_WORDS) {
    const probe = JSON.stringify(word);
    assert.doesNotThrow(() => assertSourceBoundary(probe, adapter));
    assert.throws(() => assertSourceBoundary(probe, join("src", "https.ts")), /holds /);
  }
  assert.throws(() => assertSourceBoundary('import "node:https";', adapter), /holds node:https/);
});

test("TP-78: only the spawn module can start a child, and no module can name the keychain or a Cursor host", () => {
  const files = [SPAWN_SOURCE, join("src", "providers.ts"), join("bin", "tokenmeter.js")];
  for (const name of files) {
    const probe = () => assertSourceBoundary(`import "${CHILD_MODULE}";`, name);
    if (name === SPAWN_SOURCE) assert.doesNotThrow(probe);
    else assert.throws(probe, /holds child_process/);
    for (const word of ["/usr/bin/security", "find-generic-password", "https://api2.cursor.sh"]) {
      assert.throws(() => assertSourceBoundary(JSON.stringify(word), name), /holds /, word);
    }
  }
});

test("static: only the Devin helper can load node:sqlite", () => {
  const load = 'await import("node:sqlite");';
  assert.doesNotThrow(() => assertSourceBoundary(load, join("src", "devin-read.ts")));
  for (const name of [join("src", "devin-store.ts"), join("src", "collect.ts"), SPAWN_SOURCE]) {
    assert.throws(() => assertSourceBoundary(load, name), /holds node:sqlite/);
  }
});

test("TP-78: source files use only their own guard exceptions", () => {
  const files = readAll(sourceFiles());
  assert.ok(files.length >= 14, "the source files are found");
  for (const [name, text] of files) assertSourceBoundary(text, name);
});

test("TP-14, TP-19 and TP-102: agy has only usage and version calls and the fetch ban stays in force", () => {
  assert.deepEqual(AGY_VERSION_ARGS, ["--version"]);
  assert.deepEqual(AGY_USAGE_ARGS, ["usage", "--json"]);
  const adapter = readFileSync(join(REPO, "src", "gemini-limits.ts"), "utf8");
  assert.match(adapter, /\breadLimits\s*\(/);
  for (const [name, text] of readAll(sourceFiles())) {
    assert.doesNotMatch(text, /\.gemini\b|googleapis\.com|(?:accounts|antigravity)\.google\.com|refresh_token|grant_type/i, name);
    if (name.endsWith("spawn.ts") || name.endsWith("gemini-limits.ts")) {
      assert.doesNotMatch(text, /["'](?:--prompt(?:-mode)?|-p)["']/, name);
    }
  }
});

// A Grok credential file or folder, its home variable, an API key variable or a service host.
const GROK_PRIVATE_NAMES = /GROK_HOME|(?:XAI|GROK)(?:_[A-Z]+)*_API_KEY|(?<![\w-])(?:[\w-]+\.)*(?:x\.ai|grok\.com)\b|["'`/\\~]\.grok\b|auth\.json/i;

// The one function that names the Grok home: collect reads the usage files under it.
const GROK_HOME_FINDER = /^function grokHomeOf\([^]*?\n\}\n/m;

test("TP-21: no source file names a Grok credential file, key variable or service host, and one function finds its home", () => {
  for (const name of ["~/.grok/auth.json", 'join(home, ".grok")', "GROK_HOME", "XAI_API_KEY", "GROK_API_KEY",
    "GROK_CODE_XAI_API_KEY", "https://x.ai/", "api.x.ai", "cli-chat-proxy.grok.com"]) {
    assert.match(name, GROK_PRIVATE_NAMES);
  }
  for (const code of ["PROVIDERS_REGISTRY.grok.limits", 'import "./grok-limits.ts";', "GROK_DISABLE_AUTOUPDATER", "max.air"]) {
    assert.doesNotMatch(code, GROK_PRIVATE_NAMES);
  }
  assert.deepEqual(GROK_VERSION_ARGS, ["--version"]);
  assert.deepEqual(GROK_USAGE_ARGS, ["usage", "--json"]);
  const files = readAll(sourceFiles());
  assert.ok(files.some(([name]) => name === join("src", "grok-limits.ts")), "the Grok reader is found");
  const cli = files.find(([name]) => name === join("src", "cli.ts"))?.[1] ?? "";
  const finder = GROK_HOME_FINDER.exec(cli)?.[0] ?? "";
  assert.match(finder, /GROK_HOME/);
  assert.doesNotMatch(finder.replaceAll("GROK_HOME", "").replaceAll('".grok"', ""), GROK_PRIVATE_NAMES);
  for (const [name, text] of files) {
    assert.doesNotMatch(text.replace(finder, ""), GROK_PRIVATE_NAMES, name);
    if (name.endsWith("grok-limits.ts")) assert.doesNotMatch(text, /["'](?:--prompt(?:-mode)?|-p)["']/, name);
  }
});

const READ_ONLY_ENTRIES = {
  status: "cli", usage: "cli", sessions: "cli", cost: "cli", hud: "hud", statusline: "statusline", record: "record",
} as const;

test("TP-57 and sessions TP-33: read commands do not import refresh, network, credential or database modules", () => {
  const dist = join(REPO, "dist");
  // The one later load that the graph leaves out: collect loads the process module
  // when a Devin database is there. It must stay one dynamic import in cli.js.
  const later = 'await import("./spawn.js")';
  const sourceOf = (file: string): string => {
    const text = readFileSync(file, "utf8");
    if (file !== join(dist, "cli.js")) return text;
    const parts = text.split(later);
    assert.equal(parts.length, 2, "cli.js loads the process module in one place");
    return parts.join("");
  };
  const shipped = new Map(filesUnder(dist).filter((file) => file.endsWith(".js")).map((file) => [file,
    moduleSpecifiers(sourceOf(file)),
  ]));
  const forbidden = /(?:^|\/)(?:limits-refresh|providers|cli-limits|gemini-limits|grok-limits|https|credfile|kimi-limits|refresh|appserver|devin-read)\.js$/;
  for (const [command, entry] of Object.entries(READ_ONLY_ENTRIES)) {
    const pending = new Set([join(dist, `${entry}.js`)]);
    const seen = new Set<string>();
    for (let i = 0; i < shipped.size && pending.size > 0; i += 1) {
      const file = pending.values().next().value;
      assert.ok(file !== undefined);
      pending.delete(file);
      seen.add(file);
      assert.doesNotMatch(file, forbidden, command);
      if (command !== "hud") assert.notEqual(file, join(dist, "spawn.js"), `${command}: reaches spawn`);
      const imports = shipped.get(file);
      assert.ok(imports !== undefined, `${command}: module missing from build`);
      for (const specifier of imports) {
        assert.equal(NETWORK_MODULES.includes(specifier.replace(/^node:/, "")), false, `${command}: ${specifier}`);
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        if (!seen.has(target)) pending.add(target);
      }
    }
    assert.equal(pending.size, 0, `${command}: import graph exceeds the build`);
  }
});

test("static: network and process modules do not reach task data", () => {
  const dist = join(REPO, "dist");
  const shipped = new Map(filesUnder(dist).filter((file) => file.endsWith(".js")).map((file) => [file,
    moduleSpecifiers(readFileSync(file, "utf8")),
  ]));
  const entries = ["https", "spawn", "kimi-limits", "cli-limits", "gemini-limits", "grok-limits", "appserver", "limits-refresh", "refresh"];
  const taskData = new Set(["tasks", "made-tasks", "repo", "status", "estimate-log", "provider-estimates", "estimator", "store", "collect"]
    .map((name) => join(dist, `${name}.js`)));
  // The Codex limits read shares the log discovery of collect, and nothing else.
  const tail = join(dist, "codex-tail.js");
  const collect = join(dist, "collect.js");
  assert.match(readFileSync(tail, "utf8"), /^import \{ CODEX_PREFILTER, findCodexFiles \} from "\.\/collect\.js";$/m);
  assert.equal(shipped.get(tail)?.filter((specifier) => specifier === "./collect.js").length, 1);
  const paths: string[] = [];
  // Only the build has runtime imports without type-only imports.
  for (const entry of entries) {
    const pending = new Map([[join(dist, `${entry}.js`), entry]]);
    const seen = new Set(pending.keys());
    for (let i = 0; i < shipped.size && pending.size > 0; i += 1) {
      const next = pending.entries().next().value;
      assert.ok(next !== undefined);
      const [file, path] = next;
      pending.delete(file);
      if (taskData.has(file)) paths.push(path);
      const imports = shipped.get(file);
      assert.ok(imports !== undefined, `${path}: module missing from build`);
      for (const specifier of imports) {
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        if (seen.has(target) || (file === tail && target === collect)) continue;
        seen.add(target);
        pending.set(target, `${path} -> ${basename(target, ".js")}`);
      }
    }
    assert.equal(pending.size, 0, `${entry}: import graph exceeds the build`);
  }
  assert.deepEqual(paths, [], "outbound modules reach task data");
});

const CREDENTIAL_PROVIDERS = ["kimi"] as const;

const CREDENTIAL_SWITCH_LITERAL = /\bkimi_limits\b/;
// Match property access and destructuring, even if the provider id is indirect.
const REGISTRY_SWITCH_REFERENCE = /\bswitchKey\b/;
const CHILD_HELPER = /\b(?:child_process|runChild|probeStarts|observeStarts|commandOutput)\b/g;
const CHILD_MODULE = "node:child_process";
const SUITE_GUARD_IMPORT = /^import \{ [^\n]*\binstallSuiteGuard\b[^\n]* \} from "\.\/helpers\.ts";$/m;
const SUITE_GUARD_INSTALL = /^(?:const verifyNetworkGuard = )?installSuiteGuard\(\);$/m;
const CANARY_TEST = join("test", "canary.test.ts");

// These suites install the shared guard before any launch. runChild wraps runGuardedBin.
// The start probes observe calls, and commandOutput runs Git, offline npm pack and tar.
const SUITE_GUARDED_TEST_CHILDREN: ReadonlyMap<string, {
  readonly helpers: readonly string[];
  readonly imports: readonly string[];
}> = new Map([
  [CANARY_TEST, {
    helpers: ["runChild", "probeStarts", "observeStarts", "commandOutput"],
    imports: [
      `import { spawnSync } from "${CHILD_MODULE}";`,
      `    import { spawnSync } from '${CHILD_MODULE}';`, // TP-59 child probe
    ],
  }],
  [join("test", "cli.test.ts"), {
    helpers: [],
    imports: [`import { spawn } from "${CHILD_MODULE}";`],
  }],
]);

function unguardedTestChildren(name: string, text: string): readonly string[] {
  const hasLiteral = CREDENTIAL_SWITCH_LITERAL.test(text);
  if (!hasLiteral && !REGISTRY_SWITCH_REFERENCE.test(text)) return [];
  const unguarded = new Set(text.match(CHILD_HELPER));
  const suite = SUITE_GUARDED_TEST_CHILDREN.get(name);
  if (!hasLiteral && suite !== undefined && SUITE_GUARD_IMPORT.test(text) && SUITE_GUARD_INSTALL.test(text)) {
    for (const helper of suite.helpers) unguarded.delete(helper);
    const rest = suite.imports.reduce((source, allowed) => source.replace(`\n${allowed}\n`, "\n"), `\n${text}\n`);
    if (!moduleSpecifiers(rest).some((specifier) => /^(?:node:)?child_process$/.test(specifier))) unguarded.delete("child_process");
  }
  return [...unguarded];
}

test("TP-59: the static switch check distinguishes guarded child launches", () => {
  const rawLaunch = `import { spawn } from '${CHILD_MODULE}'; spawn(bin, args);`;
  for (const key of [
    `'${CREDENTIAL_PROVIDERS[0]}_limits'`,
    "PROVIDERS_REGISTRY.kimi.limits.switchKey",
    "limits.switchKey",
  ]) {
    const setting = `writeSwitch(dir, ${key}, 'on');`;
    assert.deepEqual(unguardedTestChildren("probe", `${rawLaunch} ${setting}`), ["child_process"], key);
    assert.deepEqual(unguardedTestChildren("probe", `${setting} runGuardedBin(['refresh'], env);`), [], key);
  }
  const guardImport = 'import { installSuiteGuard } from "./helpers.ts";';
  const launch = "writeSwitch(dir, limits.switchKey, 'on'); runChild(['config'], env, '');";
  const guarded = `${guardImport}\ninstallSuiteGuard();\n${launch}`;
  assert.deepEqual(unguardedTestChildren(CANARY_TEST, `${guardImport}\n${launch}`), ["runChild"]);
  assert.deepEqual(unguardedTestChildren(CANARY_TEST, guarded), []);
  assert.deepEqual(unguardedTestChildren(CANARY_TEST, `${guarded}\n${rawLaunch}`), ["child_process"]);
});

test("TP-59: tests with a credential switch use only guarded child helpers", () => {
  const tests = readAll(filesUnder(join(REPO, "test")).filter((file) => file.endsWith(".test.ts")));
  assert.ok(tests.some(([, text]) => CREDENTIAL_SWITCH_LITERAL.test(text)), "test files name a literal switch");
  assert.ok(tests.some(([name, text]) => name !== CANARY_TEST && REGISTRY_SWITCH_REFERENCE.test(text)),
    "test files use a registry switch");
  for (const [name, text] of tests) assert.deepEqual(unguardedTestChildren(name, text), [], name);
});

test("TP-59: child launchers refuse a keychain attempt without a switch name", (t) => {
  const box = makeSandbox(t);
  const probe = box.path("child-probe.js");
  // If the guard is absent, the probe only starts Node to print its version.
  writeFileSync(probe, `#!/usr/bin/env node
    import { spawnSync } from 'node:child_process';
    try { spawnSync(process.execPath, ['--version', 'find-generic-password']); } catch {}
  `, { mode: 0o700 });
  const options = { env: box.env, encoding: "utf8", timeout: 8_000 } as const;
  for (const [name, launch] of [
    ["Node", () => spawnSync(process.execPath, [probe], options)],
    ["shebang", () => spawnSync(probe, [], options)],
    ["CLI", () => runGuardedBin(["config"], box.env, "", [`--import=${probe}`])],
  ] as const) {
    if (name === "shebang" && process.platform === "win32") continue;
    const child = launch();
    assert.ifError(child.error);
    assert.equal(child.status, 1, name);
    assert.equal(child.stderr, "Keychain access is disabled in tests\n", name);
  }
});

test("TP-79: credential providers have a switch, a module and a source guard row", (t) => {
  const box = makeSandbox(t);
  for (const id of CREDENTIAL_PROVIDERS) {
    const { source, switchKey } = PROVIDERS_REGISTRY[id].limits;
    assert.equal(source, "provider", id);
    assert.equal(switchKey, `${id}_limits`);
    assert.ok(switchKeys.includes(switchKey));
    assert.equal(runChild(["config", switchKey, "on"], box.env, "").code, 0);
    const module = join("src", `${id}-limits.ts`);
    assert.ok(existsSync(join(REPO, module)));
    assert.ok(SOURCE_GUARD_EXCEPTIONS.has(module));
  }
});

test("TP-36: read commands and config start no child when Kimi limits are on", (t) => {
  const box = makeSandbox(t);
  kimiCanaryHome(box, Math.floor(NOW / 1_000) + 3_600);
  const collected = runChild(["collect"], box.env, "");
  assert.equal(collected.code, 0);
  const darwin = `--import=data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "darwin" });')}`;
  for (const command of ["status", "usage", "record", "statusline", "doctor", "config"]) {
    const input = command === "record" || command === "statusline" ? statuslineJson(false) : "";
    const { result, starts } = observeStarts(box, command, (observer) =>
      runChild([command], box.env, input, [darwin, observer]));
    assert.deepEqual(starts, [], command);
    assert.equal(result.code, 0, command);
    assert.equal(result.stderr, "", command);
  }
  assert.equal(existsSync(box.path("data", "limits-state.json")), false);
});

for (const [state, setting, deferred, expected] of [
  ["due", "on", false, 1],
  ["not due", "on", true, 0],
  ["off", "off", false, 0],
] as const) {
  test(`TP-36: HUD launch count with Kimi ${state} is ${expected}`, (t) => {
    const box = makeSandbox(t);
    mkdirSync(box.dataDir, { mode: 0o700 });
    const nextRefreshAt = NOW + REFRESH_INTERVAL_MS;
    assert.ok(writeRefreshState(box.dataDir, {
      lastAttemptAt: NOW, nextRefreshAt, nextAppServerAt: nextRefreshAt, outcome: "missing", binKey: null, codexFound: false,
    }, DEPS).ok);
    // Grok is on by default and due at once, which would start a refresh in each case.
    assert.ok(writeSwitch(box.dataDir, "grok_limits", "off", DEPS).ok);
    assert.ok(writeSwitch(box.dataDir, KIMI_SWITCH, setting, DEPS).ok);
    const attempts = deferred ? { kimi: {
      attempt_at: NOW, next_at: NOW + PROVIDERS_REGISTRY.kimi.limits.intervalMs, outcome: "missing",
    } } : {};
    if (deferred) assert.ok(writeLimitsState(box.dataDir, attempts, DEPS).ok);

    const launches: string[] = [];
    const hud = readHud(BIN, (_bin, dataDir) => { launches.push(dataDir); return ok(null); }, { env: box.env, deps: DEPS });
    assert.deepEqual(launches, expected === 1 ? [box.dataDir] : []);
    assert.equal(hud.providers.find(({ id }) => id === "kimi")?.state, "unknown");
    assert.equal(existsSync(box.path("data", "limits-state.json")), deferred);
    assert.deepEqual(readLimitsState(box.dataDir, DEPS), ok(attempts));
  });
}

// Use invalid arguments so the real APIs cannot reach a host.
const NETWORK_PROBE = `
  import assert from 'node:assert/strict';
  import { request as httpRequest, get as httpGet } from 'node:http';
  import { request as httpsRequest, get as httpsGet } from 'node:https';
  import { connect as http2Connect } from 'node:http2';
  import { connect as netConnect, createConnection } from 'node:net';
  import { connect as tlsConnect } from 'node:tls';

  const endpoint = { host: '127.0.0.1', port: -1 };
  const calls = [
    ['http.request', () => httpRequest('http://[')],
    ['http.get', () => httpGet('http://[')],
    ['https.request', () => httpsRequest('https://[')],
    ['https.get', () => httpsGet('https://[')],
    ['http2.connect', () => http2Connect('http://[')],
    ['net.connect', () => netConnect(endpoint)],
    ['net.createConnection', () => createConnection(endpoint)],
    ['tls.connect', () => tlsConnect(endpoint)],
    ['fetch', () => fetch('net-guard:probe')],
  ];
  if (typeof globalThis.WebSocket === 'function') {
    calls.push(['WebSocket', () => new globalThis.WebSocket('ws://[')]);
  }
  const unguarded = [];
  for (const [name, call] of calls) {
    try {
      await call();
    } catch (error) {
      if (error?.message === 'Network is disabled in tests') continue;
    }
    unguarded.push(name);
  }
  assert.deepEqual(unguarded, [], 'Unguarded network entry points: ' + unguarded.join(', '));
`;

test("TP-59: the suite guard blocks Node network entry points", async () => {
  const expected = typeof globalThis.WebSocket === "function" ? 10 : 9;
  await verifyNetworkGuard(expected, () => import(`data:text/javascript,${encodeURIComponent(NETWORK_PROBE)}`));
});

test("TP-59: the guarded child fails even when code catches a network attempt", (t) => {
  const box = makeSandbox(t);
  const probe = `--import=data:text/javascript,${encodeURIComponent(NETWORK_PROBE)}`;
  const child = runGuardedBin(["config"], box.env, "", [probe]);
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.equal(child.stderr, "Network is disabled in tests\n");
});

test("record and statusline start no process", (t) => {
  const box = makeSandbox(t);
  const env = { ...box.env, PATH: box.path("bin") };
  const input = statuslineJson(false);
  for (const command of ["record", "statusline"] as const) {
    assert.deepEqual(probeStarts(box, command, env, input).starts, [], command);
  }
});

test("sessions (TP-32): starts no process", (t) => {
  const box = makeSandbox(t);
  const { starts } = probeStarts(box, "sessions", { ...box.env, PATH: box.path("bin") });
  assert.deepEqual(starts, []);
});

test("status and usage start no process or write state when Codex and Gemini refreshes are due", async (t) => {
  const w = makeWorld(t);
  const { sb: box } = w;
  const collected = await runHere(w, { name: "collect", args: ["collect", "--claude-root", w.claude, "--codex-root", w.codex], stdin: "" });
  assert.equal(collected.code, 0, collected.stdout);
  const env = { ...box.env, PATH: box.path("bin") };
  writeFakeCodex(env.PATH, "rpc");
  assert.ok(writeAppServerSetting(box.dataDir, "on").ok);
  assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on").ok);
  const now = Date.now();
  const stored = storeAppServerReading(box.dataDir, [
    { window: "five_hour", at: now - 120_000, usedPercent: 24, resetsAt: now + HOUR_MS, reached: false },
  ]);
  assert.ok(stored.ok && stored.value.latestWritten);

  plantCostLogs(join(box.home, ".claude", "projects"), join(box.home, ".codex", "sessions"), FIXTURE_DATE);
  const session = [COST_CLAUDE, "--format", "json"];
  for (const [command, args] of [["status", []], ["usage", []], ["cost", session], ["usage", session]] as const) {
    const { stdout, starts } = probeStarts(box, command, env, "", args);
    assert.deepEqual(starts, [], command);
    assert.equal(jsonObject(stdout).ok, true, command);
    for (const file of ["app-server-calls", "provider-limits.json", "limits-state.json"]) {
      assert.equal(existsSync(join(box.dataDir, file)), false, `${command}: ${file}`);
    }
  }
});

test("hud starts one detached refresh with a filtered PATH and only the allowed env keys", { skip: process.platform === "win32" }, (t) => {
  const box = makeSandbox(t);
  mkdirSync(box.dataDir, { mode: 0o700 });
  const folder = box.path("bin");
  const shared = box.path("shared");
  mkdirSync(folder, { mode: 0o700 });
  mkdirSync(shared);
  chmodSync(shared, 0o770);
  const env = { ...box.env, PATH: [shared, folder].join(delimiter), LANG: "C", CANARY_ONLY: "canary", NODE_OPTIONS: "--no-warnings" };
  const bin = realpathSync.native(BIN);
  assert.deepEqual(probeStarts(box, "hud", env).starts, [
    ["spawn", process.execPath, [bin, "refresh"], box.dataDir, true, "ignore", folder,
      ["HOME", "LANG", "PATH", "TMPDIR", "TOKENMETER_DATA_DIR"]],
  ]);
});

test("static: every import is a file of the package or a node: module", () => {
  for (const [name, text] of readAll(sourceFiles())) {
    for (const match of text.matchAll(/(?:from\s+|import\()\s*"([^"]+)"/g)) {
      const specifier = match[1] ?? "";
      assert.ok(specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("node:"), `${name} imports ${specifier}`);
    }
  }
});

test("static: no console output in src or bin", () => {
  for (const [name, text] of readAll(sourceFiles())) assert.equal(text.includes("console."), false, `${name} holds console.`);
});

test("static: public code, tests and docs do not name consumer tools", (t) => {
  const { env } = makeSandbox(t);
  // Use SHA-256 fingerprints so the public test does not list the names it checks.
  const fingerprints = new Set([
    "5898b9896e0d8147631dc1e22b7ed6a0c6cd1440fc4400fc1b08fbaafb1930ab",
    "06c8aaa93d80a768829b6005973fa92e34612849b79910c8be8e3b006cf91c61",
    "859169b38185780daa5497983ff20d2994390058d8a71f2847ac7846f970971e",
  ]);
  const checked = new Set<string>();
  const files = gitFiles(REPO, ["--cached"], env).filter((path) => /^(?:src|test|bin)\//.test(path) || path.endsWith(".md"));
  for (const [name, text] of readAll(files.map((path) => join(REPO, path)))) {
    for (const size of [5, 7]) {
      const substrings = new RegExp(`(?=([a-z]{${size}}))`, "g");
      for (const match of text.toLowerCase().matchAll(substrings)) {
        const part = match[1];
        if (part === undefined || checked.has(part)) continue;
        assert.ok(!fingerprints.has(createHash("sha256").update(part).digest("hex")), `${name} names a consumer`);
        checked.add(part);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Publish readiness
// ---------------------------------------------------------------------------

const HOME_PATH = /\/(?:Users|home)\/[\p{L}\p{N}_.-]/u;
const TEMP_PATH = /\/(?:tmp|var\/(?:tmp|folders))\/[^\s/'"`\\]/;

function assertNoPrivatePaths(name: string, text: string): void {
  assert.equal(HOME_PATH.test(text), false, `${name} holds a home path`);
  assert.equal(TEMP_PATH.test(text), false, `${name} holds a temp path`);
}

function assertTrackedText(root: string, env: NodeJS.ProcessEnv): void {
  const files = gitFiles(root, ["--cached"], env);
  assert.ok(files.length > 0, "tracked files are found");
  for (const name of files) {
    const path = join(root, name);
    const stat = lstatSync(path);
    assert.ok(stat.isFile() || stat.isSymbolicLink(), `${name} is not a file or link`);
    assert.ok(stat.size <= MAX_FILE_BYTES, `${name} exceeds the scan limit`);
    const text = stat.isSymbolicLink() ? readlinkSync(path, "utf8") : readFileSync(path, "utf8");
    assertNoPrivatePaths(name, text);
  }
}

test("publish: no home or temp paths in any tracked file", (t) => {
  const { env } = makeSandbox(t);
  assertTrackedText(REPO, env);
});

function packReport(root: string, sb: Sandbox, mode: readonly string[]): { filename: string; files: readonly string[] } {
  const env = { ...sb.env, npm_config_cache: sb.path("npm-cache"), npm_config_offline: "true" };
  const text = commandOutput("npm", ["pack", ...mode, "--json", "--ignore-scripts"], root, env);
  const parsed = parseJson(text);
  assert.ok(parsed.ok && Array.isArray(parsed.value) && parsed.value.length === 1, "expected one npm pack report");
  const report = asRow(parsed.value[0]);
  assert.ok(report !== null && Array.isArray(report.files), "npm pack must report its files");
  const filename = report.filename;
  assert.ok(typeof filename === "string" && /^[\w.-]+\.tgz$/.test(filename), "invalid tarball filename");
  const files = report.files.map((entry: unknown) => {
    const path = asRow(entry)?.path;
    assert.ok(typeof path === "string" && path.length > 0, "npm pack must report each file path");
    return path;
  });
  return { filename, files };
}

function assertPackFiles(files: readonly string[], expected: readonly string[]): void {
  assert.deepEqual([...files].sort(), [...expected].sort(), "pack file list differs from the expected list");
}

function packArchive(root: string, sb: Sandbox, expected: readonly string[]): (name: string) => string {
  const packed = packReport(root, sb, ["--pack-destination", sb.tmp]);
  assertPackFiles(packed.files, expected);
  const archive = sb.path("tmp", packed.filename);
  // Read each member to stdout. Do not extract paths from the archive to disk.
  return (name) => commandOutput("tar", ["-xOzf", archive, "--", `package/${name}`], sb.root, sb.env);
}

function assertPackedText(files: readonly string[], read: (name: string) => string): void {
  for (const name of files) assertNoPrivatePaths(name, read(name));
}

function assertPackedManifest(text: string): void {
  const parsed = parseJson(text);
  assert.ok(parsed.ok, "packed package.json is not JSON");
  const manifest = asRow(parsed.value);
  assert.ok(manifest !== null, "packed package.json is not an object");
  assert.deepEqual(manifest.repository, PUBLIC_REPOSITORY, "packed repository field");
  if (Object.hasOwn(manifest, "scripts")) {
    const scripts = asRow(manifest.scripts);
    assert.ok(scripts !== null, "packed scripts field is not an object");
    for (const name of ["preinstall", "install", "postinstall"]) {
      assert.equal(Object.hasOwn(scripts, name), false, `packed install script: ${name}`);
    }
  }
  for (const name of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    if (!Object.hasOwn(manifest, name)) continue;
    const deps = asRow(manifest[name]);
    assert.ok(deps !== null && Object.keys(deps).length === 0, `packed runtime dependencies: ${name}`);
  }
  for (const name of ["bundleDependencies", "bundledDependencies"]) {
    if (!Object.hasOwn(manifest, name)) continue;
    const deps = manifest[name];
    assert.ok(deps === false || (Array.isArray(deps) && deps.length === 0), `packed runtime dependencies: ${name}`);
  }
}

function assertRegistryUrls(text: string): void {
  let resolved = 0;
  JSON.parse(text, (key: string, value: unknown) => {
    if (key === "resolved") {
      resolved += 1;
      assert.ok(typeof value === "string" && value.startsWith("https://registry.npmjs.org/") && URL.canParse(value),
        "lockfile resolved URL must use the public npm registry over HTTPS");
    }
    return value;
  });
  assert.ok(resolved > 0, "lockfile resolved URLs are found");
}

test("publish: the file list, archive contents and manifest meet the package contract", (t) => {
  const sb = makeSandbox(t);
  // A clean build emits one .js file for each tracked TypeScript source.
  const dist = gitFiles(REPO, ["--cached", "--", "src"], sb.env).filter((name) => name.endsWith(".ts"))
    .map((name) => `dist/${name.slice("src/".length, -".ts".length)}.js`);
  assert.ok(dist.length > 0, "compiled modules are expected");
  const expected = ["bin/tokenmeter.js", ...dist, "README.md", "LICENSE", "package.json"];
  assertPackFiles(packReport(REPO, sb, ["--dry-run"]).files, expected);
  const read = packArchive(REPO, sb, expected);
  assertPackedText(expected, read);
  assertPackedManifest(read("package.json"));
});

test("publish: every lockfile resolved URL uses the public npm registry", () => {
  assertRegistryUrls(readFileSync(join(REPO, "package-lock.json"), "utf8"));
});

test("publish probes: both the tracked scan and the archive scan reject paths", (t) => {
  const sb = makeSandbox(t);
  const root = sb.path("probe");
  const home = sb.path("probe", "home.txt");
  const temp = sb.path("probe", "temp.txt");
  plant(home, ["", "Users", "example-account", "project"].join("/"), NOW);
  plant(temp, ["", "private", "var", "folders", "example", "file"].join("/"), NOW);
  plant(sb.path("probe", "package.json"), JSON.stringify({ name: "publish-probe", version: "1.0.0", files: ["*.txt"] }), NOW);
  commandOutput("git", ["init", "--quiet"], root, sb.env);
  commandOutput("git", ["add", "--", "home.txt"], root, sb.env);
  assert.throws(() => assertTrackedText(root, sb.env), /home\.txt holds a home path/);
  commandOutput("git", ["rm", "--cached", "--", "home.txt"], root, sb.env);
  commandOutput("git", ["add", "--", "temp.txt"], root, sb.env);
  assert.throws(() => assertTrackedText(root, sb.env), /temp\.txt holds a temp path/);

  const read = packArchive(root, sb, ["home.txt", "temp.txt", "package.json"]);
  assert.throws(() => assertPackedText(["home.txt"], read), /home\.txt holds a home path/);
  assert.throws(() => assertPackedText(["temp.txt"], read), /temp\.txt holds a temp path/);
});

test("publish probes: unexpected files, manifest fields and registry URLs fail the checks", (t) => {
  const sb = makeSandbox(t);
  const root = sb.path("probe");
  const manifest = sb.path("probe", "package.json");
  const lockfile = sb.path("probe", "package-lock.json");
  const base = { name: "publish-probe", version: "1.0.0", repository: PUBLIC_REPOSITORY };
  plant(manifest, JSON.stringify(base), NOW);
  plant(sb.path("probe", "extra.txt"), "not in the expected list", NOW);
  const dryRun = packReport(root, sb, ["--dry-run"]);
  assert.throws(() => assertPackFiles(dryRun.files, ["package.json"]), /pack file list differs/);

  for (const [field, value, message] of [
    ["scripts", { preinstall: "echo probe" }, /packed install script/],
    ["dependencies", { probe: "1.0.0" }, /packed runtime dependencies/],
    ["repository", "https://example.invalid/probe", /packed repository field/],
  ] as const) {
    plant(manifest, JSON.stringify({ ...base, [field]: value }), NOW);
    const read = packArchive(root, sb, ["extra.txt", "package.json"]);
    assert.throws(() => assertPackedManifest(read("package.json")), message);
  }

  for (const resolved of ["https://registry.npmjs.org.example.invalid/probe.tgz", "http://registry.npmjs.org/probe.tgz"]) {
    plant(lockfile, JSON.stringify({ packages: { "node_modules/probe": { resolved } } }), NOW);
    assert.throws(() => assertRegistryUrls(readFileSync(lockfile, "utf8")), /lockfile resolved URL/);
  }
});

// ---------------------------------------------------------------------------
// The privacy of cost
// ---------------------------------------------------------------------------

const COST_AT = `${FIXTURE_DATE}T09:00:00Z`;
const FULL_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const COST_DAY = FIXTURE_DATE.split("-");

// The default log folders under the sandbox home.
const defaultRoots = (box: Sandbox): readonly [claude: string, codex: string] =>
  [join(box.home, ".claude", "projects"), join(box.home, ".codex", "sessions")];
const costEnv = (box: Sandbox) => ({ ...box.env, CODEX_HOME: join(box.home, ".codex") });

async function runCost(w: World, args: readonly string[], env: Record<string, string> = {}, cwd?: string): Promise<Output> {
  return runHere(w, { name: args.join(" "), args, stdin: "" }, DEPS, { ...costEnv(w.sb), ...env }, cwd);
}

// No marker, full ID, ID of a request, message, response or tool, and no path.
function assertPrivate(w: World, run: Output, where: string): void {
  assert.equal(run.stderr, "", `${where}: stderr`);
  assertCleanText(run.stdout, `${where}: stdout`);
  assert.doesNotMatch(run.stdout, FULL_UUID, `${where}: full ID`);
  assert.doesNotMatch(run.stdout, /req_|msg_|resp_|toolu_|\/Users\//, `${where}: log ID or path`);
  assert.ok(!run.stdout.includes(w.sb.root), `${where}: sandbox path`);
}

// The parts of a JSON answer that show which rows were read.
function costRead(stdout: string) {
  const data = asRow(jsonObject(stdout).data);
  const { reasons, models } = data ?? {};
  assert.ok(data !== null && Array.isArray(reasons) && Array.isArray(models));
  const session = asRow(data.session);
  return {
    folder: session?.folder, root: session?.root, selectedBy: session?.selected_by,
    requests: data.requests, copied: data.copied_replies, subagents: asRow(data.subagents)?.count,
    models: models.map((row) => asRow(row)?.model).sort(), reasons: reasons.map((row) => asRow(row)?.code),
  };
}

test("cost shows no marker of a log field, a file name or a folder name, for Claude and Codex", async (t) => {
  const w = makeWorld(t);
  plantCostLogs(...defaultRoots(w.sb), FIXTURE_DATE);
  const claude = shortIdOf("claude", COST_CLAUDE);
  const codex = shortIdOf("codex", COST_CODEX);
  const sessions: readonly { args: readonly string[]; env?: Record<string, string>; cwd?: string }[] = [
    { args: [COST_CLAUDE] }, { args: [claude] }, { args: [COST_CODEX] }, { args: [COST_CHILD] }, { args: [COST_OLD_CODEX] },
    { args: [], env: { CLAUDE_CODE_SESSION_ID: COST_CLAUDE } }, { args: [], env: { CODEX_THREAD_ID: COST_CHILD } },
    { args: [], cwd: COST_CWD },
  ];
  for (const { args, env, cwd } of sessions) {
    for (const command of ["cost", "usage"].slice(0, args.length === 0 ? 1 : 2)) {
      for (const format of ["json", "text"]) {
        const where = `${command} ${args.join(" ")} ${format} ${JSON.stringify(env ?? cwd ?? "")}`;
        const run = await runCost(w, [command, ...args, "--format", format], env, cwd);
        assert.equal(run.code, 0, `${where}: ${run.stdout.slice(0, 200)}`);
        assertPrivate(w, run, where);
      }
    }
  }

  // The answers come from rows that were read, else a clean output would prove nothing.
  const read = async (id: string) => costRead((await runCost(w, ["cost", id, "--format", "json"])).stdout);
  const lead = await read(COST_CLAUDE);
  assert.deepEqual([lead.folder, lead.copied, lead.subagents, lead.models], ["webapp", 2, 1, ["claude-sonnet-5-6", "other"]]);
  for (const code of ["web_calls", "unknown_price", "relayed_replies", "bad_rows"]) assert.ok(lead.reasons.includes(code), code);
  const thread = await read(COST_CODEX);
  assert.deepEqual([thread.folder, thread.subagents, thread.models], ["webapp", 1, ["gpt-6.1-sol", "other"]]);
  assert.ok(thread.reasons.includes("bad_rows"));
  assert.equal((await read(COST_CHILD)).root, codex);
  assert.ok((await read(COST_OLD_CODEX)).reasons.includes("old_log_format"));
});

test("cost shows a folder and a model name only in their cleaned and cut form", async (t) => {
  const w = makeWorld(t);
  const [root] = defaultRoots(w.sb);
  const long = "m".repeat(40);
  const cwd = `/Users/${CANARY}/my app\u001b[31m\u202eé${"x".repeat(100)}`;
  const reply = (key: string, model: string) => costReply(key, COST_AT, { cwd }, { model });
  plant(join(root, folderKey(cwd), `${COST_CLAUDE}.jsonl`), jsonLines([
    reply("dated", `${CANARY}/deep/claude-sonnet-5-6-20260101`), reply("long", `${CANARY}/${long}`),
    reply("path", `/Users/${CANARY}/claude-opus-5-6`),
  ]), NOW - HOUR_MS);
  const folder = `my?app??31m??${"x".repeat(51)}`;

  const json = await runCost(w, ["cost", COST_CLAUDE, "--format", "json"]);
  assertPrivate(w, json, "json");
  const read = costRead(json.stdout);
  assert.deepEqual([read.folder, read.models], [folder, ["claude-sonnet-5-6", long, "other"]]);

  const text = await runCost(w, ["cost", COST_CLAUDE]);
  assertPrivate(w, text, "text");
  assert.match(text.stdout, /^[\x20-\x7e\n]*$/);
  assert.ok(text.stdout.includes(`${folder.slice(0, 37)}...`) && !text.stdout.includes(folder.slice(0, 41)), text.stdout);
  assert.ok(text.stdout.includes(`${long.slice(0, 19)}...`) && !text.stdout.includes(long.slice(0, 23)), text.stdout);
});

interface CostFailure {
  readonly code: string;
  readonly args: readonly string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
  // The answer lists sessions, with folder names from their logs.
  readonly list?: true;
}

function link(target: string, path: string): void {
  mkdirSync(dirname(assertGuarded(path)), { recursive: true });
  symlinkSync(target, path);
}

test("each failure of cost that a log can cause shows no marker, path, full ID or argument", async (t) => {
  const w = makeWorld(t);
  const [claude, codex] = defaultRoots(w.sb);
  plantCostLogs(claude, codex, FIXTURE_DATE);
  const mtime = NOW - HOUR_MS;
  const [both, packed, kimi, linked, absent] = [costUuid(5), costUuid(6), costUuid(7), costUuid(8), costUuid(99)];
  const rollout = (id: string) => join(...COST_DAY, `rollout-${CANARY}-${id}.jsonl`);
  // One ID for both agents.
  plant(join(claude, folderKey(COST_CWD), `${both}.jsonl`), jsonLines([costReply("both", COST_AT)]), mtime);
  plant(join(codex, rollout(both)), costCodexLog({ id: both }, COST_AT), mtime);
  plant(join(codex, `${rollout(packed)}.zst`), CANARY, mtime);
  const wire = join(w.sb.home, ".kimi-code", "sessions", "wd_project_012345abcdef", `session_${kimi}`, "agents", "main", "wire.jsonl");
  plant(wire, `${CANARY}\n`, mtime);
  chmodSync(wire, 0o600);

  const target = w.sb.path(`target-${CANARY}`);
  plant(join(target, `${CANARY}.jsonl`), CANARY, mtime);
  const file = join(target, `${CANARY}.jsonl`);
  const roots = (name: string) => w.sb.path(`${name}-${CANARY}`);
  const [empty, hidden, hiddenCodex, unsafe, unsafeCodex] =
    [roots("empty"), roots("hidden"), roots("hidden-codex"), roots("unsafe"), roots("unsafe-codex")];
  mkdirSync(empty);
  link(target, join(hidden, `-work-${CANARY}`));
  link(target, join(hiddenCodex, "2026", "11", "04"));
  link(file, join(unsafe, folderKey(COST_CWD), `${linked}.jsonl`));
  link(file, join(unsafeCodex, rollout(linked)));

  const elsewhere = `/Users/${CANARY}/elsewhere`;
  const cases: readonly CostFailure[] = [
    { code: "usage_error", args: [`/Users/${CANARY}/log.jsonl`] },
    { code: "usage_error", args: [], env: { CLAUDE_CODE_SESSION_ID: CANARY } },
    { code: "usage_error", args: [], env: { CODEX_THREAD_ID: CANARY } },
    { code: "session_not_found", args: [absent] },
    { code: "session_not_found", args: [], env: { CLAUDE_CODE_SESSION_ID: absent } },
    { code: "session_not_found", args: [], env: { CODEX_SESSION_ID: absent } },
    { code: "session_not_found", args: ["--codex-root", empty], cwd: elsewhere, list: true },
    { code: "session_ambiguous", args: [both], list: true },
    { code: "session_ambiguous", args: [], env: { CLAUDE_CODE_SESSION_ID: both, CODEX_THREAD_ID: both }, list: true },
    { code: "search_incomplete", args: [absent, "--claude-root", hidden], list: true },
    { code: "search_incomplete", args: [absent, "--codex-root", hiddenCodex], list: true },
    { code: "log_root_unusable", args: [absent, "--claude-root", `${CANARY}/relative`] },
    { code: "log_root_unusable", args: [], env: { CODEX_HOME: CANARY } },
    { code: "session_unreadable", args: [linked, "--claude-root", unsafe] },
    { code: "session_unreadable", args: [linked, "--codex-root", unsafeCodex] },
    { code: "session_unreadable", args: [packed] },
    { code: "agent_not_supported", args: [shortIdOf("kimi", kimi)] },
  ];
  for (const { code, args, env, cwd, list } of cases) {
    for (const format of ["json", "text"]) {
      const where = `${code} ${args.join(" ")} ${format} ${JSON.stringify(env ?? "")}`;
      const run = await runCost(w, ["cost", ...args, "--format", format], env, cwd);
      assert.equal(run.code, code === "usage_error" ? 2 : 1, `${where}: ${run.stdout.slice(0, 200)}`);
      assertPrivate(w, run, where);
      if (format === "text") continue;
      const error = asRow(jsonObject(run.stdout).error);
      assert.equal(error?.code, code, where);
      const rows = error?.sessions;
      assert.equal(Array.isArray(rows) && rows.length > 0, list === true, `${where}: list`);
    }
  }
});

// Each entry below `root`, with its mode, its write time and its content.
function treeOf(root: string): readonly string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map((name) => {
    const path = join(root, name);
    const info = lstatSync(path);
    const body = info.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex")
      : info.isSymbolicLink() ? readlinkSync(path) : "folder";
    return `${name} ${info.mode} ${info.mtimeMs} ${body}`;
  });
}

test("cost leaves the logs, the data folder and the home as they were, with and without a data folder", async (t) => {
  const w = makeWorld(t);
  plantCostLogs(...defaultRoots(w.sb), FIXTURE_DATE);
  const linked = costUuid(8);
  const [claude] = defaultRoots(w.sb);
  link(join(claude, "nowhere"), join(claude, folderKey(COST_CWD), `${linked}.jsonl`));
  const commands: readonly (readonly [code: number, args: readonly string[]])[] = [
    [0, ["cost", COST_CLAUDE]], [0, ["usage", COST_CODEX, "--format", "json"]], [1, ["cost", costUuid(99)]], [1, ["cost", linked]],
  ];
  const assertNothingChanged = async (state: string): Promise<void> => {
    const before = treeOf(w.sb.root);
    for (const [code, args] of commands) {
      assert.equal((await runCost(w, args)).code, code, `${state}: ${args.join(" ")}`);
      assert.equal(runChild(args, costEnv(w.sb), "").code, code, `${state}, child: ${args.join(" ")}`);
    }
    assert.deepEqual(treeOf(w.sb.root), before, state);
  };

  await assertNothingChanged("no data folder");
  assert.equal(existsSync(w.sb.dataDir), false);

  assert.equal((await runCost(w, ["collect"])).code, 0);
  assert.ok(existsSync(w.sb.dataDir), "collect made the data folder");
  await assertNothingChanged("with a data folder");
  // The share came from the data folder, so cost did read it.
  const shares = asRow(jsonObject((await runCost(w, ["cost", COST_CLAUDE, "--format", "json"])).stdout).data)?.week_shares;
  assert.ok(Array.isArray(shares) && asRow(shares[0])?.reason !== "not_collected", JSON.stringify(shares));
});

test("cost starts no process and reaches no network module, for a session and for a failure", (t) => {
  const box = makeSandbox(t);
  plantCostLogs(...defaultRoots(box), FIXTURE_DATE);
  const env = { ...costEnv(box), PATH: box.path("bin") };
  const commands: readonly (readonly [code: number, args: readonly string[]])[] = [
    [0, ["cost", COST_CLAUDE]], [0, ["usage", COST_CODEX, "--format", "json"]], [1, ["cost", costUuid(99)]],
  ];
  for (const [index, [code, args]] of commands.entries()) {
    // The guard of the child also fails it on a network call.
    const { result, starts } = observeStarts(box, `cost-${index}`, (observer) => runChild(args, env, "", [observer]));
    assert.deepEqual(starts, [], args.join(" "));
    assert.deepEqual([result.code, result.stderr], [code, ""], args.join(" "));
  }
});

// ---------------------------------------------------------------------------
// The README and the docs pages
// ---------------------------------------------------------------------------

// The manual is the README and each page in docs/, read as one text.
function manualText(): string {
  const pages = readdirSync(join(REPO, "docs")).filter((name) => name.endsWith(".md")).sort();
  assert.ok(pages.length > 0, "docs/ has pages");
  return [join(REPO, "README.md"), ...pages.map((name) => join(REPO, "docs", name))]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
}

test("README and docs: they name every command, every error code and the limits of what tokenmeter counts", () => {
  const text = manualText();
  for (const command of ["collect", "status", "usage", "sessions", "tasks sync", "tasks", "estimate", "doctor", "record", "statusline", "hud", "config", "config app_server off", "cost"]) {
    assert.ok(text.includes(`tokenmeter ${command}`), `the command ${command}`);
  }
  for (const code of ERROR_CODES) assert.ok(text.includes(code), `the error code ${code}`);
  for (const code of REASON_CODES) assert.ok(text.includes(code), `the reason code ${code}`);
  for (const phrase of [
    "Node 22.0", "no credentials", "five_hour", "seven_day", "Opus", "Sonnet", "Claude Desktop", "TOKENMETER_DATA_DIR",
    "codex app-server", "on by default", "npm run build",
  ]) {
    assert.ok(text.includes(phrase), phrase);
  }
  // The second use names no program: the status line command is a placeholder.
  assert.ok(text.includes("{ tokenmeter record 2>/dev/null || cat; } | { <your status line command>; }"));
  assert.ok(text.includes("tokenmeter collect"), "the schedule line");
});

// The tool whose usage files an earlier build read. A text that names it now sends
// a reader to a source that tokenmeter does not have.
const OLD_TOOL = /subswitch/i;

test("no source, help text, README, security page or docs page names the old tool", () => {
  const help = [null, ...Object.keys(COMMANDS).filter(isCommandName)]
    .map((topic): readonly [string, string] => [`help ${topic ?? ""}`, renderHelp(topic)]);
  const groups = [
    readAll(filesUnder(join(REPO, "src"))), help, readAll([join(REPO, "README.md")]),
    readAll([join(REPO, "SECURITY.md")]), readAll(filesUnder(join(REPO, "docs"))),
  ];
  for (const group of groups) assert.ok(group.length > 0 && group.every(([, text]) => text !== ""), "there is text to read");

  assert.deepEqual(groups.flat().filter(([, text]) => OLD_TOOL.test(text)).map(([name]) => name), []);

  // A released entry says what its release did, so it stays as it is. Above the last
  // of them, one line may name the tool: a user of its folders must know what stopped.
  const changelog = readFileSync(join(REPO, "CHANGELOG.md"), "utf8");
  const released = changelog.indexOf("\n## 0.19.0 ");
  assert.ok(released > 0, "the changelog has the 0.19.0 entry");
  assert.ok(changelog.slice(0, released).split("\n").filter((line) => OLD_TOOL.test(line)).length <= 1);
});

test("the docs and the 0.4.0 notes describe proxy counts, the re-read and the mixed source", () => {
  const manual = manualText();
  const changelog = readFileSync(join(REPO, "CHANGELOG.md"), "utf8");
  const notes = changelog.split("\n## ").find((section) => section.startsWith("0.4.0\n"));
  assert.ok(notes !== undefined, "the 0.4.0 section exists");
  for (const term of ["proxy", "re-read", "`rev`", "`mixed`"]) {
    assert.ok(manual.includes(term), `docs: ${term}`);
    assert.ok(notes.includes(term), `0.4.0: ${term}`);
  }
});

test("a Grok session is read with no change, no chat file opened and no text of it kept", async (t) => {
  const sb = makeSandbox(t);
  const home = join(sb.home, ".grok");
  const group = `%2Fwork%2F${CANARY}`;
  const id = `${CANARY}-id`;
  const use = { inputTokens: 100, outputTokens: 10 };
  const usage = JSON.stringify({
    sessionId: id, title: CANARY,
    turns: [{
      turnId: `${CANARY}-turn`, turnNumber: 1, endedAt: "2026-11-02T09:00:00Z", ...use, prompt: CANARY,
      primaryModelId: `/${CANARY}/model`, modelUsage: { [`${CANARY}@example.test`]: use },
    }],
  });
  const files: Readonly<Record<string, string>> = {
    "usage.json": usage,
    "summary.json": JSON.stringify({ session_summary: CANARY, info: { cwd: `/work/${CANARY}` } }),
    "updates.jsonl": `{"text":"${CANARY}"}\n`,
    "chat_history.jsonl": `{"text":"${CANARY}"}\n`,
    "meta.json": JSON.stringify({ title: CANARY }),
  };
  for (const folder of [join(home, "sessions", group, id), join(home, "agent-host", "sessions", id)]) {
    mkdirSync(folder, { recursive: true, mode: 0o755 });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text, { mode: 0o644 });
  }
  const broken = join(home, "sessions", group, `${CANARY}-broken`);
  mkdirSync(broken, { mode: 0o755 });
  writeFileSync(join(broken, "usage.json"), `{ ${CANARY}`, { mode: 0o644 });
  const contents = (): string => (readdirSync(home, { recursive: true }) as string[]).sort().map((name) => {
    const path = join(home, name);
    const info = lstatSync(path);
    const bytes = info.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "";
    return `${name} ${info.mode} ${info.size} ${info.mtimeMs} ${info.ctimeMs} ${bytes}`;
  }).join("\n");
  const before = contents();
  const opened = new Set<string>();
  const fromDisk = fs.openSync;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const path = String(args[0]);
    if (path.startsWith(`${home}/`)) opened.add(basename(path));
    return fromDisk(...args);
  });
  syncBuiltinESMExports();

  const outputs: string[] = [];
  try {
    for (const args of [["collect"], ["status"], ["usage"], ["doctor"]]) {
      const io: CliIo = {
        stdin: Readable.from([]), stdout: { write: (text) => outputs.push(text) },
        stderr: { write: (text) => outputs.push(text) },
        env: sb.env, platform: "linux", homeDir: sb.home, deps: DEPS, zone: UTC, budget: DEFAULT_BUDGET,
      };
      assert.equal(await runCli(args, io), 0, args.join(" "));
    }
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }

  assert.equal(countersOf(outputs[0] ?? "").counted, 1);
  assert.deepEqual([...opened].sort(), ["summary.json", "usage.json"]);
  assert.equal(contents(), before);
  const kept = readdirSync(sb.dataDir).map((name) => readFileSync(join(sb.dataDir, name), "utf8"));
  assert.ok(kept.some((text) => text.includes('"grok|other"')), "the use is stored");
  for (const text of [...outputs, ...kept]) assert.equal(text.includes(CANARY), false);
});

// A message of Devin with the marker in each text field. A model name with the shape
// of a name shows by design, so no model here has both that shape and the marker.
function devinMessage(id: string, output: number, metadata: object = {}, metrics: object = {}, message: object = {}): string {
  return JSON.stringify({
    message_id: `${CANARY}-message`, role: "assistant", content: `${CANARY} reply text`,
    thinking: { thinking: CANARY_TEXT, signature: CANARY },
    tool_calls: [{ id: `${CANARY}-call`, name: CANARY, arguments: { path: `/work/${CANARY}/file`, command: CANARY_TEXT } }],
    tool_call_id: `${CANARY}-call`,
    [CANARY]: CANARY_TEXT,
    metadata: {
      request_id: `${CANARY}-${id}`, generation_model: "swe-test", created_at: `${FIXTURE_DATE}T09:00:00Z`,
      title: CANARY_TEXT, cwd: `/work/${CANARY}`, session_id: `${CANARY}-session`, finish_reason: CANARY, [CANARY]: CANARY_TEXT,
      metrics: {
        input_tokens: 10, output_tokens: output, cache_read_tokens: 3, cache_creation_tokens: 2, [CANARY]: CANARY_TEXT,
        ...metrics,
      },
      ...metadata,
    },
    ...message,
  });
}

// Each gives no count: a long ID, a bad count, a bad check, a bad time, and two bad types.
const DEVIN_REFUSED = [
  devinMessage("long", 1, { request_id: CANARY.repeat(20) }),
  devinMessage("count", 1, {}, { input_tokens: CANARY }),
  devinMessage("check", 1, {}, { context_input_tokens: CANARY }),
  devinMessage("time", 1, { created_at: CANARY }),
  devinMessage("role", 1, {}, {}, { role: { [CANARY]: CANARY } }),
  devinMessage("shape", 1, {}, {}, { metadata: CANARY }),
];
const DEVIN_OTHER_ROLES = [
  JSON.stringify({ message_id: CANARY, role: "user", content: `${CANARY} question` }),
  JSON.stringify({ role: "tool", content: CANARY_TEXT, tool_call_id: `${CANARY}-call` }),
  JSON.stringify({ role: CANARY_TEXT, content: CANARY_TEXT }),
];

test("no text, ID, title, folder name or path of a Devin database or folder store is stored or printed", async (t) => {
  const w = makeWorld(t);
  const { sb } = w;
  const dataHome = sb.path(`${CANARY}-data-home`);
  const own = sb.path(`${CANARY}-own`);
  const env = { ...sb.env, XDG_DATA_HOME: dataHome, DEVIN_SESSIONS_DIR: own, TZ: "UTC" };
  const database = join(dataHome, "devin", "cli", "sessions.db");
  makeDevinDb(database, [
    devinMessage("db-plain", 5),
    devinMessage("db-spaced", 7, { generation_model: CANARY_TEXT }),
    devinMessage("db-path", 9, { generation_model: `/${CANARY}/model` }),
    devinMessage("db-waiting", 1, {}, { input_tokens: undefined, output_tokens: undefined }),
    ...DEVIN_REFUSED,
    ...DEVIN_OTHER_ROLES,
    `{"role":"assistant","content":"${CANARY}`,
    JSON.stringify(CANARY),
    Buffer.from(CANARY),
  ]);
  changeDevinDb(database, `UPDATE sessions SET model = '${CANARY}'; UPDATE message_nodes SET metadata = '${CANARY}'`);
  utimesSync(database, (NOW - 2 * HOUR_MS) / 1000, (NOW - 2 * HOUR_MS) / 1000);
  const node = (id: unknown, message: string, kind = "node"): string => JSON.stringify({
    kind, at: CANARY, [CANARY]: CANARY_TEXT,
    node: { id, parent_id: CANARY, metadata: { title: CANARY }, message: JSON.parse(message) as unknown },
  });
  const folder = join(own, "cli", "sessions", `${CANARY}-folder`);
  plant(join(folder, "log.jsonl"), [
    node(1, devinMessage("log-plain", 11)),
    node(`${CANARY}-node`, devinMessage("log-mail", 13, { generation_model: `${CANARY}@example.test` })),
    ...["tool_call_state", "live_row", "subagent_head", CANARY].map((kind) => node(2, devinMessage(kind, 1), kind)),
    ...[...DEVIN_REFUSED, ...DEVIN_OTHER_ROLES].map((message, index) => node(3 + index, message)),
    `{"kind":"node","node":"${CANARY}`,
    JSON.stringify(CANARY),
    "",
  ].join("\n"), NOW - HOUR_MS);
  plant(join(folder, "meta.json"), JSON.stringify({ title: CANARY }), NOW - HOUR_MS);
  plant(join(folder, `${CANARY}.txt`), CANARY_TEXT, NOW - HOUR_MS);

  const assertNoMarker = (run: Output, where: string): void => {
    assert.doesNotMatch(run.stdout, /canary/i, `${where}: stdout`);
    assert.doesNotMatch(run.stderr, /canary/i, `${where}: stderr`);
    for (const file of filesUnder(sb.dataDir)) {
      const name = relative(sb.dataDir, file);
      assert.doesNotMatch(name, /canary/i, `${where}: file name`);
      assert.doesNotMatch(readFileSync(file, "utf8"), /canary/i, `${where}: ${name}`);
    }
  };

  // The commit stops after its journal is in place: no file takes its new name.
  const fromDisk = fs.renameSync;
  let journaled = false;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (journaled) throw Object.assign(new Error("commit stopped"), { code: "EACCES" });
    journaled = to === join(sb.dataDir, JOURNAL_FILE);
    return fromDisk(from, to);
  });
  syncBuiltinESMExports();
  let stopped: Output;
  try {
    stopped = await runHere(w, { name: "collect (stopped)", args: ["collect"], stdin: "" }, DEPS, env);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(stopped.code, 1);
  assert.ok(existsSync(join(sb.dataDir, JOURNAL_FILE)), "the journal is in place");
  const staged = filesUnder(sb.dataDir).filter((file) => file.endsWith(".tmp"));
  assert.ok(staged.some((file) => readFileSync(file, "utf8").includes('"devin"')), "the journal holds the Devin use");
  assertNoMarker(stopped, "collect (stopped)");

  // Each command in a child process of its own, so that all of its error output is seen.
  const run = (args: readonly string[]): Output => {
    const done = runChild(args, env, "", [clockAt(NOW)]);
    assertNoMarker(done, args[0] ?? "");
    return done;
  };
  const outputs = new Map<string, Record<string, unknown>>();
  for (const command of ["collect", "status", "usage", "doctor"]) {
    const done = run([command]);
    assert.deepEqual([done.code, done.stderr], [0, ""], command);
    const data = asRow(jsonObject(done.stdout).data);
    assert.ok(data !== null, command);
    outputs.set(command, data);
  }
  // Only usage with a session has a text form. No ID of Devin names a session that it can show.
  for (const id of [`${CANARY}-session`, `${CANARY}-folder`, `${CANARY}-db-plain`]) {
    for (const format of ["text", "json"]) assert.notEqual(run(["usage", id, "--format", format]).code, 0, `${format} ${id}`);
  }

  // Both stores were read: a store that was not read would pass with no worth.
  const days = loadDayRows(sb.dataDir, DEPS);
  assert.ok(days.ok);
  assert.deepEqual(days.value.get(FIXTURE_DATE)?.routes.get("devin"), [50, 10, 0, 15, 5 + 7 + 9 + 11 + 13]);
  const rowsOf = (value: unknown) => (Array.isArray(value) ? value.map(asRow) : []);
  const devinOf = (rows: unknown) => rowsOf(rows).find((row) => row?.id === "devin");
  for (const command of ["status", "usage"]) {
    const data = outputs.get(command);
    const use = devinOf(asRow(asRow(data?.rolling)?.d1)?.providers);
    assert.deepEqual([use?.out, use?.uncounted], [45, true], command);
    // The broken line of the log has no time, so the sign has the time of its file.
    assert.equal(devinOf(data?.limits)?.last_uncounted_at, NOW - HOUR_MS, command);
  }
  assert.deepEqual(outputs.get("doctor")?.devin,
    { reason: null, stores: [{ kind: "database", state: "ok" }, { kind: "sessions", state: "ok" }] });
});
