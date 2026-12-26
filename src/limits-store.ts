import { join } from "node:path";
import type { SwitchSetting } from "./config.ts";
import {
  EARLIEST_TIME_MS, FUTURE_SLACK_MS, PROVIDERS_REGISTRY, RESET_TOLERANCE_MS,
  asRow, checkWindowPoint, err, ok, ownField, parseJson, refreshableIds, utcMonthOf,
  type LimitWindow, type RefreshableId, type Result, type WindowPoint,
} from "./core.ts";
import {
  appendLine, checkOwnFileReplacement, defaultDeps, existingDataDir, lstatEntry, readOwnFile, writeOwnFile, type FsDeps, type FsError,
} from "./fsafe.ts";

const VERSION = 1;
const STATE_FILE = "limits-state.json";
const GOOD_FILE = "provider-limits.json";
const MODE = 0o600;
const STATE_CAP = 4 * 1024;
const GOOD_CAP = 16 * 1024;
const MONTH_CAP = 1024 * 1024;
const MAX_READ_MONTHS = 24;
export const MAX_PROVIDER_WINDOWS = 8;
const DAY_MS = 24 * 60 * 60_000;
const ANCHOR_STEP_MS = 10 * 60_000;
const MONTH_NAME = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const KEY = /^[a-f0-9]{64}$/;

export const LIMIT_OUTCOMES = [
  "ok", "off", "missing", "unsafe", "too_large", "bad_token", "expired", "auth", "rate", "timeout",
  "moved", "shape", "old", "unsupported", "zero_limit", "bad_percent", "bad_reset", "error", "stale",
] as const;
export type LimitOutcome = (typeof LIMIT_OUTCOMES)[number];
export type LimitFailure = Exclude<LimitOutcome, "ok">;
export type LimitsStoreFailure = "shape" | "unsafe" | "too_large" | "error";
const outcomes: ReadonlySet<unknown> = new Set(LIMIT_OUTCOMES);

export interface FetchCtx {
  readonly homeDir: string;
  readonly dataDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly nowMs: number;
  readonly signal: AbortSignal;
  readonly mayContinue: () => boolean;
  readonly transport?: unknown;
}

export interface ProviderAdapter {
  // Capture the identity used for this attempt, not a replacement that arrives during the request.
  readonly readLimits: (ctx: FetchCtx, captureHoldKey?: (key: string) => void) => Promise<Result<ProviderReading, LimitFailure>>;
  readonly holdKey: (ctx: FetchCtx) => Result<string, LimitFailure> | Promise<Result<string, LimitFailure>>;
}

export interface LimitAttempt {
  readonly attempt_at: number;
  readonly outcome: LimitOutcome;
  readonly next_at: number;
  readonly hold_until?: number;
  readonly key?: string;
}

export type LimitSample = WindowPoint & { readonly at: number };
export type ProviderWindow = LimitSample & { readonly pool: string; readonly window: LimitWindow };
export interface ProviderReading {
  readonly plan: "other";
  readonly windows: readonly ProviderWindow[];
}

export type StoredProviderWindow = ProviderWindow & { readonly anchor: LimitSample } & (
  | { readonly prev: LimitSample; readonly reset_between?: never }
  | { readonly prev: null; readonly reset_between?: true }
);
export interface ProviderGood {
  readonly good_at: number;
  readonly plan: ProviderReading["plan"];
  readonly windows: readonly StoredProviderWindow[];
}

type ByProvider<T> = Readonly<Partial<Record<RefreshableId, T>>>;
export type LimitsState = ByProvider<LimitAttempt>;
export type ProviderLimits = ByProvider<ProviderGood>;
export type ProviderWriteOutcomes = ByProvider<LimitOutcome>;

type ReadFile<T> = Result<ByProvider<T>, LimitsStoreFailure>;

function isTime(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= EARLIEST_TIME_MS && value <= max;
}

function isOutcome(value: unknown): value is LimitOutcome {
  return outcomes.has(value);
}

