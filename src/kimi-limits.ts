import type { Stats } from "node:fs";
import { join } from "node:path";
import { PERCENT_MAX, asRow, checkWindowPoint, err, ok, ownField, parseJson, type Result } from "./core.ts";
import { checkCredentialParents, fileKey, metadataKey, readCredentialFile } from "./credfile.ts";
import { defaultDeps, isOwnPrivateFile, lstatEntry, type FsDeps } from "./fsafe.ts";
import { httpsGetJson, type Destination, type HttpsRequest } from "./https.ts";
import type { FetchCtx, LimitFailure, ProviderAdapter, ProviderReading, ProviderWindow } from "./limits-store.ts";

// Kimi CLI 2.6.3: the default and global slots have separate usage hosts.
const SLOTS = [
  { file: "kimi-code.json", host: "api.kimi.com", path: "/coding/v1/usages" },
  { file: "kimi-code-env-0e4f99c69cc27850.json", host: "api.kimi.ai", path: "/coding/v1/usages" },
] as const satisfies readonly (Destination & { readonly file: string })[];
const ACCESS_TOKEN = "access_token";
const CREDENTIAL_CAP = 16 * 1024;
const TOKEN = /^[A-Za-z0-9_.-]+$/;
const MAX_TEXT = 64;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const COUNT = /^\d{1,15}$/;
// Kimi can omit any window, for example the month windows of a blocked pool.
// The last column names the count fields for a zero ratio: `limits[]`, top-level `usage`, or none.
const WINDOWS = [
  ["limit_5h", "main", "five_hour", "limits"],
  ["limit_7d", "main", "week", "usage"],
  ["limit_month_total", "main", "month", null],
  ["limit_month_code", "code", "month", null],
] as const;
// Count windows and ratio windows of one quota period have resets about 1.5 s apart.
const SAME_PERIOD_MS = 5_000;
const MAX_COUNT_WINDOWS = 16;
const FIVE_HOUR_MINUTES = 300;

type ChosenSlot = { readonly filePath: string; readonly dest: Destination };

function mayContinue(ctx: FetchCtx): boolean {
  return !ctx.signal.aborted && ctx.mayContinue();
}

function stopCode(ctx: FetchCtx): "timeout" | "off" {
  return ctx.signal.aborted ? "timeout" : "off";
}

function recheck(ctx: FetchCtx): "timeout" | "off" | null {
  return mayContinue(ctx) ? null : stopCode(ctx);
}

function chooseSlot(ctx: FetchCtx, captureHoldKey?: (key: string) => void): Result<ChosenSlot & { readonly deps: FsDeps }, LimitFailure> {
  if (!mayContinue(ctx)) return err(stopCode(ctx));
  const deps = defaultDeps();
  const homeDir = ctx.homeDir;
  const dir = join(homeDir, ".kimi-code/credentials");
  // Both slots share the same parents. Check them before either metadata probe.
  if (!mayContinue(ctx)) return err(stopCode(ctx));
  const parents = checkCredentialParents(join(dir, SLOTS[0].file), homeDir, deps, () => recheck(ctx));
  if (!parents.ok) return parents;

  let chosen: (ChosenSlot & { readonly stat: Stats }) | undefined;
  for (const dest of SLOTS) {
    if (!mayContinue(ctx)) return err(stopCode(ctx));
    const filePath = join(dir, dest.file);
    const stat = lstatEntry(filePath);
    if (!stat.ok) {
      if (stat.error.sys === "ENOENT") continue;
      return err("unsafe");
    }
    if (chosen !== undefined) return err("unsupported");
    chosen = { filePath, dest, stat: stat.value };
  }
  if (chosen === undefined) return err("missing");
  const { filePath, dest, stat } = chosen;
  if (!isOwnPrivateFile(stat, deps.uid) || stat.nlink !== 1) return err("unsafe");
  captureHoldKey?.(metadataKey(stat));
  return ok({ filePath, dest, deps });
}

function readToken(filePath: string, ctx: FetchCtx, deps: FsDeps): Result<string, LimitFailure> {
  if (!mayContinue(ctx)) return err(stopCode(ctx));
  const text = readCredentialFile(filePath, ctx.homeDir, CREDENTIAL_CAP, deps, () => recheck(ctx));
  if (!text.ok) return text;
  const json = parseJson(text.value);
  const row = json.ok ? asRow(json.value) : null;
  if (row === null) return err("shape");
  const token = ownField(row, ACCESS_TOKEN);
  if (typeof token !== "string" || token.length < 16 || token.length > 8_192 || !TOKEN.test(token)) return err("bad_token");
  const expires = ownField(row, "expires_at");
  if (typeof expires !== "number" || !Number.isSafeInteger(expires) || expires < 0) return err("shape");
  // Kimi CLI 2.6.3 treats zero as no expiry.
  return expires > 0 && expires <= ctx.nowMs / 1_000 ? err("expired") : ok(token);
}

