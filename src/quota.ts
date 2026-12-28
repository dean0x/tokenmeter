// Quota samples (plan 3.8, section 6).
//
//   quota-YYYY-MM.jsonl   one sample per line, in the UTC month of the sample
//   quota-latest.json     { version, claude: { five_hour, week }, codex?: { five_hour, week } }
//
// Before a drop of the Claude percent, the file also gets a line with the time when the
// old percent was last seen.
//
// A sample line is {"p","w","at","pct","reset"}: provider, window, sample time,
// used percent and reset time, the times in epoch milliseconds. Nothing else
// from the statusline JSON or from a rollout is stored: only these numbers.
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
// The Claude writer accepts a drop with the same reset time after about 10 minutes
// without confirmation of the stored percent. This holds off stale readings
// from idle sessions. A held drop does not confirm the stored percent.
// After a reset inside the window, an old, higher percent does not replace the stored
// one. This applies to Claude and to a Codex log copy after an app-server reading.
// See isOldReading.
// A missing or invalid window keeps its stored value while its period is open.
// Otherwise it gets a reason code: absent, bad_percent or bad_reset.
//
// The readers check owner, mode, a byte cap and the ranges. Anything else reads
// as unknown, with a reason code; the display shows "?".
//
// Within the newest reset period, Claude takes the latest sample. Codex takes
// the highest percent to ignore restamped copies. See pickLatestSample.
//
// A provider can set the percent back before the reset time. The month files then give
// the start of the count for the forecast. See withStart.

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
import type { CodexQuotaSample, QuotaWindow } from "./sources.ts";
import { type LimitReading, isDrop, isOldReading, startAfterReset } from "./window-start.ts";

// ---------------------------------------------------------------------------
// Names, caps and types
// ---------------------------------------------------------------------------

const KIB = 1024;

const QUOTA_VERSION = 1;
export const QUOTA_LATEST_FILE = "quota-latest.json";
const QUOTA_LATEST_LOCK = "quota-latest.lock";
export const QUOTA_LATEST_REFRESH_MS = 60_000;
const QUOTA_LOWER_HOLD_MS = 10 * 60_000;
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
}

export type WindowReason = "absent" | "bad_percent" | "bad_reset";

const WINDOW_REASONS: readonly WindowReason[] = ["absent", "bad_percent", "bad_reset"];

export interface UnusableWindow {
  readonly reason: WindowReason;
}

export type StatuslineWindow = QuotaPoint | UnusableWindow;

// The two windows of one statusline JSON. A window that was absent or invalid
// holds its reason.
export type StatuslineQuota = { readonly [W in QuotaWindow]: StatuslineWindow };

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
// or the reason why a window is not usable. The parsed object, and every other
// field in it, is dropped.
export function parseStatusline(text: string, nowMs: number): Result<StatuslineQuota, "bad_json"> {
  const parsed = parseJson(text);
  if (!parsed.ok) return parsed;
  const root = asRow(parsed.value);
  if (root === null) return err("bad_json");
  const limits = asRow(root["rate_limits"]);
  return ok({
    five_hour: windowOf(limits?.["five_hour"], nowMs),
    week: windowOf(limits?.["seven_day"], nowMs),
  });
}

// ---------------------------------------------------------------------------
// Sample lines and files
// ---------------------------------------------------------------------------

