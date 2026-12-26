import { homedir } from "node:os";
import { readSwitches } from "./config.ts";
import { fitsFiveHour, limitIds, ok, PROVIDERS_REGISTRY, SCHEMA_ID, type LimitId, type LimitWindow } from "./core.ts";
import { dataDirWritable, defaultDeps, existingDataDir, resolveDataDirPath, type FsDeps } from "./fsafe.ts";
import { readRefreshState, refreshGate } from "./gate.ts";
import { judgeProvider, readLimitsState, readProviderLimits, type ProviderGood, type ProviderLimits, type ProviderWindow } from "./limits-store.ts";
import { readCodexLatest, type CodexLatestWindow } from "./quota.ts";
import { resolveCodex, startRefresh } from "./spawn.ts";

const MISSING_MAX_AGE_MS = 600_000;
const WINDOW_MINUTES = { five_hour: 300, week: 10_080, month: null } as const satisfies Readonly<Record<LimitWindow, number | null>>;

function codexData(samples: readonly CodexLatestWindow[], at: number) {
  return {
    at,
    limit_reached: samples.some((sample) => sample.at === at && sample.reached),
    windows: samples.map((sample) => ({
      window_minutes: WINDOW_MINUTES[sample.window],
      pct: sample.usedPercent,
      resets_at: sample.resetsAt,
      at: sample.at,
      source: sample.src,
    })),
  };
}

type HudProviderId = Exclude<LimitId, "claude">;
type HudWindow = ProviderWindow & { readonly window_minutes: number | null };
type Availability = ReturnType<typeof judgeProvider>;
interface HudProvider {
  readonly id: HudProviderId;
  readonly state: Availability["state"];
  readonly reason: Availability["reason"];
  readonly last_good_at: number | null;
  readonly stale_after_s: number;
  readonly plan: ProviderGood["plan"];
  readonly windows: readonly HudWindow[];
}

function hudWindow(point: ProviderWindow): HudWindow {
  const { pool, window, unit, pct, over, resets_at, at } = point;
  const base = { pool, window, window_minutes: WINDOW_MINUTES[window], pct, resets_at, at };
  return unit === "usd"
    ? { ...base, unit, used_cents: point.used_cents, limit_cents: point.limit_cents, over }
    : { ...base, unit, over };
}

function codexProvider(samples: readonly CodexLatestWindow[], at: number | null, now: number): HudProvider {
  const limits = PROVIDERS_REGISTRY.codex.limits;
  const windows = samples.filter((point) => point.resetsAt > now &&
    (point.window !== "five_hour" || fitsFiveHour(point.at, point.resetsAt))).map((point) => hudWindow({
    pool: limits.poolWindow.pool, window: point.window, unit: "percent", pct: point.usedPercent,
    over: false, resets_at: point.resetsAt, at: point.at,
  }));
  const base = { id: "codex", last_good_at: at, stale_after_s: limits.staleAfterMs / 1_000, plan: "other", windows } as const;
  if (windows.length > 0) return { ...base, state: "known", reason: null };
  return { ...base, state: "unknown", reason: at === null ? "missing" : "stale" };
}

function providerRows(
  dataDir: string | null, codex: HudProvider, now: number, deps: FsDeps,
): readonly HudProvider[] {
  const switches = readSwitches(dataDir, deps);
  const state = dataDir === null ? ok({}) : readLimitsState(dataDir, deps);
  const good = dataDir === null ? ok<ProviderLimits>({}) : readProviderLimits(dataDir, deps);
  return limitIds.flatMap((id) => {
    if (id === "claude") return [];
    if (id === "codex") return [codex];
    const limits = PROVIDERS_REGISTRY[id].limits;
    const setting = switches[limits.switchKey] ?? "off";
    const { state: availability, reason, last_good_at, windows } = judgeProvider(state, good, { id, setting }, now);
    // Grok has a row only with a current value, so a user without Grok sees nothing.
    if (id === "grok" && availability !== "known") return [];
    return [{
      id, state: availability, reason, last_good_at, stale_after_s: limits.staleAfterMs / 1_000,
      plan: good.ok ? good.value[id]?.plan ?? "other" : "other",
      windows: windows.flatMap((point) => point.state === "known" ? [hudWindow(point)] : []),
    }];
  });
}

interface HudData {
  readonly hud: 1;
  readonly codex: ReturnType<typeof codexData> | null;
  readonly providers: readonly HudProvider[];
}

export function readHud(
  ownBin: string, launch: typeof startRefresh = startRefresh,
  { env, deps } = { env: process.env, deps: defaultDeps() },
): HudData {
  const path = resolveDataDirPath({ homeDir: homedir(), env, platform: process.platform, flag: null });
  const dir = existingDataDir(path, deps);
  if (!dir.ok && dir.error.code !== "not_found") return { hud: 1, codex: null, providers: [] };
  const dataDir = dir.ok ? dir.value : path;
  const now = deps.nowMs();
  const samples = dir.ok ? readCodexLatest(dataDir, now, deps) : [];
  let at: number | null = null;
  for (const sample of samples) at = Math.max(at ?? 0, sample.at);
  const state = dir.ok ? readRefreshState(dataDir, deps) : ok(null);
  const binKey = () => {
    const bin = resolveCodex(env);
    return bin.ok ? bin.value.binKey : null;
  };
  // Only the refresher can create the data folder.
  if (refreshGate(dataDir, at, state, binKey, deps) && dataDirWritable(dataDir, dir.ok)) {
    launch(ownBin, dataDir, env, dir.ok);
  }
  const codex = at === null || (state.ok && state.value?.codexFound === false && now - at >= MISSING_MAX_AGE_MS)
    ? null : codexData(samples, at);
  const providers = providerRows(dir.ok ? dataDir : null, codexProvider(codex === null ? [] : samples, at, now), now, deps);
  return { hud: 1, codex, providers };
}

export function hudMain(ownBin: string): void {
  const envelope = { schema: SCHEMA_ID, ok: true, data: readHud(ownBin) };
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
}
