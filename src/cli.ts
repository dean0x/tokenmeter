// The tokenmeter commands (plan 3.5, 3.6, 3.10).
//
//   collect       lock, scan, Codex samples, task freeze, status.json
//   sessions      context use from recent local logs; no data folder
//   status        the snapshot plus the latest Claude quota, and the days, weeks
//                 and months of days.json; no scan
//   usage         the same, with every model
//   tasks sync    task windows and open items from stdin; a folder collision
//                 also gives one fixed warning line on stderr
//   tasks sync-source <name>  replace the task windows and open items of one source
//   tasks         the tasks of the snapshot
//   estimate      estimates for the open items on stdin
//   doctor        counters and state: no text from a source reaches the output
//   config        reads or sets switches
//   record        the statusline filter (the bin runs it without this module)
//   statusline    stores the rate limits as record does, then prints one short
//                 line (the bin runs it without this module)
//   --help        the help of the program or of one command, as plain text
//   --version     the package version, as plain text
//
// Help and version read no input and do not touch the data folder.
// cost, and usage with a session, print text unless --format asks for JSON.
// JSON output uses one envelope: {schema, ok, data} or
// {schema, ok:false, error:{code, hint}}. The hints are fixed. Exit code: 0 for
// ok, 2 for usage_error, 1 for any other error. Only a config write prints its
// data folder. No command prints source text or the text of a failure.

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  BACKFILL_BUDGET_MS,
  EARLIEST_TIME_MS,
  MADE_TASKS_FILE,
  type ErrorCode,
  type ErrorRecord,
  type Result,
  SCHEMA_ID,
  STATUS_OUTPUT_MAX_BYTES,
  SYNC_MAX_BYTES,
  TASK_HISTORY_MAX,
  err,
  errorRecord,
  ok,
  PROVIDERS_REGISTRY,
  refreshableIds,
  isLabel,
  isMadeLabel,
  isTranscriptId,
  windowId,
} from "./core.ts";
import { type AccountUsage, readAccountUsage } from "./account-usage.ts";
import { type BucketRow, type CollectState, loadBucketRows, periodSlots, readAnalysis } from "./analysis.ts";
import {
  COMMANDS,
  HELP_FLAGS,
  VERSION_FLAGS,
  type CommandName,
  type FlagName,
  isCommandName,
  isFlagName,
  renderHelp,
} from "./commands.ts";
import { type SessionCost, countSessionCost } from "./cost.ts";
import type { CreateZstd } from "./packed-lines.ts";
import { type CostAgent, type SearchInput, rootsOf as logRootsOf } from "./cost-files.ts";
import { type FindFailure, SEARCH_VARIABLES, findCostSession } from "./cost-session.ts";
import { type CostError, type ShareReason, type WeekShare, costData, costError, costErrorText, costText } from "./cost-text.ts";
import { pctOfWeek } from "./estimator.ts";
import { isConfigKey, isSwitchSetting, readSwitch, readSwitches, writeSwitch, type ConfigKey, type SwitchSetting } from "./config.ts";
import {
  type CollectBudget,
  type CollectError,
  type CollectInput,
  type CollectReport,
  type CollectRoots,
  type MadeMode,
  DEFAULT_BUDGET,
  collectLocked,
  localRootStateOf,
  refreshCollectLock,
  rootStateOf,
  withCollectLock,
} from "./collect.ts";
import { DayRows, localDateOf } from "./days.ts";
import { type DevinInput, devinReasonOf, devinStatesOf } from "./devin-pass.ts";
import { devinFolders, devinPlaces } from "./devin-store.ts";
import {
  type EstimateLogRead,
  type MonthAccess,
  type ProviderLogLine,
  appendEstimateLines,
  appendProviderEstimateLines,
  pruneEstimateLog,
  readEstimateLog,
  readProviderEstimateLog,
} from "./estimate-log.ts";
import { type EstimateLogLine, estimateFromSignals, keepTime } from "./estimator.ts";
import {
  type FsDeps,
  type Lock,
  defaultDeps,
  existingDataDir,
  prepareDataDir,
  resolveDataDirPath,
} from "./fsafe.ts";
import { judgeProvider, readLimitsState, readProviderLimits } from "./limits-store.ts";
import { loadMadeRecords, madeWindows, sessionWindows } from "./made-tasks.ts";
import { packageVersion } from "./package-version.ts";
import { type Zone, localZone } from "./periods.ts";
import { poolFromEnv } from "./pool.ts";
import { PRICE_RULE } from "./prices.ts";
import { otherEstimates, readTaskSamples, taskEstimateContext } from "./provider-estimates.ts";
import { type LatestQuotas, type QuotaWriteReport, readLatestQuota, readLatestQuotas, storeCodexQuota } from "./quota.ts";
import { recordMain } from "./record.ts";
import { type LimitJson, type RollingJson, limitsOf, rollingOf } from "./rolling.ts";
import { PERIODS_FRAME_BYTES, type PeriodsJson, type Weekday, firstWeekdayOf, isWeekday, periodsOf, systemLocale } from "./rollup.ts";
import { type SessionRoots, readSessions, renderSessions } from "./sessions.ts";
import { statuslineMain } from "./statusline.ts";
import {
  type BuiltStatus,
  type Counters,
  type PricesJson,
  type Snapshot,
  type StatusData,
  type StatusOutputData,
  buildStatus,
  calibrationsOf,
  claudeQuotaJson,
  countersOf,
  estimateJson,
  fitModelRows,
  overlayCodexAccount,
  overlayLatestQuota,
  pricesJson,
  progressPercent,
  DEVIN_UNREAD,
  readSnapshot,
  withTopModels,
  writeSnapshot,
} from "./status.ts";
import {
  FILE_CAPS,
  STORE_FILE,
  type StoreError,
  crossDayClaudeKeys,
  grokFileCount,
  fileKeyOf,
  horizonStartMs,
  loadDayRows,
  openVersioned,
  readJson,
} from "./store.ts";
import {
  TASK_ARCHIVE_FILE,
  TASK_HISTORY_FILE,
  type StoredTasks,
  type TaskEntry,
  type TaskHistory,
  type TaskWindow,
  attribute,
  collisionWarning,
  freezeTasks,
  loadTaskHistory,
  loadTaskWindows,
  parseEstimateInput,
  sync,
} from "./tasks.ts";

// ---------------------------------------------------------------------------
// Input and output
// ---------------------------------------------------------------------------

export interface CliOutput {
  write(text: string): unknown;
}

