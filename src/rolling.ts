// Rolling views of the log day rows and the overlaid subscription limits.
import { type CollectState, forecastFrom } from "./analysis.ts";
import { FIVE_HOUR_MS, ROUTES } from "./core.ts";
import { type DayRows, type DayTotals, shiftDate, topModels, zeroColumns } from "./days.ts";
import type { Zone } from "./periods.ts";
import type { CodexQuotaReading, LatestQuotas, QuotaReading } from "./quota.ts";
import { type TotalJson, addDay, addInto, datesInHorizon, newSum, totalJson } from "./rollup.ts";
import { type ForecastJson, type QuotaJson, type QuotaPointJson, type QuotaSource, type SubscriptionJson, forecastJson } from "./status.ts";

export const PROVIDER_IDS = ["claude", "codex", "cursor", "gemini", "kimi", "together", "proxy_other"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

type Route = (typeof ROUTES)[number];
const KNOWN_ROUTES: ReadonlySet<string> = new Set(ROUTES);
const PROXY_PREFIX = "proxy|";
const MODEL_LIMIT = 16;
const NO_COLUMNS: readonly number[] = [];

export function providerOf(route: Route, rawModel: string): ProviderId {
  if (route !== "proxy") return route;
  const name = rawModel.toLowerCase();
  if (name.includes("gemini")) return "gemini";
  const hasVendor = name.includes("/");
  if (!hasVendor && (name.startsWith("kimi") || name.startsWith("k3") || name.startsWith("moonshot"))) return "kimi";
  return hasVendor ? "together" : "proxy_other";
}

interface ProviderJson extends TotalJson {
  readonly id: ProviderId;
  readonly cache_hit_rate: number | null;
}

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

export function rollingOf({ rows, zone, nowMs, collect }: RollingInput): RollingJson {
  const { today, dates } = datesInHorizon(rows, zone, nowMs);
  const first = dates[0];
  const cutThrough = rows.cutThrough;
  function windowOf(days: number): WindowJson {
    const start = shiftDate(today, 1 - days);
    const sum = newSum();
    const proxy = new Map<ProviderId, number[]>();
    for (const date of dates) {
      if (date < start) continue;
      const day = rows.get(date);
      if (day === undefined) continue;
      addDay(sum, day, KNOWN_ROUTES);
      addProxyDay(proxy, day);
    }
    const providers = PROVIDER_IDS.map((id) => {
      const counts = totalJson(sum.routes.get(id) ?? proxy.get(id) ?? NO_COLUMNS);
      return { id, ...counts, cache_hit_rate: counts.in === 0 ? null : counts.raw.cache_read / counts.in };
    });
    // Route rows keep the full count even when retained model rows omit use.
    const total = zeroColumns();
    for (const columns of sum.routes.values()) addInto(total, columns);
    const candidates = [...sum.models].map(([name, family]) => [name, family.total] as const);
    const models = topModels(candidates, MODEL_LIMIT).map(([model, columns]) => ({ model, ...totalJson(columns) }));
    return {
      start,
      end: today,
      complete: collect.state === "ok" && first !== undefined && start > first && (cutThrough === null || start > cutThrough),
      providers,
      total: totalJson(total),
      models,
      models_other: { count: candidates.length - models.length },
    };
  }
  return { today, d1: windowOf(1), d7: windowOf(7), d30: windowOf(30) };
}

type Subscription = Pick<SubscriptionJson, "id" | "quota" | "forecast">;
type UseJson = Pick<TotalJson, "in" | "out">;
type LimitWindowJson = QuotaPointJson & { readonly source: Exclude<QuotaSource, "none"> };

export type LimitJson =
  | {
    readonly id: Subscription["id"];
    readonly has_limit: true;
    readonly use_d30: UseJson | null;
    readonly five_hour: LimitWindowJson | null;
    readonly seven_day: LimitWindowJson | null;
    readonly unknown: QuotaJson["unknown"];
    readonly forecast: { readonly five_hour: ForecastJson | null; readonly seven_day: ForecastJson | null };
  }
  | {
    readonly id: Exclude<ProviderId, Subscription["id"]>;
    readonly has_limit: false;
    readonly use_d30: UseJson;
  };

function limitWindow(point: QuotaPointJson | null, reading: QuotaReading | CodexQuotaReading): LimitWindowJson | null {
  if (point === null || !reading.known) return null;
  return { ...point, source: "src" in reading ? reading.src : "record" };
}

export function limitsOf(subscriptions: readonly Subscription[], quotas: LatestQuotas, rolling: RollingJson | null): readonly LimitJson[] {
  const limits: LimitJson[] = [];
  for (const id of PROVIDER_IDS) {
    const provider = rolling?.d30.providers.find((entry) => entry.id === id);
    const use = provider === undefined ? null : { in: provider.in, out: provider.out };
    const hasUse = use !== null && (use.in > 0 || use.out > 0);
    if (id !== "claude" && id !== "codex") {
      if (hasUse) limits.push({ id, has_limit: false, use_d30: use });
      continue;
    }
    const sub = subscriptions.find((entry) => entry.id === id);
    if (sub === undefined) continue;
    const readings = quotas[id];
    const five = limitWindow(sub.quota.five_hour, readings.five_hour);
    const week = limitWindow(sub.quota.seven_day, readings.week);
    if (!hasUse && five === null && week === null) continue;
    const burn = id === "codex" && readings.five_hour.known ? forecastFrom(readings.five_hour, FIVE_HOUR_MS) : null;
    limits.push({
      id,
      has_limit: true,
      use_d30: use,
      five_hour: five,
      seven_day: week,
      unknown: sub.quota.unknown,
      forecast: { five_hour: burn === null ? null : forecastJson(burn), seven_day: sub.forecast },
    });
  }
  return limits;
}
