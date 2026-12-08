import { isAbsolute, join } from "node:path";
import { PERCENT_MAX, asRow, checkWindowPoint, err, ok, ownField, parseJson, type Result } from "./core.ts";
import { defaultDeps, readOwnFile, writeOwnFile } from "./fsafe.ts";
import { MAX_PROVIDER_WINDOWS, type FetchCtx, type LimitFailure, type ProviderAdapter, type ProviderReading, type ProviderWindow } from "./limits-store.ts";
import { AGY_USAGE_ARGS, AGY_VERSION_ARGS, resolveAgy, runAgy, type AgyRunError, type ResolvedAgy } from "./spawn.ts";

type Pool = "gemini" | "claude_gpt" | "other";
const MAX_LABEL = 64;
const RESET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SIGN_IN_PROMPT = "Please sign in to continue.";
const TOKEN_FIELDS = ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"] as const;

function poolOf(name: string): Pool {
  if (name.length <= MAX_LABEL) {
    if (name === "Gemini Models") return "gemini";
    if (name === "Claude/GPT Models") return "claude_gpt";
  }
  return "other";
}

function resetMs(value: unknown): number | null {
  if (typeof value !== "string" || value.length !== 20 || !RESET_TIME.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== `${value.slice(0, -1)}.000Z`) return null;
  return ms;
}

function parseBucket(input: unknown, pool: Pool, at: number): Result<ProviderWindow, LimitFailure> {
  const row = asRow(input);
  const label = ownField(row, "window");
  if (typeof label !== "string" || label.length > MAX_LABEL) return err("shape");
  const window = label === "weekly" ? "week" : label;
  if (window !== "five_hour" && window !== "week") return err("shape");
  const fraction = ownField(row, "remaining_fraction");
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return err("bad_percent");
  const point = checkWindowPoint(window, {
    unit: "percent", pct: PERCENT_MAX * (1 - fraction), resets_at: resetMs(ownField(row, "reset_time")),
  }, at);
  return point.ok ? ok({ ...point.value, pool, window, at }) : point;
}

function isSignInPrompt(text: unknown): boolean {
  return typeof text === "string" && text.length <= MAX_LABEL && text.trim() === SIGN_IN_PROMPT;
}

// The runner caps stdout. Project only fixed ids and numbers from its reply.
function parseUsage(text: string, at: number): Result<ProviderReading, LimitFailure> {
  if (isSignInPrompt(text)) return err("auth");
  const json = parseJson(text);
  const root = json.ok ? asRow(json.value) : null;
  const status = ownField(root, "status");
  const turns = ownField(root, "num_turns");
  const tokens = asRow(ownField(root, "usage"));
  if ((turns !== undefined && turns !== 0) || (tokens !== null && Object.values(tokens).some((count) => count !== 0))) {
    return err("shape");
  }
  if (status === "NOT_SIGNED_IN" || isSignInPrompt(ownField(root, "response"))) return err("auth");
  if (status !== "SUCCESS" || turns !== 0 || !TOKEN_FIELDS.every((key) => ownField(tokens, key) === 0)) return err("shape");
  const command = asRow(ownField(root, "command"));
  if (ownField(command, "name") !== "usage") return err("shape");
  const groups: unknown = ownField(asRow(ownField(command, "data")), "groups");
  if (!Array.isArray(groups) || groups.length > MAX_PROVIDER_WINDOWS) return err("shape");
  const windows: ProviderWindow[] = [];
  for (const input of groups) {
    const row = asRow(input);
    const name = ownField(row, "name");
    const buckets = ownField(row, "buckets");
    if (typeof name !== "string" || !Array.isArray(buckets) || buckets.length > MAX_PROVIDER_WINDOWS - windows.length) return err("shape");
    const pool = poolOf(name);
    for (const bucket of buckets) {
      const point = parseBucket(bucket, pool, at);
      if (!point.ok) return point;
      if (windows.some((entry) => entry.pool === pool && entry.window === point.value.window)) return err("shape");
      windows.push(point.value);
    }
  }
  return windows.length === 0 ? err("shape") : ok({ plan: "other", windows });
}

