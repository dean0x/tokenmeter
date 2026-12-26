// Use only saved day rows. The task's own token columns never change.
import { DAYS_HORIZON_DAYS, DAYS_MAX_MODELS, EARLIEST_TIME_MS, TOKEN_BUCKETS, familyOf } from "./core.ts";
import { type DayRows, type DayTotals, cutoffDateOf, localDateOf, zeroColumns } from "./days.ts";
import type { Zone } from "./periods.ts";
import type { PriceRoute } from "./prices.ts";
import type { TaskEntry } from "./tasks.ts";

export const TASK_PRICE_ROUTES = ["claude", "codex"] as const satisfies readonly PriceRoute[];

type DayRange = readonly [first: string, last: string];

export function taskDayBounds(zone: Zone, nowMs: number) {
  // Only four-digit local years occur in the saved rows. Clamp an open future
  // end before the date call; the task reader accepts any safe integer end.
  if (!Number.isSafeInteger(nowMs) || nowMs < EARLIEST_TIME_MS || nowMs >= Date.UTC(9999, 11, 30)) return null;
  const cutoff = cutoffDateOf(zone, nowMs);
  const today = localDateOf(zone, nowMs);
  const rangeOf = (entry: TaskEntry): DayRange | null => {
    if (entry.start > nowMs || !TASK_PRICE_ROUTES.some((route) => needsDayMix(entry, route))) return null;
    const last = entry.end >= nowMs ? today : localDateOf(zone, entry.end);
    if (last < cutoff) return null;
    const start = localDateOf(zone, entry.start);
    return [start < cutoff ? cutoff : start, last];
  };
  return { cutoff, today, rangeOf };
}

export function needsDayMix(entry: TaskEntry, route: PriceRoute): boolean {
  return entry.models?.[route] === undefined && TOKEN_BUCKETS.some((bucket) => entry.totals[route][bucket] > 0);
}

type Weights = ReadonlyMap<string, readonly number[]>;

// The unnamed part includes rows lost at the day model cap. For a bad column
// the full route total is unnamed. Check on each day, never after aggregation.
function dayWeights(day: DayTotals, route: PriceRoute): Weights {
  const total = day.routes.get(route);
  if (total === undefined) return new Map();
  const prefix = `${route}|`;
  const rest = [...total];
  const rows = new Map<string, number[]>();
  for (const [key, columns] of day.models) {
    if (!key.startsWith(prefix)) continue;
    const name = familyOf(route, key.slice(prefix.length));
    const combined = rows.get(name) ?? zeroColumns();
    for (const [i, count] of columns.entries()) {
      rest[i] = rest[i]! - count;
      combined[i] = combined[i]! + count;
    }
    rows.set(name, combined);
  }
  const unnamed = rows.get("other") ?? zeroColumns();
  for (const row of rows.values()) {
    for (const [i, left] of rest.entries()) if (left < 0) row[i] = 0;
  }
  for (const [i, left] of rest.entries()) unnamed[i] = left < 0 ? total[i]! : unnamed[i]! + left;
  rows.set("other", unnamed);
  return rows;
}

interface Point {
  readonly date: string;
  readonly counts: readonly bigint[];
}

const ZEROS = TOKEN_BUCKETS.map(() => 0n);

// Find the last point before (or at) a date. A series only holds days on which
// its model ran. This keeps the index proportional to the saved rows.
function prefixAt(points: readonly Point[], date: string, inclusive: boolean): readonly bigint[] {
  let low = 0;
  let high = points.length;
  for (let step = 0; step <= Math.ceil(Math.log2(points.length + 1)) && low < high; step += 1) {
    const mid = Math.floor((low + high) / 2);
    const at = points[mid]!.date;
    if (at < date || (inclusive && at === date)) low = mid + 1;
    else high = mid;
  }
  return points[low - 1]?.counts ?? ZEROS;
}

function routeMix<T>(days: DayRows, dates: readonly string[], route: PriceRoute, prepare: (weights: Weights) => T) {
  const series = new Map<string, Point[]>();
  for (const date of dates) {
    const day = days.get(date);
    if (day === undefined) continue;
    for (const [name, columns] of dayWeights(day, route)) {
      if (!columns.some((count) => count > 0)) continue;
      const points = series.get(name) ?? [];
      const previous = points.at(-1)?.counts ?? ZEROS;
      // Keep the differences exact even if a prior day had a very large count.
      points.push({ date, counts: columns.map((count, i) => previous[i]! + BigInt(count)) });
      series.set(name, points);
    }
  }
  // Reuse exact ranges within this index. Keep at most one day-sized mix per slot.
  const recent = new Map<string, T>();
  let last: { readonly key: string; readonly mix: T } | undefined;
  return ([first, end]: DayRange): T => {
    const key = `${first}|${end}`;
    if (last?.key === key) return last.mix;
    const cached = recent.get(key);
    if (cached !== undefined) return cached;
    const weights = new Map<string, number[]>();
    for (const [name, points] of series) {
      if (points[0]!.date > end || points.at(-1)!.date < first) continue;
      const before = prefixAt(points, first, false);
      const cols = prefixAt(points, end, true).map((sum, i) => Number(sum - before[i]!));
      if (cols.some((count) => count > 0)) weights.set(name, cols);
    }
    const mix = prepare(weights);
    if (recent.size < DAYS_HORIZON_DAYS && weights.size <= DAYS_MAX_MODELS) recent.set(key, mix);
    last = { key, mix };
    return mix;
  };
}

export function taskDayMix<T>(
  days: DayRows, { cutoff, today }: NonNullable<ReturnType<typeof taskDayBounds>>, prepare: (weights: Weights) => T,
) {
  const dates = days.dates().filter((date) => date >= cutoff && date <= today);
  return { claude: routeMix(days, dates, "claude", prepare), codex: routeMix(days, dates, "codex", prepare) };
}