function parseAttempt(id: RefreshableId, input: unknown, now: number): Result<LimitAttempt, "shape"> {
  const row = asRow(input);
  const attempt_at = ownField(row, "attempt_at");
  const next_at = ownField(row, "next_at");
  const hold_until = ownField(row, "hold_until");
  const outcome = ownField(row, "outcome");
  const key = ownField(row, "key");
  if (id === "cursor" && (key !== undefined || hold_until !== undefined)) return err("shape");
  const interval = PROVIDERS_REGISTRY[id].limits.intervalMs;
  if (!isTime(attempt_at, now + FUTURE_SLACK_MS) || !isTime(next_at, now + DAY_MS) || next_at < attempt_at + interval ||
      (hold_until !== undefined && !isTime(hold_until, now + DAY_MS)) || !isOutcome(outcome) ||
      (key !== undefined && (typeof key !== "string" || key.length !== 64 || !KEY.test(key)))) return err("shape");
  return ok({ attempt_at, next_at, outcome, ...(hold_until === undefined ? {} : { hold_until }), ...(key === undefined ? {} : { key }) });
}

function parseSample(window: LimitWindow, input: unknown, maxAt: number): Result<LimitSample, LimitFailure> {
  const row = asRow(input);
  const at = ownField(row, "at");
  if (!isTime(at, maxAt)) return err("shape");
  const point = checkWindowPoint(window, row, at);
  return point.ok ? ok({ ...point.value, at }) : point;
}

function parseWindow(id: RefreshableId, input: unknown, maxAt: number): Result<ProviderWindow, LimitFailure> {
  const row = asRow(input);
  const pool = ownField(row, "pool");
  const window = ownField(row, "window");
  const unit = ownField(row, "unit");
  if (typeof pool !== "string" || pool.length > 64 || (window !== "five_hour" && window !== "week" && window !== "month")) {
    return err("shape");
  }
  const pools: readonly { id: string; windows: readonly { key: string; unit: string }[] }[] = PROVIDERS_REGISTRY[id].limits.pools;
  const allowed = pools.some((entry) => entry.id === pool &&
    entry.windows.some((w) => w.key === window && w.unit === unit));
  if (!allowed) return err("shape");
  const sample = parseSample(window, row, maxAt);
  return sample.ok ? ok({ pool, window, ...sample.value }) : sample;
}

export function sameLimitPeriod(earlier: LimitSample, later: LimitSample): boolean {
  return later.at >= earlier.at && later.at < earlier.resets_at &&
    Math.abs(earlier.resets_at - later.resets_at) <= RESET_TOLERANCE_MS;
}

function sampleOf(point: LimitSample): LimitSample {
  const { at, pct, resets_at } = point;
  return point.unit === "usd"
    ? { at, pct, resets_at, unit: point.unit, over: point.over, used_cents: point.used_cents, limit_cents: point.limit_cents }
    : { at, pct, resets_at, unit: point.unit, over: point.over };
}

function sameSampleBasis(a: LimitSample, b: LimitSample): boolean {
  if (a.unit === "usd" && b.unit === "usd") return a.limit_cents === b.limit_cents;
  return a.unit === b.unit;
}

function storedSample(window: LimitWindow, input: unknown, latest: LimitSample): LimitSample | null {
  const sample = parseSample(window, input, latest.at);
  if (!sample.ok || !sameSampleBasis(sample.value, latest) || !sameLimitPeriod(sample.value, latest)) return null;
  // The same key order as a new sample, so a read and a new write give the same bytes.
  return sampleOf(sample.value);
}

