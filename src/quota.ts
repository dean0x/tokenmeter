// Quota samples (plan 3.8, section 6).
//
//   quota-YYYY-MM.jsonl   one sample per line, in the UTC month of the sample
//   quota-latest.json     { version, claude: { five_hour, week }, codex?: { five_hour, week } }
//   quota-sessions.json   the API time of each Claude session (see session-use.ts)
//
// A sample line is {"p","w","at","pct","reset","fresh"?}: provider, window, sample time,
// used percent and reset time, the times in epoch milliseconds. "fresh" marks a reading
// from a new API response or from the Codex app-server. Nothing else from the statusline
// JSON or from a rollout is stored in these two files.
//
// The Claude writer (record) appends a line on each accepted change. It rewrites
// the latest file on a change or when a repeat is at least 60 s newer. Both Codex
// sources skip a sample whose percent and reset time are already in the file.
// A month file stops growing at 1 MiB.
//
// The latest file holds the time each window was last confirmed. Codex windows
// also hold their source and reached flag. A repeat adds no line to the month file.
// Each writer keeps the other provider's section. The forecast uses the last
// confirmed time (see readObservations).
//
// An idle session repeats the limits of its last API response. So the Claude writer knows a
// reading as new only when the API time of the session went up since its last call. Only a
// new reading can show a reset. Another one still shows when it can not be old, or when it
// is in doubt and waited long enough. See verdictOn.
// A missing or invalid window keeps its stored value while its period is open.
// Otherwise it gets a reason code: absent, bad_percent or bad_reset.
//
// The readers check owner, mode, a byte cap and the ranges. Anything else reads
// as unknown, with a reason code; the display shows "?".
//
// Within the newest reset period, Claude takes the latest sample. Codex takes
// the highest percent to ignore restamped copies. See pickLatestSample.
//
// A provider can set the percent back before the reset time. The fresh lines of the month
// files then give the start of the count for the forecast. See withStart.

import { join } from "node:path";
import {
  EARLIEST_TIME_MS,
  FIVE_HOUR_MS,
  FUTURE_SLACK_MS,
  QUOTA_MAX_AHEAD_MS,
  type QuotaPoint,
  RESET_TOLERANCE_MS,
  type Result,
  type TranscriptId,
  WEEK_MS,
  asRow,
  checkQuotaPoint,
  err,
  fitsFiveHour,
  isTranscriptId,
  ok,
  parseJson,
  quotaPoint,
  sampleOrder,
  transcriptIds as OBSERVED_PROVIDERS,
} from "./core.ts";
import {
  type FsDeps,
  type FsError,
  acquireLock,
  appendLine,
  defaultDeps,
  lstatEntry,
  readOwnFile,
  releaseLock,
  writeAtomic,
} from "./fsafe.ts";
import { type Percents, type Reading, type SessionUse, readSessionUses, readingOf, sessionUseOf, withUse, writeSessionUses } from "./session-use.ts";
import type { CodexQuotaSample, QuotaWindow } from "./sources.ts";
import { type LimitReading, isDrop, startAfterReset } from "./window-start.ts";

// ---------------------------------------------------------------------------
// Names, caps and types
// ---------------------------------------------------------------------------

const KIB = 1024;

const QUOTA_VERSION = 1;
export const QUOTA_LATEST_FILE = "quota-latest.json";
const QUOTA_LATEST_LOCK = "quota-latest.lock";
export const QUOTA_LATEST_REFRESH_MS = 60_000;
// A reading in doubt does not replace a stored percent that was confirmed in this time.
const DOUBT_HOLD_MS = 10 * 60_000;
// The writer of record waits this often and this long for a busy lock.
const RECORD_LOCK_TRIES = 10;
const RECORD_LOCK_WAIT_MS = 20;
export const QUOTA_LATEST_CAP_BYTES = 4 * KIB;
export const QUOTA_MONTH_CAP_BYTES = KIB * KIB;
// The writers check the size before they append, with no lock, so appenders that run at
// the same time can pass the write cap by a few lines. The readers take that overshoot.
export const QUOTA_MONTH_READ_CAP_BYTES = QUOTA_MONTH_CAP_BYTES + 64 * KIB;

// One call stores at most this many samples. A pass holds far fewer.
const MAX_STORE_SAMPLES = 20_000;
const MAX_READ_MONTHS = 24;
const MONTH_NAME = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const CODEX_LATEST_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1_000;

export type QuotaProvider = TranscriptId;
type CodexSource = "appserver" | "rollouts";
type RolloutQuotaSample = Omit<CodexQuotaSample, "reached"> & { readonly reached?: boolean };

export interface CodexLatestWindow extends CodexQuotaSample {
  readonly src: CodexSource;
}

export const QUOTA_WINDOWS: readonly QuotaWindow[] = ["five_hour", "week"];

export interface QuotaSample extends QuotaPoint {
  readonly provider: QuotaProvider;
  readonly window: QuotaWindow;
  // Sample time, epoch milliseconds.
  readonly at: number;
  // From a new API response of a Claude session, or from the Codex app-server.
  readonly fresh?: true;
}

export type WindowReason = "absent" | "bad_percent" | "bad_reset";

const WINDOW_REASONS: readonly WindowReason[] = ["absent", "bad_percent", "bad_reset"];

