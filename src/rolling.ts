// Rolling views of the log day rows and the saved provider limits.
import { type CollectState, forecastFrom, projectForecast } from "./analysis.ts";
import type { RootState } from "./collect.ts";
import type { SwitchSetting } from "./config.ts";
import { FIVE_HOUR_MS, PROVIDERS_REGISTRY, ROUTES, type LimitId, type LimitWindow, type RefreshableId, type ViewId, isTranscriptId, providerOf, viewIds } from "./core.ts";
import { type DayRows, type DayTotals, NO_ROUTE_TIMES, type RouteTimes, localDateOf, shiftDate, topModels, zeroColumns } from "./days.ts";
import { type ProviderGood, type ProviderWindow, type StoredProviderWindow, judgeProvider, sameLimitPeriod } from "./limits-store.ts";
import { HOUR_MS, type Zone } from "./periods.ts";
import { costOf } from "./prices.ts";
import type { CodexQuotaReading, LatestQuotas, QuotaReading } from "./quota.ts";
import { type DevinUseJson, type TotalJson, addDay, addDevinPrompts, addInto, datesInHorizon, devinUseJson, familyWeight, newSum, totalJson, totalOf } from "./rollup.ts";
import { type ForecastJson, type QuotaJson, type QuotaPointJson, type QuotaSource, type RootName, type SubscriptionJson, forecastJson, rootName } from "./status.ts";

export const PROVIDER_IDS = viewIds;
export type ProviderId = ViewId;

export { providerOf };

const KNOWN_ROUTES: ReadonlySet<string> = new Set(ROUTES);
const PROXY_PREFIX = "proxy|";
const MODEL_LIMIT = 16;
const NO_COLUMNS: readonly number[] = [];

interface CountedProviderJson extends TotalJson {
  readonly id: Exclude<ProviderId, "devin">;
  readonly cache_hit_rate: number | null;
}

interface DevinProviderJson extends DevinUseJson {
  readonly id: "devin";
  readonly cache_hit_rate: number | null;
  // The sum can be too low.
  readonly uncounted: boolean;
}

type ProviderJson = CountedProviderJson | DevinProviderJson;

interface ModelJson extends TotalJson {
  readonly model: string;
}

interface WindowJson {
  readonly start: string;
  readonly end: string;
  readonly complete: boolean;
  readonly providers: readonly ProviderJson[];
  readonly total: TotalJson;
  readonly models: readonly ModelJson[];
  readonly models_other: { readonly count: number };
}

export interface RollingJson {
  readonly today: string;
  readonly d1: WindowJson;
  readonly d7: WindowJson;
  readonly d30: WindowJson;
}

export interface RollingInput {
  readonly rows: DayRows;
  readonly zone: Zone;
  readonly nowMs: number;
  readonly collect: { readonly state: CollectState };
  // The Devin folder as the last collect found it. Absent: no folder.
  readonly devinRoot?: RootState | undefined;
  // The last collect could not read all of the Devin folder. It is not known which
  // days the rest holds.
  readonly devinUnread?: boolean;
}

function addProxyDay(providers: Map<ProviderId, number[]>, day: DayTotals): void {
  const named = zeroColumns();
  for (const [key, columns] of day.models) {
    if (!key.startsWith(PROXY_PREFIX)) continue;
    const id = providerOf("proxy", key.slice(PROXY_PREFIX.length));
    if (id === "proxy_other") continue;
    const into = providers.get(id) ?? zeroColumns();
    addInto(into, columns);
    providers.set(id, into);
    addInto(named, columns);
  }
  const proxy = day.routes.get("proxy");
  if (proxy === undefined) return;
  // The retained model rows can omit use. Clip each day's remainder before the sum.
  const residual = providers.get("proxy_other") ?? zeroColumns();
  residual.forEach((value, index) => {
    residual[index] = value + Math.max(0, (proxy[index] ?? 0) - (named[index] ?? 0));
  });
  providers.set("proxy_other", residual);
}