function parseSnapshot(
  id: RefreshableId, input: unknown, now: number, stored: boolean,
): Result<ProviderGood, LimitFailure> {
  const row = asRow(input);
  const good_at = ownField(row, "good_at");
  const entries = ownField(row, "windows");
  if (!isTime(good_at, now + FUTURE_SLACK_MS) || !Array.isArray(entries) || entries.length === 0 || entries.length > MAX_PROVIDER_WINDOWS) {
    return err("shape");
  }
  const windows: StoredProviderWindow[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    if (!Object.hasOwn(entries, index)) return err("shape");
    const entry: unknown = entries[index];
    const point = parseWindow(id, entry, now + FUTURE_SLACK_MS);
    if (!point.ok) return point;
    const latest = point.value;
    if (latest.at < good_at || windows.some((w) => w.pool === latest.pool && w.window === latest.window)) return err("shape");
    const fields = asRow(entry);
    const anchorField = stored ? ownField(fields, "anchor") : undefined;
    const prevField = stored ? ownField(fields, "prev") : undefined;
    const anchor = anchorField === undefined ? sampleOf(latest) : storedSample(latest.window, anchorField, latest);
    if (anchor === null) return err("shape");
    const reset = stored ? ownField(fields, "reset_between") : undefined;
    if (prevField === undefined || prevField === null) {
      if (reset !== undefined && reset !== true) return err("shape");
      windows.push({ ...latest, anchor, prev: null, ...(reset === true ? { reset_between: true } : {}) });
    } else {
      const prev = storedSample(latest.window, prevField, anchor);
      if (prev === null || anchor.at - prev.at < ANCHOR_STEP_MS || reset !== undefined) return err("shape");
      windows.push({ ...latest, anchor, prev });
    }
  }
  // This build has no provider plan labels. Do not store input text in their place.
  return ok({ good_at, plan: "other", windows });
}

function parseProviders<T>(
  input: unknown, parse: (id: RefreshableId, value: unknown) => Result<T, LimitsStoreFailure>,
): ReadFile<T> {
  const row = asRow(input);
  if (row === null) return err("shape");
  const providers: Partial<Record<RefreshableId, T>> = {};
  for (const id of refreshableIds) {
    if (!Object.hasOwn(row, id)) continue;
    const parsed = parse(id, row[id]);
    if (!parsed.ok) return parsed;
    providers[id] = parsed.value;
  }
  return ok(providers);
}

function readProviders<T>(
  path: string, cap: number, deps: FsDeps, parse: (id: RefreshableId, value: unknown) => Result<T, LimitsStoreFailure>,
): ReadFile<T> {
  const text = readOwnFile(path, cap, deps, MODE);
  if (!text.ok) return text.error === "missing" ? ok({}) : err(text.error);
  const parsed = parseJson(text.value);
  const row = parsed.ok ? asRow(parsed.value) : null;
  if (ownField(row, "version") !== VERSION) return err("shape");
  return parseProviders(ownField(row, "providers"), parse);
}

export function readLimitsState(dataDir: string, deps: FsDeps = defaultDeps()): ReadFile<LimitAttempt> {
  const now = deps.nowMs();
  return readProviders(join(dataDir, STATE_FILE), STATE_CAP, deps, (id, input) => parseAttempt(id, input, now));
}

export function canRepairLimitsState(dataDir: string, deps: FsDeps): boolean {
  return checkOwnFileReplacement(join(dataDir, STATE_FILE), deps).ok;
}

export function readProviderLimits(dataDir: string, deps: FsDeps = defaultDeps()): ReadFile<ProviderGood> {
  const now = deps.nowMs();
  return readProviders(join(dataDir, GOOD_FILE), GOOD_CAP, deps, (id, input) => {
    const parsed = parseSnapshot(id, input, now, true);
    return parsed.ok ? parsed : err("shape");
  });
}

function fileBody<T>(providers: ByProvider<T>, cap: number): Result<string, "too_large"> {
  const text = JSON.stringify({ version: VERSION, providers });
  return Buffer.byteLength(text) <= cap ? ok(text) : err("too_large");
}

function writeFailure(error: FsError): LimitsStoreFailure {
  switch (error.code) {
    case "unsafe_file": return "unsafe";
    case "too_large": return "too_large";
    default: return "error";
  }
}