export interface UnusableWindow {
  readonly reason: WindowReason;
}

export type StatuslineWindow = QuotaPoint | UnusableWindow;

// The two windows of one statusline JSON. A window that was absent or invalid
// holds its reason.
export type StatuslineQuota = { readonly [W in QuotaWindow]: StatuslineWindow } & {
  // The session that sent the statusline. Null: its id or its API time is not usable.
  readonly session: SessionUse | null;
};

function isReason(value: unknown): value is WindowReason {
  return WINDOW_REASONS.some((reason) => reason === value);
}

// False when both windows are absent: the statusline carries no rate limits, and
// there is nothing to store.
export function hasLimits(quota: StatuslineQuota): boolean {
  return QUOTA_WINDOWS.some((window) => {
    const entry = quota[window];
    return !("reason" in entry) || entry.reason !== "absent";
  });
}

export interface QuotaWriteReport {
  readonly appended: number;
  // Samples not appended because the same percent and reset time are already stored.
  readonly skipped: number;
  // Samples not appended because the month file is at its cap.
  readonly full: number;
  readonly latestWritten: boolean;
}

// ---------------------------------------------------------------------------
// Parse the statusline JSON (a trust boundary)
// ---------------------------------------------------------------------------

function windowOf(value: unknown, nowMs: number): StatuslineWindow {
  const row = asRow(value);
  if (row === null) return { reason: "absent" };
  const point = quotaPoint(row["used_percentage"], row["resets_at"], nowMs);
  return point.ok ? point.value : { reason: point.error };
}

// Copies `rate_limits.five_hour` and `rate_limits.seven_day`, two fields each,
// or the reason why a window is not usable, and the use of the session. The parsed
// object, and every other field in it, is dropped.
export function parseStatusline(text: string, nowMs: number): Result<StatuslineQuota, "bad_json"> {
  const parsed = parseJson(text);
  if (!parsed.ok) return parsed;
  const root = asRow(parsed.value);
  if (root === null) return err("bad_json");
  const limits = asRow(root["rate_limits"]);
  return ok({
    five_hour: windowOf(limits?.["five_hour"], nowMs),
    week: windowOf(limits?.["seven_day"], nowMs),
    session: sessionUseOf(root),
  });
}

// ---------------------------------------------------------------------------
// Sample lines and files
// ---------------------------------------------------------------------------

function monthFile(month: string): string {
  return `quota-${month}.jsonl`;
}

function monthOf(atMs: number): string {
  return new Date(atMs).toISOString().slice(0, 7);
}

// The file of a sample time: its UTC month. `atMs` is a finite epoch time.
export function quotaMonthFile(atMs: number): string {
  return monthFile(monthOf(atMs));
}

export function sampleLine(sample: QuotaSample): string {
  return JSON.stringify({
    p: sample.provider,
    w: sample.window,
    at: sample.at,
    pct: sample.usedPercent,
    reset: sample.resetsAt,
    ...(sample.fresh === true ? { fresh: true } : {}),
  });
}