function monthFile(month: string): string {
  return `quota-${month}.jsonl`;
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
  return { provider, window, at, usedPercent: point.value.usedPercent, resetsAt: point.value.resetsAt };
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

interface StoredPoint extends QuotaPoint {
  // The last time the percent was confirmed, epoch milliseconds.
  readonly at: number;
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

function storedWindow(value: unknown): StoredWindow {
  if (value === null || value === undefined) return ok(null);
  const row = asRow(value);
  if (row === null) return err("bad_shape");
  const { usedPercent, resetsAt, at, reason, src, reached } = row;
  if (reason !== undefined) return isReason(reason) && isNumber(at) ? ok({ reason, at }) : err("bad_shape");
  if (!isNumber(usedPercent) || !isNumber(resetsAt) || !isNumber(at)) return err("bad_shape");
  if (src !== undefined && src !== "appserver" && src !== "rollouts") return err("bad_shape");
  if (reached !== undefined && typeof reached !== "boolean") return err("bad_shape");
  return ok({
    usedPercent, resetsAt, at,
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

// The readings of the window of `point` in time order, up to `point` itself.
function readingsUpTo({ provider, window, at, resetsAt, usedPercent }: QuotaSample, samples: readonly QuotaSample[]): readonly LimitReading[] {
  const windowMs = WINDOW_MS[window];
  const earlier = samples.filter((s) =>
    s.provider === provider && s.window === window && s.at < at &&
    s.at >= resetsAt - windowMs - RESET_TOLERANCE_MS && Math.abs(s.resetsAt - resetsAt) <= RESET_TOLERANCE_MS);
  const readings = [...earlier].sort((a, b) => a.at - b.at).map((s) => ({ at: s.at, usedPercent: s.usedPercent }));
  return [...readings, { at, usedPercent }];
}

// Adds the start of the count when the samples show a reset inside the window of `point`.
export function withStart<T extends QuotaSample>(point: T, samples: readonly QuotaSample[]): T & { readonly start?: LimitReading } {
  const start = startAfterReset(readingsUpTo(point, samples), WINDOW_MS[point.window]);
  return start === null ? point : { ...point, start };
}

// The readings that show when the percent of `point` changed. None: the files do not show it.
function savedReadings(point: QuotaSample, src: CodexSource | undefined, samples: readonly QuotaSample[]): readonly LimitReading[] {
  // Codex log copies with a reset time some seconds later are no sign of a reset.
  const own = src === undefined ? samples : samples.filter((s) => s.resetsAt === point.resetsAt);
  const readings = readingsUpTo(point, own);
  const { at, usedPercent } = point;
  const before = readings.at(-2);
  const isSaved = before?.usedPercent === usedPercent || own.some((s) =>
    s.provider === point.provider && s.window === point.window && s.at === at && s.usedPercent === usedPercent);
  if (isSaved) return readings;
  // A log percent is left out of the file when the file held it before. It changed after
  // the last saved reading. In other cases, the file is full.
  return src === "rollouts" && before !== undefined ? [...readings.slice(0, -1), { at: before.at, usedPercent }] : [];
}

type OldCheck = (window: QuotaWindow, stored: StoredPoint, next: LimitReading & QuotaPoint) => boolean;

// True when `next` repeats a percent from before a reset that `stored` comes after. Only
// a rise in the same period can be one, so most calls read no month file.
function oldCheck(provider: QuotaProvider, dataDir: string, nowMs: number, deps: FsDeps): OldCheck {
  let samples: readonly QuotaSample[] | null = null;
  // One pass can compare many log samples with the same point.
  let last: { readonly stored: StoredPoint; readonly readings: readonly LimitReading[] } | null = null;
  return (window, stored, next) => {
    if (Math.abs(next.resetsAt - stored.resetsAt) > RESET_TOLERANCE_MS || !isDrop(next.usedPercent, stored.usedPercent)) return false;
    samples ??= openWindowSamples(dataDir, nowMs, deps);
    if (last?.stored !== stored) last = { stored, readings: savedReadings({ provider, window, ...stored }, stored.src, samples) };
    return isOldReading(last.readings, next, WINDOW_MS[window]);
  };
}

function monthOf(atMs: number): string {
  return new Date(atMs).toISOString().slice(0, 7);
}

// The samples of every open window: the longest one is a week.
function openWindowSamples(dataDir: string, nowMs: number, deps: FsDeps): readonly QuotaSample[] {
  return readQuotaSamples(dataDir, [...new Set([nowMs - WEEK_MS, nowMs].map(monthOf))], nowMs, deps);
}

// One checked file read gives both providers' quotas. Each unknown window has a reason.
// The month files give the start of the count of each known window.
export function readLatestQuotas(dataDir: string, nowMs: number, deps: FsDeps = defaultDeps()): LatestQuotas {
  const stored = loadStored(dataDir, deps);
  if (!stored.ok) {
    const section = { five_hour: unknown(stored.error), week: unknown(stored.error) };
    return { claude: section, codex: section };
  }
  const { claude, codex } = stored.value;
  const samples = openWindowSamples(dataDir, nowMs, deps);
  const started = <T extends QuotaReading>(reading: T, provider: QuotaProvider, window: QuotaWindow): T => {
    if (!reading.known) return reading;
    const { start } = withStart({ provider, window, ...reading }, samples);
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

// All writers use the same lock. A busy lock skips the update without a wait.
function withLatestLock<T>(
  dataDir: string, deps: FsDeps, skipped: T, update: (stored: StoredFile) => Result<T, FsError>,
): Result<T, FsError> {
  const lock = acquireLock(join(dataDir, QUOTA_LATEST_LOCK), deps);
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
  readonly sample: QuotaPoint | null;
  // The latest file needs a rewrite.
  readonly write: boolean;
}

function planWindow(
  input: StatuslineWindow, old: StoredValue | null, nowMs: number, isOld: (stored: StoredPoint, next: StoredPoint) => boolean,
): WindowPlan {
  const oldPoint = old === null || isStoredReason(old) ? null : old;
  const oldSane = oldPoint !== null && checkQuotaPoint(oldPoint.usedPercent, oldPoint.resetsAt, oldPoint.at).ok;

  if ("reason" in input) {
    if (oldPoint !== null && oldSane && oldPoint.resetsAt > nowMs) return { next: oldPoint, sample: null, write: false };
    const same = old !== null && isStoredReason(old) && old.reason === input.reason;
    return { next: { reason: input.reason, at: nowMs }, sample: null, write: !same };
  }

  const age = oldPoint === null ? 0 : nowMs - oldPoint.at;
  if (oldPoint !== null && oldSane && oldPoint.at <= nowMs + FUTURE_SLACK_MS &&
      oldPoint.resetsAt === input.resetsAt && oldPoint.usedPercent > input.usedPercent && age < QUOTA_LOWER_HOLD_MS) {
    return { next: oldPoint, sample: null, write: false };
  }
  const point: QuotaPoint = { usedPercent: input.usedPercent, resetsAt: input.resetsAt };
  if (oldPoint !== null && oldSane && isOld(oldPoint, { ...point, at: nowMs })) return { next: oldPoint, sample: null, write: false };
  const changed = oldPoint === null || oldPoint.usedPercent !== point.usedPercent || oldPoint.resetsAt !== point.resetsAt;
  // A confirmation also refreshes a stored time in the future.
  return {
    next: { ...point, at: nowMs },
    sample: changed ? point : null,
    write: changed || age < 0 || age >= QUOTA_LATEST_REFRESH_MS,
  };
}

// Before a drop, the month file gets the time when the old percent was last seen. That time
// tells a reset from an old reading.
function lastBeforeDrop(
  old: StoredValue | null, next: QuotaPoint, nowMs: number,
): (QuotaPoint & { readonly at: number }) | null {
  if (old === null || isStoredReason(old) || Math.abs(old.resetsAt - next.resetsAt) > RESET_TOLERANCE_MS) return null;
  const { usedPercent, resetsAt, at } = old;
  if (at >= nowMs || !checkQuotaPoint(usedPercent, resetsAt, at).ok) return null;
  return isDrop(usedPercent, next.usedPercent) ? { usedPercent, resetsAt, at } : null;
}

function isSavedSample(dataDir: string, sample: QuotaSample, nowMs: number, deps: FsDeps): boolean {
  const line = sampleLine(sample);
  return readQuotaSamples(dataDir, [monthOf(sample.at)], nowMs, deps).some((saved) => sampleLine(saved) === line);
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
  return withLatestLock(dataDir, deps, skipped, (stored) => {
    const before = valuesOf(stored.claude);
    const isOld = oldCheck("claude", dataDir, nowMs, deps);
    const fresh: QuotaSample[] = [];
    const next: LatestSection = { five_hour: null, week: null };
    let write = false;
    for (const window of QUOTA_WINDOWS) {
      const plan = planWindow(quota[window], before[window], nowMs, (point, next) => isOld(window, point, next));
      next[window] = plan.next;
      const last = plan.sample === null ? null : lastBeforeDrop(before[window], plan.sample, nowMs);
      if (last !== null && !isSavedSample(dataDir, { provider: "claude", window, ...last }, nowMs, deps)) {
        fresh.push({ provider: "claude", window, ...last });
      }
      if (plan.sample !== null) fresh.push({ provider: "claude", window, at: nowMs, ...plan.sample });
      if (plan.write) write = true;
    }

    // The latest file says which numbers are saved. After an append that can work later
    // it stays, so that the next statusline tries again.
    const appended = appendSamples(dataDir, fresh, deps);
    if (!appended.ok && canPass(appended.error)) return appended;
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
  // The percent of the last Codex line of each window.
  readonly lastPercent: Map<unknown, unknown>;
}

// The samples in a month file. A line that does not parse gives nothing.
function storedMonth(path: string, deps: FsDeps): StoredMonth {
  const month: StoredMonth = { keys: new Set(), lastPercent: new Map() };
  const text = readOwnFile(path, QUOTA_MONTH_READ_CAP_BYTES, deps);
  if (!text.ok) return month;
  for (const line of text.value.split("\n")) {
    const parsed = parseJson(line);
    const row = parsed.ok ? asRow(parsed.value) : null;
    if (row === null) continue;
    month.keys.add(sampleKey(row["p"], row["w"], row["pct"], row["reset"]));
    if (row["p"] === "codex") month.lastPercent.set(row["w"], row["pct"]);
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
  isOld: OldCheck,
): StoredPoint | null {
  const oldPoint = old !== null && !isStoredReason(old) && checkQuotaPoint(old.usedPercent, old.resetsAt, old.at).ok ? old : null;
  let best: StoredPoint | null = null;
  for (const { window: sampleWindow, usedPercent, resetsAt, at, reached = false } of [...samples].sort((a, b) => a.at - b.at)) {
    if (sampleWindow !== window) continue;
    if (window === "five_hour" && !fitsFiveHour(at, resetsAt)) continue;
    const next: StoredPoint = { usedPercent, resetsAt, at, src, reached };
    // A log copy can repeat a percent from before a reset. The check goes in time order, so
    // that each real step is the base of the next one.
    if (src === "rollouts" && oldPoint !== null && isOld(window, best ?? oldPoint, next)) continue;
    if (best === null || src === "appserver" || beats(next, best)) best = next;
  }
  return best === null || (oldPoint !== null && !replacesCodexPoint(window, oldPoint, best, nowMs)) ? null : best;
}

function samePoint(a: StoredValue | null, b: StoredPoint): boolean {
  if (a === null || isStoredReason(a)) return false;
  return a.usedPercent === b.usedPercent && a.resetsAt === b.resetsAt && a.at === b.at
    && (a.src ?? "rollouts") === b.src && (a.reached ?? false) === b.reached;
}

// The Codex section with the points that change, or null when no point changes.
function planCodexLatest(
  old: LatestSection, samples: readonly RolloutQuotaSample[], src: CodexSource, nowMs: number, isOld: OldCheck,
): LatestSection | null {
  const next: LatestSection = { five_hour: old.five_hour, week: old.week };
  let write = false;
  for (const window of QUOTA_WINDOWS) {
    const point = latestCodexPoint(window, old[window], samples, src, nowMs, isOld);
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
  return withLatestLock(dataDir, deps, false, (stored) => {
    const nowMs = deps.nowMs();
    const next = planCodexLatest(valuesOf(stored.codex), samples, src, nowMs, oldCheck("codex", dataDir, nowMs, deps));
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
  return planCodexLatest(old, missed, "rollouts", nowMs, oldCheck("codex", dataDir, nowMs, deps)) === null ? [] : missed;
}

// Both sources share the monthly dedupe keys. Repeats can update the latest file
// without an extra line in the month file. An app-server reading is never a copy. So a
// known percent that differs from the last line is a new line: it shows a drop and the
// use after it.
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
    const sample: QuotaSample = { provider: "codex", window, at, usedPercent, resetsAt };
    const path = join(dataDir, quotaMonthFile(sample.at));
    const key = sampleKey(sample.provider, sample.window, sample.usedPercent, sample.resetsAt);
    let month = months.get(path);
    if (month === undefined) {
      month = storedMonth(path, deps);
      months.set(path, month);
    }
    const changed = src === "appserver" && month.lastPercent.get(window) !== usedPercent;
    if (month.keys.has(key) && !changed) continue;
    month.keys.add(key);
    month.lastPercent.set(window, usedPercent);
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