// A refresh can wait on a provider after it first checks the data folder.
function writeInLimitsDir(dataDir: string, deps: FsDeps, write: () => Result<null, FsError>): Result<null, LimitsStoreFailure> {
  if (!existingDataDir(dataDir, deps).ok) return err("unsafe");
  const result = write();
  return result.ok ? result : err(writeFailure(result.error));
}

// Only the refresh lock holder writes the attempt record.
export function writeLimitsState(dataDir: string, input: unknown, deps: FsDeps = defaultDeps()): Result<null, LimitsStoreFailure> {
  const now = deps.nowMs();
  const checked = parseProviders(input, (id, value) => parseAttempt(id, value, now));
  if (!checked.ok) return checked;
  const body = fileBody(checked.value, STATE_CAP);
  if (!body.ok) return body;
  return writeInLimitsDir(dataDir, deps, () => writeOwnFile(join(dataDir, STATE_FILE), body.value, deps));
}

function withAnchor(point: ProviderWindow, before: StoredProviderWindow | undefined): StoredProviderWindow {
  const anchor = sampleOf(point);
  if (before === undefined || !sameSampleBasis(before, point) || point.at < before.at) return { ...point, anchor, prev: null };
  if (!sameLimitPeriod(before.anchor, point)) return { ...point, anchor, prev: null, reset_between: true };
  if (point.at - before.anchor.at >= ANCHOR_STEP_MS) return { ...point, anchor, prev: before.anchor };
  if (before.prev !== null) return { ...point, anchor: before.anchor, prev: before.prev };
  return { ...point, anchor: before.anchor, prev: null, ...(before.reset_between ? { reset_between: true } : {}) };
}

function monthPath(dataDir: string, id: RefreshableId, month: string): string {
  return join(dataDir, `limits-${id}-${month}.jsonl`);
}

function samplesOf(id: RefreshableId, text: string, maxAt: number, month: string): ProviderWindow[] {
  const samples: ProviderWindow[] = [];
  for (const line of text.split("\n")) {
    const parsed = parseJson(line);
    if (!parsed.ok) continue;
    const point = parseWindow(id, parsed.value, maxAt);
    if (point.ok && utcMonthOf(point.value.at) === month) samples.push(point.value);
  }
  return samples;
}

export function readProviderSamples(
  dataDir: string, id: RefreshableId, months: readonly string[], deps: FsDeps = defaultDeps(),
): readonly ProviderWindow[] {
  const maxAt = deps.nowMs() + FUTURE_SLACK_MS;
  const samples: ProviderWindow[] = [];
  for (const month of months.slice(0, MAX_READ_MONTHS)) {
    if (month.length !== 7 || !MONTH_NAME.test(month)) continue;
    const text = readOwnFile(monthPath(dataDir, id, month), MONTH_CAP, deps, MODE);
    if (!text.ok) continue;
    for (const sample of samplesOf(id, text.value, maxAt, month)) samples.push(sample);
  }
  return samples;
}

function sampleKey(point: ProviderWindow): string {
  const cents = point.unit === "usd" ? [point.used_cents, point.limit_cents] : [];
  return JSON.stringify([point.pool, point.window, point.unit, point.pct, point.resets_at, ...cents]);
}

interface MonthAppend {
  readonly path: string;
  readonly missing: boolean;
  readonly lines: readonly string[];
}

