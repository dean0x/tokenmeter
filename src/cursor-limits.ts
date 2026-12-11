import { isUtf8 } from "node:buffer";
import { PERCENT_MAX, asRow, checkWindowPoint, epochMs, err, ok, ownField, parseJson, type Result } from "./core.ts";
import { httpsPostConnectJson, type Destination, type HttpsRequest } from "./https.ts";
import type { FetchCtx, LimitFailure, ProviderAdapter, ProviderReading, ProviderWindow } from "./limits-store.ts";
import { readCursorKeychain, type KeychainReadError } from "./spawn.ts";

const DESTINATIONS = {
  usage: { host: "api2.cursor.sh", path: "/aiserver.v1.DashboardService/GetCurrentPeriodUsage" },
  plan: { host: "api2.cursor.sh", path: "/aiserver.v1.DashboardService/GetPlanInfo" },
  hard: { host: "api2.cursor.sh", path: "/aiserver.v1.DashboardService/GetHardLimit" },
} as const satisfies Readonly<Record<"usage" | "plan" | "hard", Destination>>;

const TOKEN_CAP = 8 * 1024;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const EXPIRY_MARGIN_S = 300;
const INT64_TEXT = /^\d{1,16}$/;
const UNLIMITED = 2_147_483_647;
const CENTS_CAP = 1e9;

interface CursorDeps {
  readonly keychain?: (options: Parameters<typeof readCursorKeychain>[0]) => ReturnType<typeof readCursorKeychain>;
  readonly transport?: HttpsRequest;
  readonly platform?: NodeJS.Platform;
}

interface Usage {
  readonly includedPct: number | null;
  readonly billingCycleEnd: number;
  readonly teamPool: boolean;
  readonly individualLimit: number;
  readonly individualUsed: number;
}

interface PlanInfo {
  readonly includedPeriod: "week" | "month" | null;
  readonly includedUsageResetsAt: number;
  readonly billingCycleEnd: number;
}

function mayContinue(ctx: FetchCtx): boolean {
  return !ctx.signal.aborted && ctx.mayContinue() && !ctx.signal.aborted;
}

function stopCode(ctx: FetchCtx): "timeout" | "off" {
  return ctx.signal.aborted ? "timeout" : "off";
}

function keychainFailure(error: KeychainReadError, ctx: FetchCtx): Result<never, LimitFailure> {
  switch (error) {
    case "denied":
    case "timeout": return err("auth");
    case "output_limit": return err("bad_token");
    case "aborted": return err(stopCode(ctx));
    case "unsupported":
    case "unsafe":
    case "missing":
    case "error": return err(error);
    default: error satisfies never; return err("error");
  }
}

function checkToken(token: string, nowMs: number): Result<string, LimitFailure> {
  if (token.length > TOKEN_CAP || !JWT.test(token)) return err("bad_token");
  const payload = token.slice(token.indexOf(".") + 1, token.lastIndexOf("."));
  const bytes = Buffer.from(payload, "base64url");
  if (bytes.toString("base64url") !== payload || !isUtf8(bytes)) return err("bad_token");
  const json = parseJson(bytes.toString("utf8"));
  const exp = json.ok ? ownField(asRow(json.value), "exp") : undefined;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= 0) return err("bad_token");
  return exp - nowMs / 1_000 < EXPIRY_MARGIN_S ? err("expired") : ok(token);
}

function int64(value: unknown): number | null {
  if (value === undefined) return 0;
  const number = typeof value === "string" && INT64_TEXT.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) ? number : null;
}

function amount(value: unknown): number | null {
  const number = int64(value);
  return number !== null && number >= 0 ? number : null;
}

function decodeUsage(input: unknown): Result<Usage, LimitFailure> {
  const row = asRow(input);
  if (row === null) return err("shape");
  const planUsage = ownField(row, "planUsage");
  if (planUsage === undefined) return err("unsupported");
  const plan = asRow(planUsage);
  if (plan === null) return err("shape");
  const spendUsage = ownField(row, "spendLimitUsage");
  const spend = asRow(spendUsage);
  if (spendUsage !== undefined && spend === null) return err("shape");

  const billingCycleEnd = int64(ownField(row, "billingCycleEnd"));
  const includedSpend = amount(ownField(plan, "includedSpend"));
  const limit = amount(ownField(plan, "limit"));
  const pooledLimit = amount(ownField(spend, "pooledLimit"));
  const individualLimit = amount(ownField(spend, "individualLimit"));
  const individualUsed = amount(ownField(spend, "individualUsed"));
  if (billingCycleEnd === null || includedSpend === null || limit === null || pooledLimit === null
      || individualLimit === null || individualUsed === null) return err("shape");

  const given = ownField(plan, "totalPercentUsed");
  let includedPct: number | null = null;
  if (given !== undefined) {
    if (typeof given !== "number" || !Number.isFinite(given) || given < 0) return err("bad_percent");
    includedPct = Math.min(given, PERCENT_MAX);
  } else if (limit > 0) {
    includedPct = Math.min(includedSpend / limit * PERCENT_MAX, PERCENT_MAX);
  }
  return ok({
    billingCycleEnd, includedPct, individualLimit, individualUsed,
    teamPool: ownField(spend, "limitType") === "team" && pooledLimit > 0,
  });
}

