import { isAbsolute, join } from "node:path";
import {
  PRIVATE_MODE, checkVersion, failureOf, mayContinue, resetMs, resolveBinary, runFailure, runOptions, savePrivate, stopped,
  type VersionCheck,
} from "./cli-limits.ts";
import { PERCENT_MAX, asRow, checkWindowPoint, err, ok, ownField, parseJson, type Result } from "./core.ts";
import { defaultDeps, readOwnFile } from "./fsafe.ts";
import type { FetchCtx, LimitFailure, ProviderAdapter, ProviderReading } from "./limits-store.ts";
import { GROK_USAGE_ARGS, GROK_VERSION_ARGS, resolveGrok, runGrok, type ResolvedGrok } from "./spawn.ts";

// Grok states that mean that the account has no limit to show.
const UNSUPPORTED_STATUS: ReadonlySet<unknown> = new Set(["managedByTeam", "selfMetered", "noBillingData", "apiKey", "modelEndpoint"]);
const RESET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const SECONDS_END = 19; // The length of YYYY-MM-DDTHH:MM:SS.

function windowOf(period: unknown): "week" | "month" | null {
  if (period === "weekly") return "week";
  return period === "monthly" ? "month" : null;
}

// A fraction of a second is permitted. The stored time has whole seconds.
function grokResetMs(value: unknown): number | null {
  return typeof value === "string" && RESET_TIME.test(value) ? resetMs(`${value.slice(0, SECONDS_END)}Z`) : null;
}

// The runner caps stdout. Keep only the percent, the period and the reset time.
function parseUsage(text: string, at: number): Result<ProviderReading, LimitFailure> {
  const json = parseJson(text);
  const root = json.ok ? asRow(json.value) : null;
  const status = ownField(root, "status");
  if (UNSUPPORTED_STATUS.has(status)) return err("unsupported");
  if (status !== "ok") return err("shape");
  if ((ownField(root, "partialFailure") ?? null) !== null) return err("error");
  const window = windowOf(ownField(root, "period"));
  const used = ownField(root, "usedPercent");
  const reset = ownField(root, "resetsAt");
  if (window === null || used === undefined || reset === undefined) return err("shape");
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return err("bad_percent");
  const point = checkWindowPoint(window, {
    unit: "percent", pct: Math.min(PERCENT_MAX, used), resets_at: grokResetMs(reset),
  }, at);
  return point.ok ? ok({ plan: "other", windows: [{ ...point.value, pool: "main", window, at }] }) : point;
}

const VERSION_LINE = /^grok (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?: |$)/;
const MIN_MAJOR = 2; // The floor is 2.0.0.

function versionRefusal(text: string): "old" | "shape" | null {
  const end = text.indexOf("\n");
  const match = VERSION_LINE.exec(end === -1 ? text : text.slice(0, end));
  if (match === null || !match.slice(1).every((part) => Number.isSafeInteger(Number(part)))) return "shape";
  return Number(match[1]) < MIN_MAJOR ? "old" : null;
}

const VERSION_CHECK: VersionCheck<ResolvedGrok> = {
  cacheFile: "grok-version.json",
  run: (bin, options) => runGrok(bin, GROK_VERSION_ARGS, options),
  textRefusal: versionRefusal,
  runRefusal: failureOf,
};

// The start record keeps one hour between attempts, also when the state file loses the entry.
const START_FILE = "grok-start.json";
const START_BYTES = 128;
const START_GAP_MS = 60 * 60_000;

function startedAt(text: string): number | null {
  const json = parseJson(text);
  const row = json.ok ? asRow(json.value) : null;
  const at = ownField(row, "started_at");
  return ownField(row, "version") === 1 && typeof at === "number" && Number.isSafeInteger(at) ? at : null;
}

// Save the attempt time before a program starts. Each doubt refuses the start.
function claimStart(ctx: FetchCtx): Result<null, LimitFailure> {
  if (!mayContinue(ctx)) return stopped(ctx);
  if (!isAbsolute(ctx.dataDir)) return err("error");
  const path = join(ctx.dataDir, START_FILE);
  const deps = defaultDeps();
  const saved = readOwnFile(path, START_BYTES, deps, PRIVATE_MODE);
  if (!saved.ok && saved.error !== "missing") return saved;
  let due = true;
  if (saved.ok) {
    const last = startedAt(saved.value);
    const age = last === null ? -1 : ctx.nowMs - last;
    if (age >= 0 && age < START_GAP_MS) return err("rate");
    // A record that is damaged or ahead of the clock starts a new hour, so the stop is not permanent.
    due = age >= 0;
  }
  const wrote = savePrivate(path, JSON.stringify({ version: 1, started_at: ctx.nowMs }), deps);
  if (!wrote.ok) return wrote;
  return due ? wrote : err("rate");
}

export const grokAdapter: ProviderAdapter = {
  holdKey(ctx) {
    const bin = resolveBinary(ctx, resolveGrok);
    return bin.ok ? ok(bin.value.binKey) : bin;
  },
  async readLimits(ctx, captureHoldKey) {
    const bin = resolveBinary(ctx, resolveGrok);
    if (!bin.ok) return bin;
    captureHoldKey?.(bin.value.binKey);
    const claimed = claimStart(ctx);
    if (!claimed.ok) return claimed;
    const version = await checkVersion(bin.value, ctx, VERSION_CHECK);
    if (!version.ok) return version;
    if (!mayContinue(ctx)) return stopped(ctx);
    const usage = await runGrok(bin.value, GROK_USAGE_ARGS, runOptions(ctx));
    if (!usage.ok) return runFailure(usage.error, ctx);
    if (!mayContinue(ctx)) return stopped(ctx);
    return parseUsage(usage.value, ctx.nowMs);
  },
};