function resetMs(value: unknown): number | null {
  if (typeof value !== "string" || value.length > MAX_TEXT || !ISO_TIME.test(value)) return null;
  // Date.parse can normalize a date such as February 30. Refuse that change.
  const calendar = value.slice(0, 10);
  const midnight = new Date(`${calendar}T00:00:00Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== calendar) return null;
  return Date.parse(value);
}

function readRatio(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.length <= MAX_TEXT && DECIMAL.test(value)) return Number(value);
  return NaN;
}

function readCount(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  return typeof value === "string" && COUNT.test(value) ? Number(value) : null;
}

// A count window as `{ limit, used?, remaining?, resetTime }`. Gives the used ratio, or null.
function countRatio(input: unknown, resetsAt: number): number | null {
  const row = asRow(input);
  const limit = readCount(ownField(row, "limit"));
  const reset = resetMs(ownField(row, "resetTime"));
  if (limit === null || limit === 0 || reset === null || Math.abs(reset - resetsAt) > SAME_PERIOD_MS) return null;
  const usedField = ownField(row, "used");
  if (usedField !== undefined) {
    const used = readCount(usedField);
    return used === null ? null : used / limit;
  }
  const remaining = readCount(ownField(row, "remaining"));
  return remaining === null || remaining > limit ? null : (limit - remaining) / limit;
}

function fiveHourCounts(input: unknown): unknown {
  const limits = ownField(asRow(input), "limits");
  if (!Array.isArray(limits)) return undefined;
  for (const entry of limits.slice(0, MAX_COUNT_WINDOWS)) {
    const span = asRow(ownField(asRow(entry), "window"));
    if (ownField(span, "duration") === FIVE_HOUR_MINUTES && ownField(span, "timeUnit") === "TIME_UNIT_MINUTE") {
      return ownField(asRow(entry), "detail");
    }
  }
  return undefined;
}

// The international service can send `used_ratio` 0 while its count fields show use.
// Use the counts only for the same quota period.
function zeroRatioFallback(input: unknown, source: "limits" | "usage" | null, resetsAt: number | null): number {
  if (source === null || resetsAt === null) return 0;
  const counts = source === "limits" ? fiveHourCounts(input) : ownField(asRow(input), "usage");
  return countRatio(counts, resetsAt) ?? 0;
}

function parseUsage(input: unknown, at: number): Result<ProviderReading, LimitFailure> {
  const usages = asRow(ownField(asRow(input), "usages"));
  if (usages === null) return err("shape");
  const windows: ProviderWindow[] = [];
  for (const [key, pool, window, counts] of WINDOWS) {
    const raw = ownField(usages, key);
    if (raw === undefined) continue;
    const row = asRow(raw);
    if (row === null) return err("shape");
    const resetsAt = resetMs(ownField(row, "reset_time"));
    const given = readRatio(ownField(row, "used_ratio"));
    if (!Number.isFinite(given) || given < 0) return err("bad_percent");
    const ratio = given === 0 ? zeroRatioFallback(input, counts, resetsAt) : given;
    const point = checkWindowPoint(window, {
      unit: "percent", pct: Math.min(ratio, 1) * PERCENT_MAX, resets_at: resetsAt,
    }, at);
    if (!point.ok) return point;
    windows.push({ ...point.value, pool, window, at });
  }
  return windows.length === 0 ? err("shape") : ok({ plan: "other", windows });
}

export function createKimiAdapter(transport?: HttpsRequest): ProviderAdapter {
  return {
    holdKey(ctx) {
      const slot = chooseSlot(ctx);
      if (!slot.ok) return slot;
      if (!mayContinue(ctx)) return err(stopCode(ctx));
      return fileKey(slot.value.filePath, slot.value.deps);
    },
    async readLimits(ctx, captureHoldKey) {
      const slot = chooseSlot(ctx, captureHoldKey);
      if (!slot.ok) return slot;
      const token = readToken(slot.value.filePath, ctx, slot.value.deps);
      if (!token.ok) return token;
      const reply = await httpsGetJson(slot.value.dest, `Bearer ${token.value}`, {
        signal: ctx.signal, mayContinue: () => mayContinue(ctx), ...(transport === undefined ? {} : { transport }),
      });
      if (!mayContinue(ctx)) return err(stopCode(ctx));
      return reply.ok ? parseUsage(reply.value, ctx.nowMs) : reply;
    },
  };
}

export const kimiAdapter = createKimiAdapter();