// Everything the commands touch from outside. Tests pass fakes.
export interface CliIo {
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly stdout: CliOutput;
  // Only for a warning line of fixed text. Errors go to stdout as JSON.
  readonly stderr: CliOutput;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
  readonly homeDir: string;
  readonly deps: FsDeps;
  readonly zone: Zone;
  readonly budget: CollectBudget;
  // The locale that sets the first day of the week when no flag does. Defaults to
  // the locale of the process.
  readonly locale?: string;
  // The current folder, for cost with no session. It can throw: a shell can stand in a deleted folder.
  readonly cwd?: () => string;
  // The zstd decoder, for cost. Null: a Node with none. Defaults to the one of this Node.
  readonly zstd?: CreateZstd | null;
}

const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

// Some failures of cost also list sessions, for the person to choose one.
type Failure = ErrorRecord & Pick<CostError, "sessions">;

const exitOf = (code: ErrorCode): number => code === "usage_error" ? EXIT_USAGE : EXIT_ERROR;

function errorBody({ code, hint, sessions }: Failure): Failure {
  return sessions === undefined ? { code, hint } : { code, hint, sessions };
}

// Write the JSON result and return its exit code.
function emit(out: CliOutput, result: Result<unknown, Failure>): number {
  const body = result.ok
    ? { schema: SCHEMA_ID, ok: true, data: result.value }
    : { schema: SCHEMA_ID, ok: false, error: errorBody(result.error) };
  out.write(`${JSON.stringify(body)}\n`);
  return result.ok ? 0 : exitOf(result.error.code);
}

function fail(code: ErrorCode): Result<never, ErrorRecord> {
  return err(errorRecord(code));
}

// The hint for an unknown command or flag also names the help.
const UNKNOWN_HINT = `${errorRecord("usage_error").hint} Run tokenmeter --help.`;

function unknownArgument(): Result<never, ErrorRecord> {
  return err({ code: "usage_error", hint: UNKNOWN_HINT });
}