const VERSION_CACHE = "agy-version.json";
const CACHE_BYTES = 66; // A 64-digit digest in JSON quotes.
const CACHE_MODE = 0o600;
const MIN_VERSION = [1, 5, 22] as const;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function supportsUsage(text: string): boolean {
  const end = text.indexOf("\n");
  const first = end === -1 ? text : text.slice(0, end);
  let version: RegExpMatchArray | undefined;
  for (const token of first.split(/\s+/)) {
    const match = token.match(SEMVER);
    if (match === null || match[4]?.split(".").some((part) => /^0\d+$/.test(part))) continue;
    if (version !== undefined) return false;
    version = match;
  }
  if (version === undefined) return false;
  for (const [i, floor] of MIN_VERSION.entries()) {
    const number = Number(version[i + 1]);
    if (number !== floor) return number > floor;
  }
  return version[4] === undefined;
}

function mayContinue(ctx: FetchCtx): boolean {
  return !ctx.signal.aborted && ctx.mayContinue();
}

function stopped(ctx: FetchCtx): Result<never, "timeout" | "off"> {
  return err(ctx.signal.aborted ? "timeout" : "off");
}

function resolveBinary(ctx: FetchCtx): Result<ResolvedAgy, LimitFailure> {
  if (!mayContinue(ctx)) return stopped(ctx);
  const bin = resolveAgy(ctx.env, { mayContinue: () => mayContinue(ctx) });
  if (!bin.ok) return bin.error === "aborted" ? stopped(ctx) : err(bin.error);
  return bin;
}

function runOptions(ctx: FetchCtx) {
  return { cwd: ctx.dataDir, env: ctx.env, signal: ctx.signal, mayStart: () => mayContinue(ctx) };
}

async function checkVersion(bin: ResolvedAgy, ctx: FetchCtx): Promise<Result<null, LimitFailure>> {
  if (!mayContinue(ctx)) return stopped(ctx);
  if (!isAbsolute(ctx.dataDir)) return err("error");
  const path = join(ctx.dataDir, VERSION_CACHE);
  const deps = defaultDeps();
  if (!mayContinue(ctx)) return stopped(ctx);
  const saved = readOwnFile(path, CACHE_BYTES, deps, CACHE_MODE);
  if (!saved.ok && saved.error !== "missing") return saved;
  const digest = JSON.stringify(bin.binKey);
  if (saved.ok && saved.value === digest) return ok(null);

  const version = await runAgy(bin, AGY_VERSION_ARGS, runOptions(ctx));
  if ((!version.ok && version.error === "aborted") || !mayContinue(ctx)) return stopped(ctx);
  if (!version.ok || !supportsUsage(version.value)) return err("old");
  if (!mayContinue(ctx)) return stopped(ctx);
  const wrote = writeOwnFile(path, digest, deps);
  if (!wrote.ok) return err(wrote.error.code === "unsafe_file" ? "unsafe" : "error");
  return wrote;
}

function usageFailure(error: AgyRunError, ctx: FetchCtx): Result<never, LimitFailure> {
  switch (error) {
    case "aborted": return stopped(ctx);
    case "output_limit": return err("too_large");
    case "missing":
    case "timeout":
    case "error": return err(error);
    default: error satisfies never; return err("error");
  }
}

export const geminiAdapter: ProviderAdapter = {
  holdKey(ctx) {
    const bin = resolveBinary(ctx);
    return bin.ok ? ok(bin.value.binKey) : bin;
  },
  async readLimits(ctx) {
    const bin = resolveBinary(ctx);
    if (!bin.ok) return bin;
    const version = await checkVersion(bin.value, ctx);
    if (!version.ok) return version;
    if (!mayContinue(ctx)) return stopped(ctx);
    const usage = await runAgy(bin.value, AGY_USAGE_ARGS, runOptions(ctx));
    if (!usage.ok) return usageFailure(usage.error, ctx);
    if (!mayContinue(ctx)) return stopped(ctx);
    return parseUsage(usage.value, ctx.nowMs);
  },
};