// A user without Devin sees no Devin entry.
function hasDevin(rows: DayRows, dates: readonly string[], root: RootState | undefined): boolean {
  return root !== undefined || rows.hasMark("devin") || dates.some((date) => rows.get(date)?.routes.has("devin"));
}

export function rollingOf({ rows, zone, nowMs, collect, devinRoot, devinUnread = false }: RollingInput): RollingJson {
  const { today, dates } = datesInHorizon(rows, zone, nowMs);
  const first = dates[0];
  const cutThrough = rows.cutThrough;
  const { uncountedAt, cacheUnknownAt } = rows.timesOf("devin", nowMs);
  const devinFault = devinRoot === "unsafe" || devinUnread;
  // Grok tokens are not counted, so no window has a Grok entry.
  const devin = hasDevin(rows, dates, devinRoot);
  const ids = PROVIDER_IDS.filter((id) => id !== "grok" && (devin || id !== "devin"));
  function windowOf(days: number): WindowJson {
    const start = shiftDate(today, 1 - days);
    const holds = (at: number | null): boolean => at !== null && localDateOf(zone, at) >= start;
    const sum = newSum();
    const proxy = new Map<ProviderId, number[]>();
    for (const date of dates) {
      if (date < start) continue;
      addDevinPrompts(sum, rows.promptsOn(date));
      const day = rows.get(date);
      if (day === undefined) continue;
      addDay(sum, day, KNOWN_ROUTES);
      addProxyDay(proxy, day);
    }
    const providers = ids.map((id): ProviderJson => {
      const direct = sum.routes.get(id);
      const relay = proxy.get(id);
      const columns = [...(direct ?? relay ?? NO_COLUMNS)];
      if (id === "kimi" && direct !== undefined && relay !== undefined) addInto(columns, relay);
      const counts = totalJson(columns, sum.pricedRoutes.get(id) ?? costOf(id, columns));
      const cache_hit_rate = counts.in === 0 ? null : counts.raw.cache_read / counts.in;
      if (id !== "devin") return { id, ...counts, cache_hit_rate };
      const uncounted = devinFault || holds(uncountedAt);
      return { id, ...devinUseJson(sum, uncounted), cache_hit_rate: holds(cacheUnknownAt) ? null : cache_hit_rate, uncounted };
    });
    const models = topModels(sum.models, familyWeight, MODEL_LIMIT)
      .map(([model, family]) => ({ model, ...totalJson(family.total, familyWeight(model, family)) }));
    return {
      start,
      end: today,
      complete: collect.state === "ok" && first !== undefined && start > first && (cutThrough === null || start > cutThrough),
      providers,
      total: totalOf(sum),
      models,
      models_other: { count: sum.models.size - models.length },
    };
  }
  return { today, d1: windowOf(1), d7: windowOf(7), d30: windowOf(30) };
}

type Subscription = Pick<SubscriptionJson, "id" | "quota" | "forecast">;
type UseJson = Pick<TotalJson, "in" | "out">;
type LimitPointJson = QuotaPointJson & { readonly source: Exclude<QuotaSource, "none"> };
type LegacyWindowJson = LimitPointJson & {
  readonly pool: string;
  readonly window: LimitWindow;
  readonly unit: "percent";
  readonly over: false;
  readonly forecast: ForecastJson | null;
};

type DeltaForecastJson =
  | { readonly forecast: ForecastJson; readonly forecast_reason?: never }
  | { readonly forecast: null; readonly forecast_reason: "few_samples" | "reset_between" | "negative" };
type ProviderWindowJson = ProviderWindow & DeltaForecastJson & { readonly source: "provider" };