function parseSampleLine(line: string, nowMs: number): QuotaSample | null {
  const parsed = parseJson(line);
  if (!parsed.ok) return null;
  const row = asRow(parsed.value);
  if (row === null) return null;
  const provider = row["p"];
  const window = row["w"];
  if (!isTranscriptId(provider)) return null;
  if (window !== "five_hour" && window !== "week") return null;
  const at = row["at"];
  if (typeof at !== "number" || !(at >= EARLIEST_TIME_MS && at <= nowMs + FUTURE_SLACK_MS)) return null;
  const reset = row["reset"];
  const point = checkQuotaPoint(row["pct"], typeof reset === "number" ? reset : null, at);
  if (!point.ok) return null;
  return {
    provider, window, at, usedPercent: point.value.usedPercent, resetsAt: point.value.resetsAt,
    ...(row["fresh"] === true ? { fresh: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Safe reads
// ---------------------------------------------------------------------------

export type UnknownReason =
  | "missing"
  | "unsafe"
  | "too_large"
  | "bad_shape"
  | "out_of_range"
  | "stale"
  | WindowReason;

interface KnownQuotaReading extends QuotaPoint {
  readonly known: true;
  readonly at: number;
  // The first reading after a reset inside the window. Absent: there was none.
  readonly start?: LimitReading;
}

type UnknownReading = { readonly known: false; readonly reason: UnknownReason };

export type QuotaReading = KnownQuotaReading | UnknownReading;
export type CodexQuotaReading = (KnownQuotaReading & { readonly src: CodexSource }) | UnknownReading;
export type LatestQuota = { readonly [W in QuotaWindow]: QuotaReading };
export type CodexLatestQuota = { readonly [W in QuotaWindow]: CodexQuotaReading };

export interface LatestQuotas {
  readonly claude: LatestQuota;
  readonly codex: CodexLatestQuota;
}

// The last reading of a window that came with a new API response.
interface NewReading {
  readonly usedPercent: number;
  readonly at: number;
  // The time of the last new reading that showed a reset inside this window, or null.
  readonly resetAt: number | null;
}

interface StoredPoint extends QuotaPoint {
  // The last time the percent was confirmed, epoch milliseconds.
  readonly at: number;
  // Claude only. Absent: no new API response gave this window yet.
  readonly lastNew?: NewReading;
  readonly src?: CodexSource;
  readonly reached?: boolean;
}

interface StoredReason {
  readonly reason: WindowReason;
  // When the reason was found, epoch milliseconds.
  readonly at: number;
}

type StoredValue = StoredPoint | StoredReason;

type StoredWindow = Result<StoredValue | null, "bad_shape">;

function isStoredReason(value: StoredValue): value is StoredReason {
  return "reason" in value;
}

type StoredSection = { readonly [W in QuotaWindow]: StoredWindow };

interface StoredFile {
  readonly claude: StoredSection;
  // A file that record wrote before Codex was seen has no Codex section: every window is null.
  readonly codex: StoredSection;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function storedNew(value: unknown): NewReading | null {
  const row = asRow(value);
  if (row === null) return null;
  const { usedPercent, at, resetAt } = row;
  return isNumber(usedPercent) && isNumber(at) && (resetAt === null || isNumber(resetAt)) ? { usedPercent, at, resetAt } : null;
}

function storedWindow(value: unknown): StoredWindow {
  if (value === null || value === undefined) return ok(null);
  const row = asRow(value);
  if (row === null) return err("bad_shape");
  const { usedPercent, resetsAt, at, reason, src, reached } = row;
  if (reason !== undefined) return isReason(reason) && isNumber(at) ? ok({ reason, at }) : err("bad_shape");
  if (!isNumber(usedPercent) || !isNumber(resetsAt) || !isNumber(at)) return err("bad_shape");
  if (src !== undefined && src !== "appserver" && src !== "rollouts") return err("bad_shape");
  if (reached !== undefined && typeof reached !== "boolean") return err("bad_shape");
  const lastNew = row["lastNew"] === undefined ? undefined : storedNew(row["lastNew"]);
  if (lastNew === null) return err("bad_shape");
  return ok({
    usedPercent, resetsAt, at,
    ...(lastNew === undefined ? {} : { lastNew }),
    ...(src === undefined ? {} : { src }),
    ...(reached === undefined ? {} : { reached }),
  });
}

function storedSection(value: unknown): StoredSection {
  const section = asRow(value);
  if (value !== undefined && section === null) return { five_hour: err("bad_shape"), week: err("bad_shape") };
  return { five_hour: storedWindow(section?.["five_hour"]), week: storedWindow(section?.["week"]) };
}

function loadStored(dataDir: string, deps: FsDeps): Result<StoredFile, UnknownReason> {
  const text = readOwnFile(join(dataDir, QUOTA_LATEST_FILE), QUOTA_LATEST_CAP_BYTES, deps);
  if (!text.ok) return err(text.error);
  const parsed = parseJson(text.value);
  if (!parsed.ok) return err("bad_shape");
  const root = asRow(parsed.value);
  const version = root?.["version"];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > QUOTA_VERSION) {
    return err("bad_shape");
  }
  if (asRow(root?.["claude"]) === null) return err("bad_shape");
  return ok({ claude: storedSection(root?.["claude"]), codex: storedSection(root?.["codex"]) });
}

function unknown(reason: UnknownReason): UnknownReading {
  return { known: false, reason };
}

function judge(stored: StoredWindow, nowMs: number): Result<StoredPoint, UnknownReason> {
  if (!stored.ok) return stored;
  const point = stored.value;
  if (point === null) return err("missing");
  if (isStoredReason(point)) return err(point.reason);
  if (!(point.at >= EARLIEST_TIME_MS && point.at <= nowMs + FUTURE_SLACK_MS)) return err("out_of_range");
  if (!checkQuotaPoint(point.usedPercent, point.resetsAt, point.at).ok) return err("out_of_range");
  // The window has ended: the percent belongs to a period that is over.
  if (point.resetsAt <= nowMs) return err("stale");
  return ok(point);
}

function judgeClaude(stored: StoredWindow, nowMs: number): QuotaReading {
  const reading = judge(stored, nowMs);
  if (!reading.ok) return unknown(reading.error);
  const { usedPercent, resetsAt, at } = reading.value;
  return { known: true, usedPercent, resetsAt, at };
}

function judgeCodex(stored: StoredWindow, window: QuotaWindow, nowMs: number): CodexQuotaReading {
  const reading = judge(stored, nowMs);
  if (!reading.ok) return unknown(reading.error);
  const { usedPercent, resetsAt, at, src } = reading.value;
  if (window === "five_hour" && !fitsFiveHour(at, resetsAt)) return unknown("out_of_range");
  return { known: true, usedPercent, resetsAt, at, src: src ?? "rollouts" };
}

const WINDOW_MS: Readonly<Record<QuotaWindow, number>> = { five_hour: FIVE_HOUR_MS, week: WEEK_MS };

// A Codex log percent can be a copy from before a reset. So it counts from the window start.
export function countsFromReset({ provider, fresh }: QuotaSample): boolean {
  return provider === "claude" || fresh === true;
}

// Adds the start of the count when the samples show a reset inside the window of `point`.
export function withStart<T extends QuotaSample>(point: T, samples: readonly QuotaSample[]): T & { readonly start?: LimitReading } {
  if (!countsFromReset(point)) return point;
  const { provider, window, at, resetsAt } = point;
  const readings = samples.filter((s) =>
    s.provider === provider && s.window === window && s.at <= at &&
    s.at >= resetsAt - WINDOW_MS[window] - RESET_TOLERANCE_MS && Math.abs(s.resetsAt - resetsAt) <= RESET_TOLERANCE_MS);
  const start = startAfterReset(readings.sort((a, b) => a.at - b.at));
  return start === null ? point : { ...point, start };
}

// The samples of every open window: the longest one is a week.
function openWindowSamples(dataDir: string, nowMs: number, deps: FsDeps): readonly QuotaSample[] {
  return readQuotaSamples(dataDir, [...new Set([nowMs - WEEK_MS, nowMs].map(monthOf))], nowMs, deps);
}

// One checked file read gives both providers' quotas. Each unknown window has a reason.
// The month files give the start of the count.
export function readLatestQuotas(dataDir: string, nowMs: number, deps: FsDeps = defaultDeps()): LatestQuotas {
  const stored = loadStored(dataDir, deps);
  if (!stored.ok) {
    const section = { five_hour: unknown(stored.error), week: unknown(stored.error) };
    return { claude: section, codex: section };
  }
  const { claude, codex } = stored.value;
  const samples = openWindowSamples(dataDir, nowMs, deps);
  const started = <T extends QuotaReading | CodexQuotaReading>(reading: T, provider: QuotaProvider, window: QuotaWindow): T => {
    if (!reading.known) return reading;
    const isFresh = "src" in reading && reading.src === "appserver";
    const { start } = withStart({ provider, window, ...reading, ...(isFresh ? { fresh: true } : {}) }, samples);
    return start === undefined ? reading : { ...reading, start };
  };
  return {
    claude: {
      five_hour: started(judgeClaude(claude.five_hour, nowMs), "claude", "five_hour"),
      week: started(judgeClaude(claude.week, nowMs), "claude", "week"),
    },
    codex: {
      five_hour: started(judgeCodex(codex.five_hour, "five_hour", nowMs), "codex", "five_hour"),
      week: started(judgeCodex(codex.week, "week", nowMs), "codex", "week"),
    },
  };
}

export function readLatestQuota(dataDir: string, nowMs: number, deps: FsDeps = defaultDeps()): LatestQuota {
  return readLatestQuotas(dataDir, nowMs, deps).claude;
}

function observedPoint(entry: StoredWindow, nowMs: number): StoredPoint | null {
  const point = entry.ok ? entry.value : null;
  if (point === null || isStoredReason(point)) return null;
  if (!(point.at >= EARLIEST_TIME_MS && point.at <= nowMs + FUTURE_SLACK_MS)) return null;
  return checkQuotaPoint(point.usedPercent, point.resetsAt, point.at).ok ? point : null;
}

// The Codex windows for the HUD, in window order. A window can be past its reset.
export function readCodexLatest(dataDir: string, nowMs: number, deps: FsDeps = defaultDeps()): readonly CodexLatestWindow[] {
  const stored = loadStored(dataDir, deps);
  if (!stored.ok) return [];
  const windows: CodexLatestWindow[] = [];
  for (const window of QUOTA_WINDOWS) {
    const point = observedPoint(stored.value.codex[window], nowMs);
    if (point === null || point.at < nowMs - CODEX_LATEST_MAX_AGE_MS) continue;
    if (!Number.isSafeInteger(point.at) || !Number.isSafeInteger(point.resetsAt)) continue;
    windows.push({ window, ...point, src: point.src ?? "rollouts", reached: point.reached ?? false });
  }
  return windows;
}

// The windows of the latest file, Claude first and then Codex, as samples whose
// time is the last time the numbers were seen. A window with no value, a reason,
// a damaged shape or a value out of range gives none. Never fails.
export function readObservations(dataDir: string, nowMs: number, deps: FsDeps = defaultDeps()): readonly QuotaSample[] {
  const stored = loadStored(dataDir, deps);
  if (!stored.ok) return [];
  const seen: QuotaSample[] = [];
  for (const provider of OBSERVED_PROVIDERS) {
    for (const window of QUOTA_WINDOWS) {
      const point = observedPoint(stored.value[provider][window], nowMs);
      if (point === null) continue;
      seen.push({ provider, window, at: point.at, usedPercent: point.usedPercent, resetsAt: point.resetsAt });
    }
  }
  return seen;
}

// The valid samples of the named months ("YYYY-MM"), in file order. A month file
// that is missing, unsafe or over its cap gives none. A line that is not valid is skipped.
export function readQuotaSamples(
  dataDir: string,
  months: readonly string[],
  nowMs: number,
  deps: FsDeps = defaultDeps(),
): readonly QuotaSample[] {
  const samples: QuotaSample[] = [];
  for (const month of months.slice(0, MAX_READ_MONTHS)) {
    if (!MONTH_NAME.test(month)) continue;
    const text = readOwnFile(join(dataDir, monthFile(month)), QUOTA_MONTH_READ_CAP_BYTES, deps);
    if (!text.ok) continue;
    for (const line of text.value.split("\n")) {
      const sample = parseSampleLine(line, nowMs);
      if (sample !== null) samples.push(sample);
    }
  }
  return samples;
}

function beats(a: StoredPoint, b: StoredPoint): boolean {
  if (a.resetsAt !== b.resetsAt) return a.resetsAt > b.resetsAt;
  if (a.usedPercent !== b.usedPercent) return a.usedPercent > b.usedPercent;
  return a.at > b.at;
}

// No reset time is before this instant, so no sample is left out. Pass it as the
// `nowMs` of pickLatestSample to take the samples of ended periods too.
export const ANY_RESET = 0;

// The newest open reset period wins. Within it, Claude takes the later time,
// then the higher percent. Codex takes the higher percent, then the later time,
// so a restamped child rollout does not replace a higher reading.
export function pickLatestSample(
  samples: readonly QuotaSample[],
  provider: QuotaProvider,
  window: QuotaWindow,
  nowMs: number,
): QuotaSample | null {
  const order = sampleOrder[provider];
  let best: QuotaSample | null = null;
  for (const sample of samples) {
    if (sample.provider !== provider || sample.window !== window || sample.resetsAt <= nowMs) continue;
    // Exact reset matches keep the order transitive.
    if (best === null || sample.resetsAt !== best.resetsAt) {
      if (best === null || sample.resetsAt > best.resetsAt) best = sample;
      continue;
    }
    switch (order) {
      case "latest":
        if (sample.at > best.at || (sample.at === best.at && beats(sample, best))) best = sample;
        break;
      case "highest":
        if (beats(sample, best)) best = sample;
        break;
      default:
        order satisfies never;
        return null;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Writers
// ---------------------------------------------------------------------------

function fileSize(path: string): Result<number, FsError> {
  const stat = lstatEntry(path);
  if (stat.ok) return ok(stat.value.size);
  return stat.error.code === "not_found" ? ok(0) : stat;
}

interface AppendCount {
  readonly appended: number;
  // Samples left out because their month file is at its cap.
  readonly full: number;
}

// Appends each sample to the file of its month, while the file stays within its cap.
function appendSamples(dataDir: string, samples: readonly QuotaSample[], deps: FsDeps): Result<AppendCount, FsError> {
  const sizes = new Map<string, number>();
  let appended = 0;
  let full = 0;
  for (const sample of samples.slice(0, MAX_STORE_SAMPLES)) {
    const path = join(dataDir, quotaMonthFile(sample.at));
    const line = sampleLine(sample);
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    let size = sizes.get(path);
    if (size === undefined) {
      const measured = fileSize(path);
      if (!measured.ok) return measured;
      size = measured.value;
      sizes.set(path, size);
    }
    if (size + bytes > QUOTA_MONTH_CAP_BYTES) {
      full += 1;
      continue;
    }
    const wrote = appendLine(path, line, deps);
    if (!wrote.ok) return wrote;
    sizes.set(path, size + bytes);
    appended += 1;
  }
  return ok({ appended, full });
}

type LatestSection = Record<QuotaWindow, StoredValue | null>;

const EMPTY_STORED: StoredSection = { five_hour: ok(null), week: ok(null) };

// What a stored section holds, to write it back. A window of a damaged shape is dropped.
function valuesOf(section: StoredSection): LatestSection {
  const value = (window: StoredWindow): StoredValue | null => (window.ok ? window.value : null);
  return { five_hour: value(section.five_hour), week: value(section.week) };
}

function acquireLatestLock(dataDir: string, deps: FsDeps, tries: number): ReturnType<typeof acquireLock> {
  const path = join(dataDir, QUOTA_LATEST_LOCK);
  let lock = acquireLock(path, deps);
  for (let tried = 1; tried < tries && !lock.ok && lock.error.code === "lock_held"; tried += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_LOCK_WAIT_MS);
    lock = acquireLock(path, deps);
  }
  return lock;
}

// All writers use the same lock. After `tries` with a busy lock, the update is skipped.
function withLatestLock<T>(
  dataDir: string, deps: FsDeps, tries: number, skipped: T, update: (stored: StoredFile) => Result<T, FsError>,
): Result<T, FsError> {
  const lock = acquireLatestLock(dataDir, deps, tries);
  if (!lock.ok) return lock.error.code === "lock_held" ? ok(skipped) : lock;
  try {
    const stored = loadStored(dataDir, deps);
    return update(stored.ok ? stored.value : { claude: EMPTY_STORED, codex: EMPTY_STORED });
  } finally {
    releaseLock(lock.value, deps);
  }
}

// Writes the whole latest file. The Codex section is left out while it holds nothing,
// so a folder that only record writes keeps the file it always had.
function writeLatest(dataDir: string, claude: LatestSection, codex: LatestSection, deps: FsDeps): Result<null, FsError> {
  const seen = QUOTA_WINDOWS.some((window) => codex[window] !== null);
  const body = { version: QUOTA_VERSION, claude, ...(seen ? { codex } : {}) };
  return writeAtomic(join(dataDir, QUOTA_LATEST_FILE), JSON.stringify(body), deps);
}

interface WindowPlan {
  // What the latest file holds for the window afterwards.
  readonly next: StoredValue;
  // The point to append as a sample, or null when nothing changed.
  readonly sample: (QuotaPoint & { readonly fresh?: true }) | null;
  // The latest file needs a rewrite.
  readonly write: boolean;
}

function isSameReset(a: QuotaPoint, b: QuotaPoint): boolean {
  return Math.abs(a.resetsAt - b.resetsAt) <= RESET_TOLERANCE_MS;
}

// Below 0: `next` is from before the stored point, or a reset came between them.
function orderOf(stored: QuotaPoint, next: QuotaPoint): number {
  return isSameReset(stored, next) ? next.usedPercent - stored.usedPercent : next.resetsAt - stored.resetsAt;
}

// True when no reading after `since` can be from before the stored point. The percent of a
// window only goes up, until a reset. So a higher one must be from after the last reset,
// and a lower one from after the last new reading.
function isNewer(stored: StoredPoint, next: QuotaPoint, since: number): boolean {
  const { lastNew } = stored;
  if (orderOf(stored, next) < 0) return since >= (lastNew?.at ?? stored.at);
  return !isSameReset(stored, next) || since >= (lastNew?.resetAt ?? -Infinity);
}

// True when the reading waits. A lower percent waits while a call confirmed the stored one
// in the last ten minutes. After a reset, a higher one waits at most ten minutes.
function mustWait(stored: StoredPoint, next: QuotaPoint, since: number, nowMs: number): boolean {
  if (stored.resetsAt === next.resetsAt && next.usedPercent < stored.usedPercent) return nowMs - stored.at < DOUBT_HOLD_MS;
  const resetAt = stored.lastNew?.resetAt ?? null;
  return resetAt !== null && isSameReset(stored, next) && next.usedPercent > stored.usedPercent &&
    nowMs - Math.min(stored.at, since) < DOUBT_HOLD_MS;
}

// new: from a new response. shown: it replaces or confirms the stored point, but it proves
// no reset. ignored: it is old, or it waits.
type Verdict = "new" | "shown" | "ignored";

function verdictOn(stored: StoredPoint | null, next: QuotaPoint, { kind, since }: Reading, nowMs: number): Verdict {
  if (kind === "new" && (stored === null || isNewer(stored, next, since))) return "new";
  if (stored === null) return "shown";
  const { lastNew } = stored;
  const repeatsLastNew = lastNew !== undefined && isSameReset(stored, next) && next.usedPercent === lastNew.usedPercent;
  // After a reset, the last new percent comes back at once.
  if (repeatsLastNew && lastNew.resetAt !== null) return "shown";
  const order = orderOf(stored, next);
  if (order === 0 || (order > 0 && isNewer(stored, next, -Infinity))) return "shown";
  if (kind === "repeat" && lastNew !== undefined && since < lastNew.at) return "ignored";
  return mustWait(stored, next, since, nowMs) ? "ignored" : "shown";
}

function planWindow(input: StatuslineWindow, old: StoredValue | null, nowMs: number, reading: Reading): WindowPlan {
  const oldPoint = old === null || isStoredReason(old) ? null : old;
  const oldSane = oldPoint !== null && checkQuotaPoint(oldPoint.usedPercent, oldPoint.resetsAt, oldPoint.at).ok;
  const open = oldPoint !== null && oldSane && oldPoint.resetsAt > nowMs ? oldPoint : null;

  if ("reason" in input) {
    if (open !== null) return { next: open, sample: null, write: false };
    const same = old !== null && isStoredReason(old) && old.reason === input.reason;
    return { next: { reason: input.reason, at: nowMs }, sample: null, write: !same };
  }

  const point: QuotaPoint = { usedPercent: input.usedPercent, resetsAt: input.resetsAt };
  // A stored time in the future does not hold back a reading.
  const stored = open !== null && open.at <= nowMs + FUTURE_SLACK_MS ? open : null;
  const verdict = verdictOn(stored, point, reading, nowMs);
  if (stored !== null && verdict === "ignored") return { next: stored, sample: null, write: false };

  const isNew = verdict === "new";
  const before = stored !== null && isSameReset(stored, point) ? stored : null;
  const lastNew = before?.lastNew;
  const isReset = before !== null && isDrop(Math.max(before.usedPercent, lastNew?.usedPercent ?? 0), point.usedPercent);
  const changed = oldPoint === null || oldPoint.usedPercent !== point.usedPercent || oldPoint.resetsAt !== point.resetsAt;
  // The first new reading of a percent gets a line, so that a later drop shows.
  const isSample = changed || (isNew && lastNew?.usedPercent !== point.usedPercent);
  const isDue = (time: number): boolean => nowMs < time || nowMs - time >= QUOTA_LATEST_REFRESH_MS;
  const nextNew = isNew ? { usedPercent: point.usedPercent, at: nowMs, resetAt: isReset ? nowMs : lastNew?.resetAt ?? null } : lastNew;
  return {
    next: { ...point, at: nowMs, ...(nextNew === undefined ? {} : { lastNew: nextNew }) },
    sample: isSample ? { ...point, ...(isNew ? { fresh: true } : {}) } : null,
    write: isSample || isDue(oldPoint.at) || (isNew && isDue(lastNew?.at ?? 0)),
  };
}

const PASSING_ERRORS: ReadonlySet<string> = new Set(["ENOSPC", "EDQUOT", "EIO", "EMFILE", "ENFILE", "EAGAIN", "EINTR"]);

// True for a short write, a full disk and the like. A file that is not safe or not
// writable stays so until a person repairs it.
function canPass({ code, sys }: FsError): boolean {
  return code === "io_error" && (sys === null || PASSING_ERRORS.has(sys));
}

// The record side. `quota` is a parsed statusline; `nowMs` is the sample time.
export function recordStatuslineQuota(
  dataDir: string,
  quota: StatuslineQuota,
  nowMs: number,
  deps: FsDeps = defaultDeps(),
): Result<QuotaWriteReport, FsError> {
  const skipped = { appended: 0, skipped: 0, full: 0, latestWritten: false };
  return withLatestLock(dataDir, deps, RECORD_LOCK_TRIES, skipped, (stored) => {
    const before = valuesOf(stored.claude);
    const uses = readSessionUses(dataDir, deps);
    const { session } = quota;
    const percentOf = (window: QuotaWindow): number | null => {
      const entry = quota[window];
      return "reason" in entry ? null : entry.usedPercent;
    };
    const percents: Percents = { five_hour: percentOf("five_hour"), week: percentOf("week") };
    const used = session === null ? uses : withUse(uses, session, percents, nowMs);
    // A use that is not saved would make each repeat a new reading.
    const known = used === uses || writeSessionUses(dataDir, used, deps).ok ? session : null;
    const planOf = (window: QuotaWindow): WindowPlan =>
      planWindow(quota[window], before[window], nowMs, readingOf(uses, known, window, percents[window], nowMs));
    const plans: Record<QuotaWindow, WindowPlan> = { five_hour: planOf("five_hour"), week: planOf("week") };

    const samples: QuotaSample[] = [];
    for (const window of QUOTA_WINDOWS) {
      const { sample } = plans[window];
      if (sample !== null) samples.push({ provider: "claude", window, at: nowMs, ...sample });
    }
    // The latest file says which numbers are saved. After an append that can work later
    // it stays, and so does the use, so that the next statusline tries again.
    const appended = appendSamples(dataDir, samples, deps);
    if (!appended.ok && canPass(appended.error)) {
      if (used !== uses) writeSessionUses(dataDir, uses, deps);
      return appended;
    }
    const write = QUOTA_WINDOWS.some((window) => plans[window].write);
    const next: LatestSection = { five_hour: plans.five_hour.next, week: plans.week.next };
    const latest = write ? writeLatest(dataDir, next, valuesOf(stored.codex), deps) : ok(null);
    if (!appended.ok) return appended;
    if (!latest.ok) return latest;
    return ok({ appended: appended.value.appended, skipped: 0, full: appended.value.full, latestWritten: write });
  });
}

// A sample without its time: the same provider, window, percent and reset time
// say the same thing, whenever they were seen.
function sampleKey(provider: unknown, window: unknown, usedPercent: unknown, resetsAt: unknown): string {
  return JSON.stringify([provider, window, usedPercent, resetsAt]);
}

interface StoredMonth {
  readonly keys: Set<string>;
  // The percent of the last app-server line of each window.
  readonly appServerPercent: Map<unknown, unknown>;
}

// The samples in a month file. A line that does not parse gives nothing.
function storedMonth(path: string, deps: FsDeps): StoredMonth {
  const month: StoredMonth = { keys: new Set(), appServerPercent: new Map() };
  const text = readOwnFile(path, QUOTA_MONTH_READ_CAP_BYTES, deps);
  if (!text.ok) return month;
  for (const line of text.value.split("\n")) {
    const parsed = parseJson(line);
    const row = parsed.ok ? asRow(parsed.value) : null;
    if (row === null) continue;
    month.keys.add(sampleKey(row["p"], row["w"], row["pct"], row["reset"]));
    if (row["p"] === "codex" && row["fresh"] === true) month.appServerPercent.set(row["w"], row["pct"]);
  }
  return month;
}

// Compare sources by time. The app-server wins a tie. Only two rollout points
// use the reset and percent rule, which keeps restamped child copies in order.
function replacesCodexPoint(window: QuotaWindow, old: StoredPoint, next: StoredPoint, nowMs: number): boolean {
  if (window === "five_hour" && !fitsFiveHour(old.at, old.resetsAt)) return true;
  if (old.at > nowMs + FUTURE_SLACK_MS) return true;
  if (next.src === "appserver") return next.at >= old.at;
  if (old.src === "appserver") return next.at > old.at;
  return !beats(old, next);
}

function latestCodexPoint(
  window: QuotaWindow,
  old: StoredValue | null,
  samples: readonly RolloutQuotaSample[],
  src: CodexSource,
  nowMs: number,
): StoredPoint | null {
  let best: RolloutQuotaSample | null = null;
  for (const sample of samples) {
    if (sample.window !== window) continue;
    if (window === "five_hour" && !fitsFiveHour(sample.at, sample.resetsAt)) continue;
    if (best === null || (src === "appserver" ? sample.at >= best.at : beats(sample, best))) best = sample;
  }
  if (best === null) return null;
  const { usedPercent, resetsAt, at, reached = false } = best;
  const next = { usedPercent, resetsAt, at, src, reached };
  if (old !== null && !isStoredReason(old) && checkQuotaPoint(old.usedPercent, old.resetsAt, old.at).ok) {
    if (!replacesCodexPoint(window, old, next, nowMs)) return null;
  }
  return next;
}

function samePoint(a: StoredValue | null, b: StoredPoint): boolean {
  if (a === null || isStoredReason(a)) return false;
  return a.usedPercent === b.usedPercent && a.resetsAt === b.resetsAt && a.at === b.at
    && (a.src ?? "rollouts") === b.src && (a.reached ?? false) === b.reached;
}

// The Codex section with the points that change, or null when no point changes.
function planCodexLatest(
  old: LatestSection, samples: readonly RolloutQuotaSample[], src: CodexSource, nowMs: number,
): LatestSection | null {
  const next: LatestSection = { five_hour: old.five_hour, week: old.week };
  let write = false;
  for (const window of QUOTA_WINDOWS) {
    const point = latestCodexPoint(window, old[window], samples, src, nowMs);
    if (point === null || samePoint(old[window], point)) continue;
    next[window] = point;
    write = true;
  }
  return write ? next : null;
}

// Rewrites the Codex section when a point changes. The Claude section stays.
function refreshCodexLatest(
  dataDir: string,
  samples: readonly RolloutQuotaSample[],
  src: CodexSource,
  deps: FsDeps,
): Result<boolean, FsError> {
  if (samples.length === 0) return ok(false);
  return withLatestLock(dataDir, deps, 1, false, (stored) => {
    const next = planCodexLatest(valuesOf(stored.codex), samples, src, deps.nowMs());
    if (next === null) return ok(false);
    const written = writeLatest(dataDir, valuesOf(stored.claude), next, deps);
    return written.ok ? ok(true) : written;
  });
}

// The saved Codex samples that are later than their window in the latest file. A busy
// lock or a stop kept them out of it, and no later pass reads their log rows again.
// Looks without the lock and gives none when they would change nothing.
function missedCodexSamples(dataDir: string, deps: FsDeps): readonly QuotaSample[] {
  const stored = loadStored(dataDir, deps);
  if (!stored.ok && stored.error !== "missing") return [];
  const nowMs = deps.nowMs();
  const old = valuesOf(stored.ok ? stored.value.codex : EMPTY_STORED);
  // An older sample has no open window.
  const months = [...new Set([nowMs - QUOTA_MAX_AHEAD_MS, nowMs].map(monthOf))];
  const missed = readQuotaSamples(dataDir, months, nowMs, deps).filter(({ provider, window, at }) => {
    const point = old[window];
    return provider === "codex" && (point === null || isStoredReason(point) || at > point.at);
  });
  return planCodexLatest(old, missed, "rollouts", nowMs) === null ? [] : missed;
}

// Both sources share the monthly dedupe keys. Repeats can update the latest file
// without an extra line in the month file. An app-server reading is never a copy. So one
// with another percent than the last is a new line: it shows a drop and the use after it.
function storeCodexSamples(
  dataDir: string,
  samples: readonly RolloutQuotaSample[],
  src: CodexSource,
  deps: FsDeps,
): Result<QuotaWriteReport, FsError> {
  const months = new Map<string, StoredMonth>();
  const fresh: QuotaSample[] = [];
  const seen = samples.slice(0, MAX_STORE_SAMPLES);
  for (const { window, at, usedPercent, resetsAt } of seen) {
    const sample: QuotaSample = {
      provider: "codex", window, at, usedPercent, resetsAt, ...(src === "appserver" ? { fresh: true } : {}),
    };
    const path = join(dataDir, quotaMonthFile(sample.at));
    const key = sampleKey(sample.provider, sample.window, sample.usedPercent, sample.resetsAt);
    let month = months.get(path);
    if (month === undefined) {
      month = storedMonth(path, deps);
      months.set(path, month);
    }
    const isRepeat = src === "appserver" ? month.appServerPercent.get(window) === usedPercent : true;
    if (month.keys.has(key) && isRepeat) continue;
    month.keys.add(key);
    if (src === "appserver") month.appServerPercent.set(window, usedPercent);
    fresh.push(sample);
  }
  const appended = appendSamples(dataDir, fresh, deps);
  if (!appended.ok) return appended;
  const latest = refreshCodexLatest(dataDir, seen, src, deps);
  if (!latest.ok) return latest;
  const { appended: count, full } = appended.value;
  return ok({ appended: count, skipped: samples.length - count - full, full, latestWritten: latest.value });
}

// The rollout samples of one collect or refresh pass. The missed samples go first: a
// later, lower copy in this pass would hide them. A failure there does not stop the pass.
export function storeCodexQuota(
  dataDir: string,
  samples: readonly RolloutQuotaSample[],
  deps: FsDeps = defaultDeps(),
): Result<QuotaWriteReport, FsError> {
  const missed = refreshCodexLatest(dataDir, missedCodexSamples(dataDir, deps), "rollouts", deps);
  const stored = storeCodexSamples(dataDir, samples, "rollouts", deps);
  if (!stored.ok) return stored;
  return ok({ ...stored.value, latestWritten: stored.value.latestWritten || (missed.ok && missed.value) });
}

// The parsed windows from one app-server reply.
export function storeAppServerReading(
  dataDir: string,
  samples: readonly CodexQuotaSample[],
  deps: FsDeps = defaultDeps(),
): Result<QuotaWriteReport, FsError> {
  return storeCodexSamples(dataDir, samples, "appserver", deps);
}