function planMonth(
  dataDir: string, id: RefreshableId, month: string, points: readonly ProviderWindow[], now: number, deps: FsDeps,
): Result<MonthAppend, LimitsStoreFailure> {
  const path = monthPath(dataDir, id, month);
  const text = readOwnFile(path, MONTH_CAP, deps, MODE);
  if (!text.ok && text.error !== "missing") return err(text.error);
  const existing = text.ok ? text.value : "";
  // A return to an earlier value is a change, not a repeat of the latest sample.
  const series = (point: ProviderWindow) => `${point.pool}:${point.window}`;
  const last = new Map(samplesOf(id, existing, now + FUTURE_SLACK_MS, month).map((point) => [series(point), sampleKey(point)]));
  const lines = points.filter((point) => last.get(series(point)) !== sampleKey(point)).map((point) => JSON.stringify(point));
  if (lines.length > 0 && text.ok) {
    const size = lstatEntry(path);
    if (!size.ok) return err(writeFailure(size.error));
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? 1 : 0;
    const growth = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, prefix);
    if (size.value.size + growth > MONTH_CAP) return err("too_large");
  }
  return ok({ path, missing: !text.ok, lines });
}

type WriteRefusal = (id: RefreshableId) => "off" | "timeout" | null;

function appendSamples(
  dataDir: string, id: RefreshableId, snapshot: ProviderGood, now: number, deps: FsDeps, refusal: WriteRefusal,
): Result<null, LimitFailure> {
  const months = new Map<string, ProviderWindow[]>();
  for (const { anchor: _anchor, prev: _prev, reset_between: _reset, ...point } of snapshot.windows) {
    const month = utcMonthOf(point.at);
    if (month === null || !MONTH_NAME.test(month)) return err("shape");
    const points = months.get(month);
    if (points === undefined) months.set(month, [point]);
    else points.push(point);
  }
  const appends: MonthAppend[] = [];
  for (const [month, points] of months) {
    const append = planMonth(dataDir, id, month, points, now, deps);
    if (!append.ok) return append;
    appends.push(append.value);
  }
  for (const { path, missing, lines } of appends) {
    if (lines.length === 0) continue;
    if (missing) {
      const stopped = refusal(id);
      if (stopped !== null) return err(stopped);
      const wrote = writeInLimitsDir(dataDir, deps, () => writeOwnFile(path, `${lines.join("\n")}\n`, deps));
      if (!wrote.ok) return wrote;
      continue;
    }
    for (const line of lines) {
      const stopped = refusal(id);
      if (stopped !== null) return err(stopped);
      const wrote = writeInLimitsDir(dataDir, deps, () => appendLine(path, line, deps, MONTH_CAP));
      if (!wrote.ok) return wrote;
    }
  }
  return ok(null);
}

// Only the refresh lock holder writes good data. Supply successes only, stamped
// with their reservation times. The caller records outcomes after this returns.
export function writeProviderLimits(
  dataDir: string, updates: unknown, deps: FsDeps = defaultDeps(), refusal: WriteRefusal = () => null,
): Result<ProviderWriteOutcomes, LimitsStoreFailure> {
  const row = asRow(updates);
  if (row === null) return err("shape");
  const old = readProviderLimits(dataDir, deps);
  if (!old.ok) return old;
  const now = deps.nowMs();
  const next = { ...old.value };
  const candidates: Partial<Record<RefreshableId, ProviderGood>> = {};
  const results: Partial<Record<RefreshableId, LimitOutcome>> = {};
  for (const id of refreshableIds) {
    if (!Object.hasOwn(row, id)) continue;
    const parsed = parseSnapshot(id, row[id], now, false);
    if (!parsed.ok) {
      results[id] = parsed.error;
      continue;
    }
    const prior = old.value[id];
    if (prior !== undefined && parsed.value.good_at < prior.good_at) {
      results[id] = "error";
      continue;
    }
    const windows = parsed.value.windows.map((point) =>
      withAnchor(point, prior?.windows.find((w) => w.pool === point.pool && w.window === point.window)));
    const candidate = { ...parsed.value, windows };
    candidates[id] = candidate;
    next[id] = candidate;
  }
  if (!fileBody(next, GOOD_CAP).ok) return err("too_large");

  for (const id of refreshableIds) {
    const candidate = candidates[id];
    if (candidate === undefined) continue;
    const logged = appendSamples(dataDir, id, candidate, now, deps, refusal);
    if (logged.ok) {
      results[id] = "ok";
      continue;
    }
    // Forecasts use the snapshot. Only task estimates need a complete sample log.
    const logOptional = PROVIDERS_REGISTRY[id].estimateBasis === "none" &&
      (logged.error === "too_large" || logged.error === "unsafe" || logged.error === "error");
    if (!logOptional) delete candidates[id];
    // Report an unsafe sample file even if the good snapshot can be saved.
    results[id] = logOptional && logged.error !== "unsafe" ? "ok" : logged.error;
  }
  return saveAccepted(dataDir, old.value, candidates, results, deps, refusal);
}