type Availability = ReturnType<typeof judgeProvider>;
type ProviderLimitJson = Pick<Availability, "last_good_at"> & {
  readonly id: RefreshableId;
  readonly has_limit: true;
  readonly use_d30: UseJson | null;
  readonly plan: ProviderGood["plan"];
  readonly windows: readonly ProviderWindowJson[];
} & ({ readonly state: "known"; readonly reason: null } | { readonly state: "unknown"; readonly reason: NonNullable<Availability["reason"]> });

// The record has no percent of the limit. No field says that a limit applies now.
interface DevinLimitJson {
  readonly id: "devin";
  readonly has_limit: true;
  readonly state: "unknown";
  readonly reason: "no_percent";
  readonly last_good_at: null;
  readonly windows: readonly [];
  readonly use_d30: Omit<DevinProviderJson, "id" | "raw" | "cache_hit_rate"> | null;
  readonly scope: "subswitch_only";
  readonly root: RootName;
  readonly last_limit: { readonly at: number; readonly retry_at: number | null } | null;
  readonly last_uncounted_at: number | null;
}

export type LimitJson =
  | {
    readonly id: Subscription["id"];
    readonly has_limit: true;
    readonly use_d30: UseJson | null;
    readonly five_hour: LimitPointJson | null;
    readonly seven_day: LimitPointJson | null;
    readonly unknown: QuotaJson["unknown"];
    readonly forecast: { readonly five_hour: ForecastJson | null; readonly seven_day: ForecastJson | null };
    readonly windows: readonly LegacyWindowJson[];
  }
  | ProviderLimitJson
  | DevinLimitJson
  | {
    readonly id: Exclude<ProviderId, LimitId | "devin"> | RefreshableId;
    readonly has_limit: false;
    readonly use_d30: UseJson;
  };

interface ProviderLimitInput {
  readonly state: Parameters<typeof judgeProvider>[0];
  readonly good: Parameters<typeof judgeProvider>[1];
  readonly switches: Readonly<Partial<Record<string, SwitchSetting>>>;
  readonly nowMs: number;
  // The Devin folder as the last collect found it, and the times of its mark.
  readonly devin?: { readonly root: RootState | undefined; readonly times: RouteTimes };
}

function limitPoint(point: QuotaPointJson | null, reading: QuotaReading | CodexQuotaReading): LimitPointJson | null {
  if (point === null || !reading.known) return null;
  return { ...point, source: "src" in reading ? reading.src : "record" };
}

function deltaForecast(point: StoredProviderWindow): DeltaForecastJson {
  const prev = point.prev;
  if (prev === null) return { forecast: null, forecast_reason: point.reset_between ? "reset_between" : "few_samples" };
  if (!sameLimitPeriod(prev, point)) return { forecast: null, forecast_reason: "reset_between" };
  const burn = (point.pct - prev.pct) / ((point.at - prev.at) / HOUR_MS);
  if (burn < 0) return { forecast: null, forecast_reason: "negative" };
  return { forecast: forecastJson(projectForecast({ usedPercent: point.pct, resetsAt: point.resets_at, at: point.at }, burn, "two samples")) };
}

function providerWindow(point: StoredProviderWindow): ProviderWindowJson {
  const { pool, window, pct, resets_at, at } = point;
  const base = { pool, window, pct, resets_at, at, source: "provider", ...deltaForecast(point) } as const;
  return point.unit === "usd"
    ? { ...base, unit: point.unit, over: point.over, used_cents: point.used_cents, limit_cents: point.limit_cents }
    : { ...base, unit: point.unit, over: point.over };
}

function providerLimit(id: RefreshableId, use: UseJson | null, hasUse: boolean, input: ProviderLimitInput): ProviderLimitJson | null {
  const { outcome, last_attempt_at: _attempt, windows, ...availability } = judgeProvider(input.state, input.good, { id, setting: "on" }, input.nowMs);
  // Omit an unused, absent tool unless it has a last-good window.
  if (!hasUse && availability.last_good_at === null && outcome === "missing") return null;
  // Grok has a row only with a current value, so a user without Grok sees nothing.
  if (id === "grok" && availability.state !== "known") return null;
  const saved = input.good.ok ? input.good.value[id] : undefined;
  return {
    id, has_limit: true, use_d30: use, ...availability, plan: saved?.plan ?? "other",
    windows: windows.flatMap((window) => window.state === "known" ? [providerWindow(window)] : []),
  };
}