// Reads stdin to its end, up to `capBytes`. More than that is a usage error.
async function readBounded(stream: AsyncIterable<Buffer | string>, capBytes: number): Promise<Result<string, ErrorRecord>> {
  const parts: Buffer[] = [];
  let size = 0;
  let chunks = 0;
  try {
    for await (const chunk of stream) {
      const part = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      size += part.length;
      chunks += 1;
      // A chunk is at least one byte, so the loop ends within the cap.
      if (size > capBytes || chunks > capBytes + 1) return fail("usage_error");
      parts.push(part);
    }
  } catch {
    return fail("internal_error");
  }
  return ok(Buffer.concat(parts, size).toString("utf8"));
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const MAX_ARGS = 16;

interface SwitchUpdate {
  readonly key: ConfigKey;
  readonly setting: SwitchSetting;
}

// The bin runs these commands without this module. Only their help comes from here.
type BinCommand = "hud" | "refresh";
type PlainCommand = Exclude<CommandName, "config" | "cost" | "tasks sync-source" | BinCommand>;

type Command =
  | { readonly command: "config"; readonly update: SwitchUpdate | null }
  | { readonly command: "tasks sync-source"; readonly source: string }
  | { readonly command: "cost"; readonly session: string | null }
  | { readonly command: PlainCommand };
type Request =
  | Command
  | { readonly command: "help"; readonly topic: CommandName | null }
  | { readonly command: "version" };
type Parsed = Request & { readonly flags: ReadonlyMap<string, string> };

// A command of two words, for example "tasks sync", is never one argument.
function isPlainWord(word: string): word is PlainCommand {
  return isCommandName(word) && !word.includes(" ") && word !== "cost" && word !== "hud" && word !== "refresh";
}

function commandOf(words: readonly string[]): Command | null {
  const [first, second, value] = words;
  if (first === "config") {
    if (words.length === 1) return { command: "config", update: null };
    if (words.length !== 3 || !isConfigKey(second) || !isSwitchSetting(value)) return null;
    return { command: "config", update: { key: second, setting: value } };
  }
  if (first === "tasks" && second === "sync-source") {
    if (words.length !== 3 || !isLabel(value) || isFlagName(value)) return null;
    return { command: "tasks sync-source", source: value };
  }
  if (first === undefined || words.length > 2) return null;
  if (first === "tasks") {
    if (second === undefined) return { command: "tasks" };
    return second === "sync" ? { command: "tasks sync" } : null;
  }
  // usage with a session is cost of that session, and takes the flags of cost.
  if (first === "cost" || (first === "usage" && second !== undefined)) return { command: "cost", session: second ?? null };
  return second === undefined && isPlainWord(first) ? { command: first } : null;
}

// The command that the help is about. Its own words can be missing or complete.
function topicOf(words: readonly string[]): CommandName | null {
  const name = words.join(" ");
  return isCommandName(name) ? name : commandOf(words)?.command ?? null;
}

// `help` and the version flags stand alone. The help flags also follow a command.
function standaloneOf(argv: readonly string[]): Request | null {
  const [only] = argv;
  if (argv.length !== 1 || only === undefined) return null;
  if (only === "help" || HELP_FLAGS.includes(only)) return { command: "help", topic: null };
  return VERSION_FLAGS.includes(only) ? { command: "version" } : null;
}

// Strict: an unknown command or flag, a flag without a value, a repeated flag
// or a flag that the command does not take gives usage_error.
export function parseArgs(argv: readonly string[]): Result<Parsed, ErrorRecord> {
  if (argv.length > MAX_ARGS) return fail("usage_error");
  const standalone = standaloneOf(argv);
  if (standalone !== null) return ok({ ...standalone, flags: new Map() });
  const words: string[] = [];
  const flags = new Map<FlagName, string>();
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (HELP_FLAGS.includes(token)) {
      help = true;
      continue;
    }
    const sourceName = words.length === 2 && words[0] === "tasks" && words[1] === "sync-source";
    if (sourceName || !token.startsWith("--")) {
      words.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const name = equals === -1 ? token : token.slice(0, equals);
    const value = equals === -1 ? argv[index + 1] : token.slice(equals + 1);
    if (equals === -1) index += 1;
    if (!isFlagName(name)) return unknownArgument();
    if (flags.has(name) || value === undefined || value === "" || (equals === -1 && value.startsWith("--"))) return fail("usage_error");
    flags.set(name, value);
  }
  const command = commandOf(words);
  const name = help ? topicOf(words) : command?.command ?? null;
  if (name === null) return unknownArgument();
  const allowed: readonly FlagName[] = COMMANDS[name].flags;
  if (![...flags.keys()].every((flag) => allowed.includes(flag))) return unknownArgument();
  if (help) return ok({ command: "help", topic: name, flags });
  return command === null ? unknownArgument() : ok({ ...command, flags });
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface Ctx {
  readonly io: CliIo;
  readonly flags: ReadonlyMap<string, string>;
}

function rootsOf(ctx: Ctx): CollectRoots {
  const claude = ctx.flags.get("--claude-root");
  const codex = ctx.flags.get("--codex-root");
  return {
    claude: resolve(claude ?? join(ctx.io.homeDir, ".claude", "projects")),
    codex: resolve(codex ?? join(ctx.io.homeDir, ".codex", "sessions")),
    kimi: resolve(ctx.io.homeDir, ".kimi-code", "sessions"),
    grok: grokHomeOf(ctx.io.env, ctx.io.homeDir),
  };
}

function grokHomeOf(env: CliIo["env"], homeDir: string): string {
  // An absolute GROK_HOME, else the folder ".grok" of the user.
  const set = env["GROK_HOME"];
  return set !== undefined && isAbsolute(set) ? resolve(set) : resolve(homeDir, ".grok");
}

function sessionRootsOf(ctx: Ctx): SessionRoots {
  const { homeDir } = ctx.io;
  return {
    claude: ctx.flags.get("--claude-root") ?? join(homeDir, ".claude", "projects"),
    codex: ctx.flags.get("--codex-root") ?? join(homeDir, ".codex", "sessions"),
    kimi: join(homeDir, ".kimi-code", "sessions"),
  };
}

// The data folder, checked. A command that only reads does not create it: a
// folder that is not there yet means nothing was collected.
function dataDirOf(ctx: Ctx, create: boolean): Result<string, ErrorRecord> {
  const { io } = ctx;
  const path = resolveDataDirPath({
    flag: ctx.flags.get("--data-dir") ?? null,
    env: io.env,
    platform: io.platform,
    homeDir: io.homeDir,
  });
  const prepared = create ? prepareDataDir(path, io.deps) : existingDataDir(path, io.deps);
  if (prepared.ok) return prepared;
  if (!create && prepared.error.code === "not_found") return fail("not_collected");
  const unsafe = prepared.error.code === "data_dir_unsafe" || prepared.error.code === "bad_input";
  return fail(unsafe ? "data_dir_unsafe" : "internal_error");
}

// A store error ends the command with its code. A damaged store file also marks
// the snapshot as stopped, so that `status` tells it. That is the only write: no
// store data file changes. A newer store gets no write at all.
function markStopped(dataDir: string, deps: FsDeps): void {
  const current = readSnapshot(dataDir, deps);
  // A snapshot of a newer tokenmeter is left alone.
  if (!current.ok && current.error.code === "store_newer") return;
  // A failed write changes nothing: the command ends with the same error.
  writeSnapshot(dataDir, { stopped: "store_corrupt", data: null, report: null }, deps);
}

function stopOn(dataDir: string, error: StoreError | CollectError, deps: FsDeps): ErrorRecord {
  if (error.code === "store_corrupt") markStopped(dataDir, deps);
  if (error.code === "internal_error" && error.file === MADE_TASKS_FILE) {
    return { code: error.code, hint: `Could not save ${MADE_TASKS_FILE}.` };
  }
  return errorRecord(error.code);
}

// ---------------------------------------------------------------------------
// collect
// ---------------------------------------------------------------------------

const SESSION_LOG_NOTE = "tokenmeter could not read all Claude and Codex log files. A session task waits up to 24 hours for them. Then it finishes with the tokens that tokenmeter could read.";

const ARCHIVE_NOTE = `tokenmeter could not read ${TASK_ARCHIVE_FILE}. If a newer tokenmeter wrote it, update tokenmeter. To repair it, stop scheduled collect runs first. Let the current pass finish. Move the archive out and repair it. Do not replace a new archive with the old one. Merge them first. Put the repaired archive back. Run collect to check it. If the archive passes the check, restart the schedule. Until repair, only ${TASK_HISTORY_FILE} counts. It keeps at most ${TASK_HISTORY_MAX.toLocaleString("en-US")} tasks, and a task that falls out of it is lost.`;

function archiveNote({ archiveError }: TaskHistory): string | null {
  return archiveError === null ? null : ARCHIVE_NOTE;
}

// One text for all the notes that apply. If none applies, there is no key.
function noteField(...notes: ReadonlyArray<string | null>): { readonly note?: string } {
  const shown = notes.filter((note) => note !== null);
  return shown.length === 0 ? {} : { note: shown.join(" ") };
}

// The process module is loaded only for a database that is there.
async function devinInputOf({ env, homeDir }: CliIo): Promise<DevinInput> {
  const places = devinPlaces(env, homeDir);
  const start = places.length === 0 ? null : (await import("./spawn.ts")).runDevinHelper;
  return { places, folders: devinFolders(env, homeDir), start, nodeVersion: process.versions.node };
}

async function collectCommand(ctx: Ctx): Promise<Result<unknown, ErrorRecord>> {
  const { deps } = ctx.io;
  const flag = ctx.flags.get("--backfill-ms");
  let maxBackfillMs = BACKFILL_BUDGET_MS;
  if (flag !== undefined) {
    if (!/^[0-9]{4,6}$/.test(flag)) return fail("usage_error");
    maxBackfillMs = Number(flag);
    if (maxBackfillMs < 1000 || maxBackfillMs > 600_000) return fail("usage_error");
  }
  const age = ctx.flags.get("--min-age");
  if (age !== undefined && !/^\d{1,13}$/.test(age)) return fail("usage_error");
  const minAgeMs = age === undefined ? null : Number(age) * 1_000;
  if (minAgeMs !== null && !Number.isSafeInteger(minAgeMs)) return fail("usage_error");

  const dir = dataDirOf(ctx, true);
  if (!dir.ok) return dir;
  const dataDir = dir.value;
  const devin = await devinInputOf(ctx.io);
  const startMs = minAgeMs === null ? deps.nowMs() : null;
  const result = withCollectLock(dataDir, deps, (lock) => {
    if (minAgeMs !== null) {
      const current = readSnapshot(dataDir, deps);
      if (!current.ok && current.error.code !== "store_corrupt") return fail(current.error.code);
      const data = current.ok ? current.value?.data : null;
      const last = data?.prices?.rule === PRICE_RULE ? data.collect : undefined;
      const now = deps.nowMs();
      if (last !== undefined && (last.state === "ok" || last.state === "counting") &&
          Number.isSafeInteger(last.at) && last.at >= EARLIEST_TIME_MS && last.at <= now && now - last.at <= minAgeMs) {
        return ok({ skipped: true });
      }
    }
    return collectAndPublish(ctx, dataDir, lock, { maxBackfillMs, devin }, startMs ?? deps.nowMs());
  });
  if (result.ok) return result;
  return "hint" in result.error ? err(result.error) : fail(result.error.code);
}

// A stored window or item is synced. In history, both marks identify a made task.
// Null stands for a file that could not be read. An archive that could not be read
// has no entry, so then only the files that tokenmeter can read decide.
function madeModeOf(tasks: StoredTasks | null, history: TaskHistory | null): MadeMode {
  if (tasks !== null && (tasks.windows.length > 0 || tasks.open.length > 0)) return { mode: "clear" };
  if (history === null) return { mode: "make", frozen: null };
  const ids = new Set<string>();
  for (const { label, start, tags } of [...history.archive.entries, ...history.recent.entries]) {
    if (!isMadeLabel(label) || !Object.hasOwn(tags, "made") || tags.made !== "1") return { mode: "clear" };
    ids.add(windowId(label, start));
  }
  return { mode: "make", frozen: ids };
}

// An earlier build says in its report that it did not read all Devin use. The next
// report replaces that one, so the store keeps the time of that pass.
function devinUnreadAt(dataDir: string, deps: FsDeps): { readonly devinUnreadAt?: number } {
  const saved = readSnapshot(dataDir, deps);
  const data = saved.ok ? saved.value?.data : null;
  const skipped = saved.ok ? saved.value?.report?.skipped[DEVIN_UNREAD] ?? 0 : 0;
  return data && skipped > 0 ? { devinUnreadAt: data.collect.at } : {};
}

function collectAndPublish(
  ctx: Ctx, dataDir: string, lock: Lock, limits: Pick<CollectInput, "maxBackfillMs" | "devin">, startMs: number,
): Result<unknown, ErrorRecord> {
  const { deps, zone, budget, homeDir } = ctx.io;
  const tasks = loadTaskWindows(dataDir, deps);
  const history = loadTaskHistory(dataDir, deps);
  const mode = madeModeOf(tasks.ok ? tasks.value : null, history.ok ? history.value : null);
  const repo = mode.mode === "make" && readSwitch(dataDir, "repo_tags", deps) === "on" ? { home: homeDir } : null;
  // With an unreadable task file, only the capture of new spans may touch the session store.
  const made = mode.mode === "make" || (tasks.ok && history.ok) ? { made: { ...mode, repo } } : {};
  const input = { dataDir, roots: rootsOf(ctx), budget, zone, ...limits, ...made, ...devinUnreadAt(dataDir, deps) };
  const scanned = collectLocked(input, deps, lock, startMs);
  if (!scanned.ok) return err(stopOn(dataDir, scanned.error, deps));
  const nowMs = deps.nowMs();
  const quota = storeCodexQuota(dataDir, scanned.value.codexQuota, deps);
  if (!quota.ok) return fail("internal_error");
  // The tokens are saved. A task file that could not be read stops the pass here.
  if (!tasks.ok) return err(stopOn(dataDir, tasks.error, deps));
  if (!history.ok) return err(stopOn(dataDir, history.error, deps));
  const madeIds = mode.mode === "make" ? mode.frozen : null;
  const update = buildPublication(ctx, dataDir, scanned.value, {
    tasks: tasks.value, history: history.value, quota: quota.value, madeIds, lock, scanMs: startMs, nowMs,
  });
  if (!update.ok) return update;
  // A long estimate pass can outlast the lock. Do not overwrite a later snapshot.
  const held = refreshCollectLock(lock, deps);
  if (!held.ok) return fail(held.error.code);
  const published = publishCollect(dataDir, update.value, deps);
  if (!published.ok) return published;
  return ok({
    ...update.value.built.data.collect,
    ...noteField(madeIds !== null && scanned.value.made?.logsUnavailable ? SESSION_LOG_NOTE : null,
      archiveNote(history.value), update.value.conversionNote ?? null, update.value.conversionWaitNote),
    counters: update.value.counters,
    ...published.value,
    days_backfill: scanned.value.backfill,
  });
}

interface PublicationInput {
  readonly tasks: StoredTasks;
  readonly history: TaskHistory;
  readonly quota: QuotaWriteReport;
  readonly madeIds: ReadonlySet<string> | null;
  readonly lock: Lock;
  // The start of the pass. The scan can miss a row that a session writes after it, so
  // the quiet hour of a task counts up to this time.
  readonly scanMs: number;
  readonly nowMs: number;
}

function folderDigests(rows: readonly BucketRow[]): ReadonlyMap<string, string> {
  const folders = new Map<string, string>();
  for (const key of new Set(rows.map((row) => row.folderKey))) folders.set(fileKeyOf(key), key);
  return folders;
}

function conversionWaitNote(count: number, report: CollectReport): string | null {
  if (count === 0) return null;
  const tasks = count === 1 ? "1 old task still needs" : `${count} old tasks still need`;
  if (report.backlogBytes > 0) return `${tasks} a price update because log files are still in the queue.`;
  if (report.made?.logsUnavailable) return `${tasks} a price update because tokenmeter could not read all Claude and Codex log files.`;
  return `${tasks} a price update because the Claude and Codex log listing did not finish.`;
}

function buildPublication(
  ctx: Ctx, dataDir: string, report: CollectReport, { tasks, history, quota, madeIds, lock, scanMs, nowMs }: PublicationInput,
): Result<Publication, ErrorRecord> {
  const { deps, zone } = ctx.io;
  // Read the bucket rows once for the freeze, analysis and period shares.
  const rows = loadBucketRows(dataDir, nowMs, deps);
  if (!rows.ok) return err(stopOn(dataDir, rows.error, deps));
  const saved = madeIds !== null && report.made?.refused === 0 ? loadMadeRecords(dataDir, deps) : null;
  const made = madeIds !== null && saved?.state === "ready" && saved.records.length > 0
    ? madeWindows(saved.records, folderDigests(rows.value), scanMs, madeIds) : { entries: [], skipped: 0 };
  const extraWindows = made.entries.map(({ window }) => window);
  const attributionOnly = new Set(made.entries.filter(({ record }) => record.frozen).map(({ window }) => window));
  const complete = report.backlogBytes === 0;
  const madeCanFreeze = saved?.state === "ready" && report.made?.backlogBytes === 0;
  const madeIncomplete = madeCanFreeze && report.made?.complete === false;
  const canFreeze = madeIds === null ? complete : madeCanFreeze;
  // Collect flushes the one-time Claude and Codex backfill before this call, even if it was cut.
  const convert = complete && !report.sessionListingIncomplete && report.made?.logsUnavailable !== true;
  const frozen = freezeTasks(dataDir, scanMs, canFreeze, deps, {
    lock, conversionZone: zone, ...(convert ? {} : { conversionBefore: localDateOf(zone, horizonStartMs(scanMs)) }),
    extraWindows, attributionOnly, madeIncomplete,
    preloaded: { windows: tasks, history, rows: rows.value },
  });
  if (!frozen.ok) return err(stopOn(dataDir, frozen.error, deps));

  const state: CollectState = complete ? "ok" : "counting";
  const analysis = readAnalysis(dataDir, nowMs, zone, state, rows.value, deps);
  // Made and synced windows never split a row with each other.
  const windows = madeIds === null ? tasks.windows : extraWindows;
  const usage = windows.length === 0 ? [] : attribute(windows, rows.value, periodSlots(analysis));

  const progressPct = progressPercent(report.totalBytes, report.backlogBytes);
  const log = readEstimateLog(dataDir, nowMs, deps);
  const providerLog = readProviderEstimateLog(dataDir, nowMs, deps);
  const providers = providerLimitInputs(dataDir, deps);
  const pool = poolFromEnv(ctx.io.env);
  const built = buildStatus({
    nowMs,
    analysis,
    collectState: state,
    progressPct,
    roots: report.roots,
    usage,
    history: frozen.value.history,
    openItems: tasks.open,
    pool,
    providers,
    providerSamples: readTaskSamples(dataDir, providers, nowMs, deps),
    providerLog: { lines: providerLog.lines, damaged: providerLog.damaged > 0 },
    estimateLog: { lines: log.lines, damaged: log.damaged > 0 },
  });
  const featuresRefused = frozen.value.featuresRefused.windows + frozen.value.featuresRefused.history;
  const counters = countersOf({ report, quota, freeze: frozen.value, featuresRefused, estimateLog: log,
    madeWindowsSkipped: made.skipped, madeReadRefused: saved?.state === "refused",
    madeIncomplete: madeIncomplete ? frozen.value.frozen : 0, archiveRefused: history.archiveError !== null });
  const { conversionNote } = frozen.value;
  return ok({ built, counters, log, providerLog, finished: frozen.value.history, tasks,
    conversionWaitNote: conversionWaitNote(frozen.value.conversionWaiting ?? 0, report),
    ...(conversionNote === undefined ? {} : { conversionNote }) });
}

// What the estimate log did in a collect: lines written, lines refused at the
// cap, lines that failed, month files deleted, and deletes that failed. This is in
// the result of collect only: the snapshot has no counter for it.
interface EstimateLogReport {
  readonly appended: number;
  readonly refused_at_cap: number;
  readonly append_failed: number;
  readonly pruned: number;
  readonly prune_failed: number;
}

interface EstimateLogUpdate {
  // The lines to write, and the read of this pass that says which months it read.
  readonly lines: readonly EstimateLogLine[];
  readonly read: MonthAccess;
  readonly keepAtMs: number | null;
}

// Appends the new lines to the months that this pass read, then prunes the month
// files older than the keep time. A log that could not be read safely has no keep
// time, so it is not pruned.
function updateEstimateLog(dataDir: string, { lines, read, keepAtMs }: EstimateLogUpdate, deps: FsDeps): EstimateLogReport {
  const appended = appendEstimateLines(dataDir, lines, read, deps);
  const pruned = pruneEstimateLog(dataDir, keepAtMs);
  return {
    appended: appended.appended,
    refused_at_cap: appended.full,
    append_failed: appended.failed,
    pruned: pruned.removed,
    prune_failed: pruned.failed,
  };
}

// What collect publishes after it built the status.
interface Publication {
  readonly built: BuiltStatus;
  readonly counters: Counters;
  readonly conversionNote?: string;
  readonly conversionWaitNote: string | null;
  // The read of the estimate log that the status was built with.
  readonly log: EstimateLogRead;
  readonly providerLog: EstimateLogRead<ProviderLogLine>;
  // What the keep rule needs: the finished tasks, and the open items and windows
  // of the last sync.
  readonly finished: readonly TaskEntry[];
  readonly tasks: StoredTasks;
}

// Writes the snapshot, then appends the lines to the estimate log, then prunes it.
// The order matters: a failed snapshot write leaves the log as it was.
function publishCollect(
  dataDir: string,
  { built, counters, log, providerLog, finished, tasks }: Publication,
  deps: FsDeps,
): Result<{ readonly estimate_log: EstimateLogReport; readonly provider_estimate_log: ReturnType<typeof appendProviderEstimateLines> }, ErrorRecord> {
  const written = writeSnapshot(dataDir, { stopped: null, data: built.data, report: counters }, deps);
  if (!written.ok) return fail("internal_error");
  const keepAtMs = keepTime({
    lines: log.lines,
    damaged: log.damaged > 0,
    finished,
    openKeys: tasks.open.map((item) => item.key),
    windows: tasks.windows,
  });
  // A failure here is told in this result only. The snapshot stays, and the next
  // collect writes the same lines again, because they are compared with the log.
  return ok({
    estimate_log: updateEstimateLog(dataDir, { lines: built.logLines, read: log, keepAtMs }, deps),
    provider_estimate_log: appendProviderEstimateLines(dataDir, built.providerLogLines, providerLog, deps),
  });
}

// ---------------------------------------------------------------------------
// status, usage, tasks, estimate
// ---------------------------------------------------------------------------

// The snapshot with data. A folder with no snapshot was never collected; a
// stopped snapshot answers with the code of the stop.
function loadData(ctx: Ctx): Result<{ readonly dataDir: string; readonly snapshot: Snapshot; readonly data: StatusData }, ErrorRecord> {
  const dir = dataDirOf(ctx, false);
  if (!dir.ok) return dir;
  const snapshot = readSnapshot(dir.value, ctx.io.deps);
  if (!snapshot.ok) return fail(snapshot.error.code);
  if (snapshot.value === null) return fail("not_collected");
  const { stopped, data } = snapshot.value;
  if (stopped !== null) return fail(stopped);
  if (data === null) return fail("store_corrupt");
  return ok({ dataDir: dir.value, snapshot: snapshot.value, data });
}

function providerLimitInputs(dataDir: string, deps: FsDeps) {
  return { state: readLimitsState(dataDir, deps), good: readProviderLimits(dataDir, deps), switches: readSwitches(dataDir, deps) };
}

interface Current {
  readonly dataDir: string;
  readonly data: StatusOutputData;
  readonly account: AccountUsage | null;
  readonly devinUnread: boolean;
  readonly quotas: LatestQuotas;
  readonly providers: ReturnType<typeof providerLimitInputs>;
  readonly nowMs: number;
}

function currentStatus(ctx: Ctx): Result<Current, ErrorRecord> {
  const loaded = loadData(ctx);
  if (!loaded.ok) return loaded;
  const { dataDir } = loaded.value;
  const { deps, env, zone } = ctx.io;
  const nowMs = deps.nowMs();
  const quotas = readLatestQuotas(dataDir, nowMs, deps);
  const providers = providerLimitInputs(dataDir, deps);
  const withQuota = overlayLatestQuota(loaded.value.data, quotas, poolFromEnv(env), nowMs, providers);
  const account = readAccountUsage(dataDir, nowMs, deps);
  const { report } = loaded.value.snapshot;
  return ok({
    dataDir, data: overlayCodexAccount(withQuota, account, zone, nowMs), account,
    devinUnread: (report?.skipped[DEVIN_UNREAD] ?? 0) > 0, quotas, providers, nowMs,
  });
}

// The first day of the week: the flag, else the first weekday of the locale.
function weekStartOf(ctx: Ctx): Result<Weekday, ErrorRecord> {
  const flag = ctx.flags.get("--week-start");
  if (flag === undefined) return ok(firstWeekdayOf(ctx.io.locale ?? systemLocale()));
  return isWeekday(flag) ? ok(flag) : fail("usage_error");
}

// A days fault leaves the rest of the status and usage output available.
type DaysFault = Exclude<StoreError["code"], "internal_error">;

type StatusWithRolling = Omit<StatusData, "prices"> & {
  readonly prices: PricesJson;
  readonly rolling: RollingJson | null;
  readonly rolling_error: DaysFault | null;
  readonly limits: readonly LimitJson[];
};

const NULL_PERIODS_BYTES = "null".length;

// The room shared by model rows and periods. The frame has the empty model
// brackets but not the periods value. Count one byte for the line end.
function statusRowsBudget(rest: StatusWithRolling): number {
  const framed = JSON.stringify({ schema: SCHEMA_ID, ok: true,
    data: { ...rest, models: [], periods: null, periods_error: rest.rolling_error } });
  return STATUS_OUTPUT_MAX_BYTES - Buffer.byteLength(framed) + NULL_PERIODS_BYTES - 1;
}

interface PeriodsPart {
  readonly periods: PeriodsJson | null;
  readonly periods_error: DaysFault | null;
}

function periodsPart(
  ctx: Ctx, current: Current, rows: ReturnType<typeof loadDayRows>, shaped: StatusWithRolling, weekStart: Weekday,
  maxBytes: number,
): PeriodsPart {
  if (!rows.ok) return { periods: null, periods_error: shaped.rolling_error };
  const periods = periodsOf({
    rows: rows.value,
    zone: ctx.io.zone,
    nowMs: current.nowMs,
    weekStart,
    collect: { at: shaped.collect.at, complete: shaped.collect.state === "ok" },
    account: current.account,
    maxBytes,
  });
  return { periods, periods_error: null };
}

function withPeriods(ctx: Ctx, shape: (data: StatusOutputData) => StatusData): Result<StatusWithRolling & PeriodsPart, ErrorRecord> {
  const weekStart = weekStartOf(ctx);
  if (!weekStart.ok) return weekStart;
  const current = currentStatus(ctx);
  if (!current.ok) return current;
  const { dataDir, data, devinUnread, quotas, providers, nowMs } = current.value;
  const { deps, zone } = ctx.io;
  const rows = loadDayRows(dataDir, deps);
  const rolling_error = rows.ok ? null : rows.error.code;
  if (rolling_error === "internal_error") return fail(rolling_error);
  const rolling = rows.ok ? rollingOf({ rows: rows.value, zone, nowMs, collect: data.collect, devinUnread }) : null;
  const devinUncountedAt = rows.ok ? rows.value.timesOf("devin", nowMs).uncountedAt : null;
  const limits = limitsOf(data.subscriptions, quotas, rolling, { ...providers, nowMs, devinUncountedAt });
  const prices = pricesJson(data);
  const shaped = { ...shape(data), rolling, rolling_error, limits, prices };
  const room = statusRowsBudget(shaped);
  const frame = rows.ok ? PERIODS_FRAME_BYTES : NULL_PERIODS_BYTES;
  if (room < frame) return fail("internal_error");
  const { models, bytes } = fitModelRows(shaped.models, room - frame);
  return ok({ ...shaped, models, ...periodsPart(ctx, current.value, rows, shaped, weekStart.value, room - bytes) });
}

function statusCommand(ctx: Ctx): Result<unknown, ErrorRecord> {
  return withPeriods(ctx, withTopModels);
}

function usageCommand(ctx: Ctx): Result<unknown, ErrorRecord> {
  return withPeriods(ctx, (data) => data);
}

// The tasks of the snapshot use the latest week percents, as in `status`.
function tasksCommand(ctx: Ctx): Result<unknown, ErrorRecord> {
  const current = currentStatus(ctx);
  if (!current.ok) return current;
  const { data } = current.value;
  const { unlisted: _unlisted, ...prices } = pricesJson(data);
  return ok({ tasks: data.tasks, prices });
}

async function tasksSyncCommand(ctx: Ctx, source?: string): Promise<Result<unknown, ErrorRecord>> {
  const text = await readBounded(ctx.io.stdin, SYNC_MAX_BYTES);
  if (!text.ok) return text;
  const dir = dataDirOf(ctx, true);
  if (!dir.ok) return dir;
  const synced = sync(dir.value, text.value, ctx.io.deps.nowMs(), ctx.io.deps, source);
  if (!synced.ok) return err(synced.error);
  const warning = collisionWarning(synced.value.collisions);
  if (warning !== null) ctx.io.stderr.write(warning);
  return ok(synced.value);
}

// The windows that `collect` knows: the synced ones, or the session tasks.
function knownWindows(
  dataDir: string, tasks: StoredTasks, history: TaskHistory, nowMs: number, deps: FsDeps,
): readonly TaskWindow[] {
  const mode = madeModeOf(tasks, history);
  if (mode.mode === "clear") return tasks.windows;
  const saved = loadMadeRecords(dataDir, deps);
  return saved.state === "ready" ? sessionWindows(saved.records, nowMs, mode.frozen ?? new Set()) : [];
}

async function estimateCommand(ctx: Ctx): Promise<Result<unknown, ErrorRecord>> {
  const text = await readBounded(ctx.io.stdin, SYNC_MAX_BYTES);
  if (!text.ok) return text;
  const input = parseEstimateInput(text.value);
  if (!input.ok) return input;
  const loaded = loadData(ctx);
  if (!loaded.ok) return loaded;
  const history = loadTaskHistory(loaded.value.dataDir, ctx.io.deps);
  if (!history.ok) return err(stopOn(loaded.value.dataDir, history.error, ctx.io.deps));
  const { items, subscription, refused, featuresRefused } = input.value;
  const head = { refused, refused_features: featuresRefused, ...noteField(archiveNote(history.value)) };
  if (isTranscriptId(subscription)) {
    const estimates = estimateFromSignals(items, history.value.entries, calibrationsOf(loaded.value.data), subscription);
    return ok({ ...head, estimates: estimates.map(estimateJson) });
  }
  const { dataDir } = loaded.value;
  const { deps } = ctx.io;
  const nowMs = deps.nowMs();
  const tasks = loadTaskWindows(dataDir, deps);
  if (!tasks.ok) return err(errorRecord(tasks.error.code));
  const windows = knownWindows(dataDir, tasks.value, history.value, nowMs, deps);
  const providers = providerLimitInputs(dataDir, deps);
  const context = taskEstimateContext({ nowMs, history: history.value.entries, usage: attribute(windows, []),
    providers, providerSamples: readTaskSamples(dataDir, providers, nowMs, deps) });
  return ok({ ...head, estimates: otherEstimates(subscription, items, context).map((row) => ({ ...row, main: true })) });
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

function storeVersion(dataDir: string, deps: FsDeps): Result<number | null, StoreError> {
  const read = readJson(dataDir, STORE_FILE, FILE_CAPS.store, deps);
  if (!read.ok) return read;
  if (read.value === undefined) return ok(null);
  const body = openVersioned(STORE_FILE, read.value);
  if (!body.ok) return body;
  const version = body.value["version"];
  return ok(typeof version === "number" ? version : null);
}

function doctorLimits(dataDir: string, nowMs: number, deps: FsDeps) {
  const switches = readSwitches(dataDir, deps);
  const attempts = readLimitsState(dataDir, deps);
  const good = readProviderLimits(dataDir, deps);
  return Object.fromEntries(refreshableIds.map((id) => {
    const setting = switches[PROVIDERS_REGISTRY[id].limits.switchKey] ?? "off";
    const { last_attempt_at, outcome, state } = judgeProvider(attempts, good, { id, setting }, nowMs);
    return [id, { switch: setting, last_attempt_at, outcome, state }];
  }));
}

// The Devin stores that are there now, each with the state of the last pass. Null
// with no store. It looks at names only and opens no file of Devin. A days file
// that cannot be read gives no state.
function doctorDevin({ io: { deps, env, homeDir } }: Ctx, dataDir: string) {
  const found = [
    ...devinPlaces(env, homeDir).map((path) => ({ path, kind: "database" })),
    ...devinFolders(env, homeDir).map((path) => ({ path, kind: "sessions" })),
  ];
  if (found.length === 0) return null;
  const rows = loadDayRows(dataDir, deps);
  const states = devinStatesOf(rows.ok ? rows.value : new DayRows());
  const stores = found.map(({ path, kind }) => ({ kind, state: states.get(fileKeyOf(path)) ?? null }));
  return { reason: devinReasonOf(states), stores };
}

function doctorCommand(ctx: Ctx): Result<unknown, ErrorRecord> {
  const { deps } = ctx.io;
  const dir = dataDirOf(ctx, false);
  if (!dir.ok) return dir;
  const dataDir = dir.value;
  const nowMs = deps.nowMs();

  const version = storeVersion(dataDir, deps);
  if (!version.ok) return fail(version.error.code);
  const snapshot = readSnapshot(dataDir, deps);
  if (!snapshot.ok) return fail(snapshot.error.code);
  const tasks = loadTaskWindows(dataDir, deps);
  if (!tasks.ok) return fail(tasks.error.code);
  const history = loadTaskHistory(dataDir, deps);
  if (!history.ok) return fail(history.error.code);
  const crossDay = crossDayClaudeKeys(dataDir, nowMs, deps);
  if (!crossDay.ok) return fail(crossDay.error.code);

  const snap = snapshot.value;
  const roots = rootsOf(ctx);
  const grokRoot = localRootStateOf(roots.grok ?? null, deps.uid);
  const grokFiles = grokFileCount(dataDir, deps);
  const devin = doctorDevin(ctx, dataDir);
  const codex = snap?.data?.subscriptions.find((sub) => sub.id === "codex") ?? null;
  const pool = poolFromEnv(ctx.io.env);
  return ok({
    store: { version: version.value },
    snapshot: {
      state: snap === null ? "missing" : snap.stopped === null ? "ok" : "stopped",
      stopped: snap?.stopped ?? null,
      at: snap?.data?.written_at ?? null,
    },
    counters: snap?.report ?? null,
    roots: {
      claude: rootStateOf(roots.claude),
      codex: rootStateOf(roots.codex),
      kimi: localRootStateOf(roots.kimi ?? null, deps.uid),
      grok: grokRoot,
    },
    // A user with no Grok folder sees no Grok counts. Null says that the ledger is not readable.
    ...(grokRoot === "missing" ? {} : { grok: { files: grokFiles.ok ? grokFiles.value : null } }),
    ...(devin === null ? {} : { devin }),
    quota: { claude: claudeQuotaJson(readLatestQuota(dataDir, nowMs, deps)), codex: codex?.quota ?? null },
    tasks: {
      windows: tasks.value.windows.length,
      open: tasks.value.open.length,
      finished: history.value.entries.length,
      archive: { finished: history.value.archive.entries.length, error: history.value.archiveError },
    },
    cross_day_claude_keys: crossDay.value,
    pool: { mode: pool.mode, reason: pool.mode === "separate" ? pool.reason : null },
    limits: doctorLimits(dataDir, nowMs, deps),
  });
}

function configCommand(ctx: Ctx, update: SwitchUpdate | null): Result<unknown, ErrorRecord> {
  const dir = dataDirOf(ctx, update !== null);
  const { deps } = ctx.io;
  if (!dir.ok) {
    if (update === null && dir.error.code === "not_collected") return ok(readSwitches(null, deps));
    return dir;
  }
  if (update === null) return ok(readSwitches(dir.value, deps));
  const { key, setting } = update;
  const wrote = writeSwitch(dir.value, key, setting, deps);
  if (!wrote.ok) return fail(wrote.error.code === "lock_held" ? "lock_held" : "internal_error");
  return ok({ [key]: setting, data_dir: dir.value });
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

// The first format of a command is its default.
function formatOf<F extends string>(ctx: Ctx, formats: readonly [F, F]): Result<F, ErrorRecord> {
  const flag = ctx.flags.get("--format") ?? formats[0];
  const format = formats.find((name) => name === flag);
  return format === undefined ? fail("usage_error") : ok(format);
}

function sessionsCommand(ctx: Ctx): number {
  const { stdout, deps } = ctx.io;
  const format = formatOf(ctx, ["json", "table"]);
  if (!format.ok) return emit(stdout, format);
  const result = readSessions(sessionRootsOf(ctx), deps);
  if (!result.ok || format.value === "json") return emit(stdout, result);
  stdout.write(`${renderSessions(result.value, result.value.at)}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// cost
// ---------------------------------------------------------------------------

type CostFormat = "text" | "json";

// Null when it is not known.
function currentFolder(io: CliIo): string | null {
  try {
    return io.cwd?.() ?? null;
  } catch {
    return null;
  }
}

// The finder gets only the variables that it reads.
function searchInputOf(ctx: Ctx, argument: string | null, cwd: string | null): SearchInput {
  const { env, homeDir } = ctx.io;
  return {
    argument,
    cwd,
    homeDir,
    env: Object.fromEntries(SEARCH_VARIABLES.map((name) => [name, env[name]])),
    claudeRoot: ctx.flags.get("--claude-root") ?? null,
    codexRoot: ctx.flags.get("--codex-root") ?? null,
  };
}

// The calibration belongs to the use in the default log folder of the agent. For
// logs of another folder it says nothing. The data folder is only read.
function shareCalibrations(ctx: Ctx, agent: CostAgent): Result<ReturnType<typeof calibrationsOf>, ShareReason> {
  const { homeDir } = ctx.io;
  const searched = logRootsOf(searchInputOf(ctx, null, null))[agent].path;
  const usual = logRootsOf({ env: {}, homeDir, claudeRoot: null, codexRoot: null })[agent].path;
  if (resolve(searched) !== resolve(usual)) return err("other_log_folder");
  const loaded = loadData(ctx);
  if (!loaded.ok) return err(loaded.error.code === "not_collected" ? "not_collected" : "data_unreadable");
  return ok(calibrationsOf(loaded.value.data));
}

// One share of the week for each subscription with use in the session.
function weekSharesOf(ctx: Ctx, session: SessionCost): WeekShare[] {
  if (session.weighted.length === 0) return [];
  const calibrations = shareCalibrations(ctx, session.agent);
  return session.weighted.map(({ agent, units }): WeekShare => {
    if (!calibrations.ok) return { agent, pct: null, reason: calibrations.error };
    const pct = pctOfWeek(calibrations.value[agent], units);
    return pct === null ? { agent, pct, reason: "not_ready" } : { agent, pct, reason: null };
  });
}

function costInternalError(out: CliOutput, format: CostFormat): number {
  if (format === "json") return emit(out, fail("internal_error"));
  out.write(`${errorRecord("internal_error").hint}\n`);
  return EXIT_ERROR;
}

function costFailure(ctx: Ctx, format: CostFormat, failure: FindFailure): number {
  const { stdout, deps } = ctx.io;
  if (format === "json") return emit(stdout, err(costError(failure)));
  const text = costErrorText(failure, deps.nowMs());
  if (!text.ok) return costInternalError(stdout, format);
  stdout.write(`${text.value}\n`);
  return exitOf(failure.code);
}

// Reads logs and saved data. It writes no file and starts no process.
async function costCommand(ctx: Ctx, argument: string | null): Promise<number> {
  const { stdout, deps, zone } = ctx.io;
  const format = formatOf(ctx, ["text", "json"]);
  if (!format.ok) return emit(stdout, format);
  try {
    const { zstd } = ctx.io;
    const found = await findCostSession(searchInputOf(ctx, argument, currentFolder(ctx.io)), deps, undefined, zstd);
    if (!found.ok) return costFailure(ctx, format.value, found.error);
    const session = await countSessionCost(found.value, deps, undefined, zstd);
    const shares = weekSharesOf(ctx, session);
    if (format.value === "json") return emit(stdout, ok(costData(session, shares)));
    const text = costText(session, shares, zone);
    if (!text.ok) return costInternalError(stdout, format.value);
    stdout.write(`${text.value}\n`);
    return 0;
  } catch {
    // An unexpected failure also follows the format, with no message text.
    return costInternalError(stdout, format.value);
  }
}

function versionCommand(out: CliOutput): number {
  const version = packageVersion();
  if (version === null) return emit(out, fail("internal_error"));
  out.write(`${version}\n`);
  return 0;
}

type Handler = (ctx: Ctx) => Result<unknown, ErrorRecord> | Promise<Result<unknown, ErrorRecord>>;

const HANDLERS: Readonly<Record<Exclude<PlainCommand, "record" | "statusline" | "sessions">, Handler>> = {
  collect: collectCommand,
  status: statusCommand,
  usage: usageCommand,
  tasks: tasksCommand,
  "tasks sync": tasksSyncCommand,
  estimate: estimateCommand,
  doctor: doctorCommand,
};

// Runs one command and returns the exit code. It catches everything: a failure
// that no command expected gives internal_error, with no message text.
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const parsed = parseArgs(argv);
    if (!parsed.ok) return emit(io.stdout, parsed);
    const { command, flags } = parsed.value;
    if (command === "help") {
      io.stdout.write(`${renderHelp(parsed.value.topic)}\n`);
      return 0;
    }
    if (command === "version") return versionCommand(io.stdout);
    if (command === "record") {
      await recordMain();
      return 0;
    }
    if (command === "statusline") {
      await statuslineMain();
      return 0;
    }
    if (command === "config") return emit(io.stdout, configCommand({ io, flags }, parsed.value.update));
    if (command === "sessions") return sessionsCommand({ io, flags });
    if (command === "cost") return await costCommand({ io, flags }, parsed.value.session);
    if (command === "tasks sync-source") return emit(io.stdout, await tasksSyncCommand({ io, flags }, parsed.value.source));
    return emit(io.stdout, await HANDLERS[command]({ io, flags }));
  } catch {
    return emit(io.stdout, fail("internal_error"));
  }
}

function processIo(): CliIo {
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    platform: process.platform,
    homeDir: homedir(),
    deps: defaultDeps(),
    zone: localZone(),
    budget: DEFAULT_BUDGET,
    cwd: () => process.cwd(),
  };
}

// The bin calls this. It sets the exit code and never calls process.exit, so
// the output is written in full before the process ends.
export async function cliMain(): Promise<void> {
  process.stdout.on("error", () => undefined);
  process.stderr.on("error", () => undefined);
  try {
    process.exitCode = await runCli(process.argv.slice(2), processIo());
  } catch {
    process.exitCode = emit(process.stdout, fail("internal_error"));
  }
}