function saveAccepted(
  dataDir: string, prior: ProviderLimits, candidates: ProviderLimits, outcomes: ProviderWriteOutcomes, deps: FsDeps, refusal: WriteRefusal,
): Result<ProviderWriteOutcomes, LimitsStoreFailure> {
  const results = { ...outcomes };
  const accepted: Partial<Record<RefreshableId, ProviderGood>> = {};
  let changed = false;
  // There is one write for each provider, so the key order must not follow the order of the writes.
  for (const id of refreshableIds) {
    let good = prior[id];
    const candidate = candidates[id];
    if (candidate !== undefined) {
      const stopped = refusal(id);
      if (stopped !== null) results[id] = stopped;
      else {
        good = candidate;
        changed = true;
      }
    }
    if (good !== undefined) accepted[id] = good;
  }
  if (!changed) return ok(results);
  const body = fileBody(accepted, GOOD_CAP);
  if (!body.ok) return body;
  const wrote = writeInLimitsDir(dataDir, deps, () => writeOwnFile(join(dataDir, GOOD_FILE), body.value, deps));
  return wrote.ok ? ok(results) : wrote;
}

type WindowAvailability = (StoredProviderWindow & { readonly state: "known" }) |
  { readonly state: "unknown"; readonly pool: string; readonly window: LimitWindow; readonly reason: "reset" };

type ProviderAvailability = {
  readonly outcome: LimitOutcome | null;
  readonly last_attempt_at: number | null;
  readonly last_good_at: number | null;
  readonly windows: readonly WindowAvailability[];
} & ({ readonly state: "known"; readonly reason: null } | { readonly state: "unknown"; readonly reason: LimitFailure | "reset" });

export function judgeProvider(
  state: ReadFile<LimitAttempt>, good: ReadFile<ProviderGood>, provider: { readonly id: RefreshableId; readonly setting: SwitchSetting }, now: number,
): ProviderAvailability {
  const attempt = state.ok ? state.value[provider.id] : undefined;
  const saved = good.ok ? good.value[provider.id] : undefined;
  const base = { outcome: attempt?.outcome ?? null, last_attempt_at: attempt?.attempt_at ?? null, last_good_at: saved?.good_at ?? null };
  const unknown = (reason: LimitFailure | "reset", windows: readonly WindowAvailability[] = []): ProviderAvailability =>
    ({ ...base, state: "unknown", reason, windows });
  if (provider.setting === "off") return unknown("off");
  if (!state.ok) return unknown(state.error);
  if (attempt === undefined) return unknown("missing");
  if (attempt.outcome !== "ok") return unknown(attempt.outcome);
  if (!good.ok) return unknown(good.error);
  if (saved === undefined || saved.good_at !== attempt.attempt_at) return unknown("error");
  const interval = PROVIDERS_REGISTRY[provider.id].limits.intervalMs;
  if (!Number.isFinite(now) || saved.good_at > now + FUTURE_SLACK_MS) return unknown("error");
  if (now - saved.good_at >= 2 * interval) return unknown("stale");
  const windows: WindowAvailability[] = saved.windows.map((point) => point.resets_at <= now
    ? { state: "unknown", reason: "reset", pool: point.pool, window: point.window }
    : { ...point, state: "known" });
  return windows.some((point) => point.state === "known")
    ? { ...base, state: "known", reason: null, windows }
    : unknown("reset", windows);
}