function includedPeriod(value: unknown): PlanInfo["includedPeriod"] {
  switch (value) {
    case undefined:
    case 0:
    case "UNSPECIFIED":
    case "INCLUDED_USAGE_PERIOD_UNSPECIFIED":
    case 1:
    case "MONTHLY":
    case "INCLUDED_USAGE_PERIOD_MONTHLY": return "month";
    case 2:
    case "WEEKLY":
    case "INCLUDED_USAGE_PERIOD_WEEKLY": return "week";
    default: return null;
  }
}

function decodePlanInfo(input: unknown): Result<PlanInfo, "shape"> {
  const plan = asRow(ownField(asRow(input), "planInfo"));
  if (plan === null) return err("shape");
  const billingCycleEnd = int64(ownField(plan, "billingCycleEnd"));
  const includedUsageResetsAt = int64(ownField(plan, "includedUsageResetsAt"));
  if (billingCycleEnd === null || includedUsageResetsAt === null) return err("shape");
  return ok({ billingCycleEnd, includedUsageResetsAt, includedPeriod: includedPeriod(ownField(plan, "includedUsagePeriod")) });
}

function decodeHardLimit(input: unknown): Result<number, "shape"> {
  const row = asRow(input);
  if (row === null) return err("shape");
  const limit = amount(ownField(row, "hardLimit"));
  if (limit === null) return err("shape");
  return ok(ownField(row, "noUsageBasedAllowed") === true || limit >= UNLIMITED ? 0 : limit * 100);
}

function toReading(usage: Usage, plan: PlanInfo, fallbackCents: number, at: number): Result<ProviderReading, LimitFailure> {
  const monthReset = epochMs(usage.billingCycleEnd > 0 ? usage.billingCycleEnd : plan.billingCycleEnd);
  const windows: ProviderWindow[] = [];
  const window = plan.includedPeriod;
  if (window !== null && usage.includedPct !== null) {
    const resets_at = window === "week" ? epochMs(plan.includedUsageResetsAt) : monthReset;
    const point = checkWindowPoint(window, { unit: "percent", pct: usage.includedPct, resets_at }, at);
    if (!point.ok) return point;
    windows.push({ ...point.value, pool: "included", window, at });
  }
  const limit = usage.individualLimit > 0 ? usage.individualLimit : fallbackCents;
  if (!usage.teamPool && limit > 0 && limit <= CENTS_CAP && usage.individualUsed <= CENTS_CAP) {
    const point = checkWindowPoint("month", {
      unit: "usd", used_cents: usage.individualUsed, limit_cents: limit, resets_at: monthReset,
    }, at);
    if (!point.ok) return point;
    windows.push({ ...point.value, pool: "spend", window: "month", at });
  }
  return windows.length === 0 ? err("unsupported") : ok({ plan: "other", windows });
}

export function createCursorAdapter({ keychain = readCursorKeychain, transport, platform = process.platform }: CursorDeps = {}): ProviderAdapter {
  return {
    holdKey: () => err("error"),
    async readLimits(ctx) {
      // Once a check stops an attempt, a later switch change cannot resume it.
      let allowed = true;
      const mayStart = () => (allowed &&= mayContinue(ctx));
      if (!mayStart()) return err(stopCode(ctx));
      if (platform !== "darwin") return err("unsupported");
      if (!mayStart()) return err(stopCode(ctx));
      const read = await keychain({ homeDir: ctx.homeDir, signal: ctx.signal, mayStart });
      if (!mayStart()) return err(stopCode(ctx));
      if (!read.ok) return keychainFailure(read.error, ctx);
      const token = checkToken(read.value, ctx.nowMs);
      if (!token.ok) return token;

      const auth = `Bearer ${token.value}`;
      const request = { signal: ctx.signal, mayContinue: mayStart, ...(transport === undefined ? {} : { transport }) };
      const [usageReply, planReply, hardReply] = await Promise.all([
        httpsPostConnectJson(DESTINATIONS.usage, auth, request),
        httpsPostConnectJson(DESTINATIONS.plan, auth, request),
        httpsPostConnectJson(DESTINATIONS.hard, auth, request),
      ]);
      if (!mayStart()) return err(stopCode(ctx));
      if (!usageReply.ok) return usageReply;
      if (!planReply.ok) return err("error");
      const usage = decodeUsage(usageReply.value);
      if (!usage.ok) return usage;
      const plan = decodePlanInfo(planReply.value);
      if (!plan.ok) return plan;
      const hard = hardReply.ok ? decodeHardLimit(hardReply.value) : ok(0);
      if (!hard.ok) return hard;
      return toReading(usage.value, plan.value, hard.value, ctx.nowMs);
    },
  };
}

export const cursorAdapter = createCursorAdapter();