function devinUse({ id: _id, raw: _raw, cache_hit_rate: _rate, ...use }: DevinProviderJson): DevinLimitJson["use_d30"] {
  return use;
}

// A user without Devin gets no row. With no day rows, only the folder can tell.
function devinLimit(provider: DevinProviderJson | undefined, devin: ProviderLimitInput["devin"]): DevinLimitJson | null {
  const root = devin?.root;
  if (provider === undefined && root === undefined) return null;
  const { uncountedAt, limit } = devin?.times ?? NO_ROUTE_TIMES;
  return {
    id: "devin", has_limit: true, state: "unknown", reason: "no_percent", last_good_at: null, windows: [], use_d30: provider === undefined ? null : devinUse(provider),
    scope: "subswitch_only", root: rootName(root ?? "missing"),
    last_limit: limit === null ? null : { at: limit.at, retry_at: limit.retryAt }, last_uncounted_at: uncountedAt,
  };
}

function hasLimit(id: ProviderId): id is Extract<ProviderId, LimitId> {
  return PROVIDERS_REGISTRY[id].limits !== null;
}

export function limitsOf(
  subscriptions: readonly Subscription[], quotas: LatestQuotas, rolling: RollingJson | null, providers: ProviderLimitInput,
): readonly LimitJson[] {
  const limits: LimitJson[] = [];
  for (const id of PROVIDER_IDS) {
    if (id === "devin") {
      const row = devinLimit(rolling?.d30.providers.find((entry) => entry.id === "devin"), providers.devin);
      if (row !== null) limits.push(row);
      continue;
    }
    const provider = rolling?.d30.providers.filter((entry) => entry.id !== "devin").find((entry) => entry.id === id);
    const use = provider === undefined ? null : { in: provider.in, out: provider.out };
    const hasUse = use !== null && (use.in > 0 || use.out > 0);
    if (!hasLimit(id) || (!isTranscriptId(id) && providers.switches[PROVIDERS_REGISTRY[id].limits.switchKey] !== "on")) {
      if (hasUse) limits.push({ id, has_limit: false, use_d30: use });
      continue;
    }
    if (!isTranscriptId(id)) {
      const row = providerLimit(id, use, hasUse, providers);
      if (row !== null) limits.push(row);
      continue;
    }
    const sub = subscriptions.find((entry) => entry.id === id);
    if (sub === undefined) continue;
    const readings = quotas[id];
    const five = limitPoint(sub.quota.five_hour, readings.five_hour);
    const week = limitPoint(sub.quota.seven_day, readings.week);
    if (!hasUse && five === null && week === null) continue;
    const { source, poolWindow } = PROVIDERS_REGISTRY[id].limits;
    const burn = source === "codex" && readings.five_hour.known ? forecastFrom(readings.five_hour, FIVE_HOUR_MS) : null;
    const forecast = { five_hour: burn === null ? null : forecastJson(burn), seven_day: sub.forecast };
    const windows: LegacyWindowJson[] = [];
    const base = { pool: poolWindow.pool, unit: "percent", over: false } as const;
    if (five !== null) windows.push({ ...five, ...base, window: "five_hour", forecast: forecast.five_hour });
    if (week !== null) windows.push({ ...week, ...base, window: poolWindow.window, forecast: forecast.seven_day });
    limits.push({ id, has_limit: true, use_d30: use, five_hour: five, seven_day: week, unknown: sub.quota.unknown, forecast, windows });
  }
  return limits;
}
