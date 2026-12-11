// A combined pool adds the weighted use of one limit window per provider.
// Bad settings fall back to separate mode. Only fixed codes reach the output.

import type { SwitchSetting } from "./config.ts";
import { type LimitId, type RefreshableId, type TranscriptId, PROVIDERS_REGISTRY, isTranscriptId, limitIds } from "./core.ts";
import { type LimitFailure, judgeProvider } from "./limits-store.ts";

export type PoolReason = "pool_mode_bad" | "pool_weights_missing" | "pool_weights_bad";

export type PoolWeights = Readonly<Partial<Record<LimitId, number>>>;

export type PoolConfig =
  | { readonly mode: "separate"; readonly reason: PoolReason | null }
  | { readonly mode: "combined"; readonly weights: PoolWeights };

export const SEPARATE_POOL: PoolConfig = { mode: "separate", reason: null };

const MODE_VARIABLE = "TOKENMETER_POOL";
const WEIGHTS_VARIABLE = "TOKENMETER_POOL_WEIGHTS";
const MIN_WEIGHT_ENTRIES = 2;
// Keep the 100 character cap for two entries. Add the same space per extra entry.
const CHARS_PER_ENTRY = 50;
const poolWeightIds = limitIds.filter((id) => PROVIDERS_REGISTRY[id].estimateBasis !== "none");
const MAX_WEIGHTS_CHARS = poolWeightIds.length * CHARS_PER_ENTRY;
const DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

function separateWith(reason: PoolReason): PoolConfig {
  return { mode: "separate", reason };
}

// A plain decimal number above 0 and up to 1. No sign, no exponent, no hex.
function parseWeight(text: string): number | null {
  if (!DECIMAL.test(text)) return null;
  const weight = Number(text);
  return weight > 0 && weight <= 1 ? weight : null;
}

function parseWeights(text: string): PoolWeights | null {
  if (text.length > MAX_WEIGHTS_CHARS) return null;
  const entries = text.split(",");
  if (entries.length < MIN_WEIGHT_ENTRIES || entries.length > poolWeightIds.length || text.length > entries.length * CHARS_PER_ENTRY) return null;
  const found = new Map<LimitId, number>();
  for (const entry of entries) {
    const [name, value, extra] = entry.split("=", 3);
    if (name === undefined || value === undefined || extra !== undefined) return null;
    const key = name.trim();
    const id = poolWeightIds.find((candidate) => candidate === key);
    const weight = parseWeight(value.trim());
    if (id === undefined || weight === null || found.has(id)) return null;
    found.set(id, weight);
  }
  return Object.fromEntries(poolWeightIds.flatMap((id) => {
    const weight = found.get(id);
    return weight === undefined ? [] : [[id, weight] as const];
  }));
}

export function poolFromEnv(env: Readonly<Record<string, string | undefined>>): PoolConfig {
  const mode = (env[MODE_VARIABLE] ?? "").trim().toLowerCase();
  if (mode === "" || mode === "separate") return SEPARATE_POOL;
  if (mode !== "combined") return separateWith("pool_mode_bad");
  const text = (env[WEIGHTS_VARIABLE] ?? "").trim();
  if (text === "") return separateWith("pool_weights_missing");
  const weights = parseWeights(text);
  return weights === null ? separateWith("pool_weights_bad") : { mode: "combined", weights };
}

export interface PoolProviderInput {
  readonly state: Parameters<typeof judgeProvider>[0];
  readonly good: Parameters<typeof judgeProvider>[1];
  readonly switches: Readonly<Partial<Record<string, SwitchSetting>>>;
}

type ExclusionReason = LimitFailure | "reset" | "no_week";
type PoolReading = { readonly pct: number } | { readonly pct: null; readonly reason: ExclusionReason };

export type PoolJson =
  | { readonly mode: "separate" }
  | {
      readonly mode: "combined";
      readonly weights: PoolWeights;
      readonly used_pct: number | null;
      readonly included_weight: number;
      readonly excluded: readonly { readonly id: LimitId; readonly reason: ExclusionReason }[];
      readonly reason?: "no_contributors";
    };

export function providerPoolReading(id: RefreshableId, nowMs: number, input: PoolProviderInput | undefined): PoolReading {
  if (input === undefined) return { pct: null, reason: "missing" };
  const { poolWindow, switchKey } = PROVIDERS_REGISTRY[id].limits;
  const setting = input.switches[switchKey] ?? "off";
  const available = judgeProvider(input.state, input.good, { id, setting }, nowMs);
  const window = available.windows.find((point) => point.pool === poolWindow.pool && point.window === poolWindow.window);
  if (window !== undefined) return window.state === "known" ? { pct: window.pct } : { pct: null, reason: window.reason };
  return { pct: null, reason: available.reason ?? (poolWindow.window === "week" ? "no_week" : "missing") };
}

// A missing legacy row has no veto. A present legacy row with an unknown window does.
export function poolJson(
  pool: PoolConfig, nowMs: number, legacyReading: (id: TranscriptId) => PoolReading | undefined, providers?: PoolProviderInput,
): PoolJson {
  if (pool.mode === "separate") return { mode: "separate" };
  let used = 0;
  let includedWeight = 0;
  let legacyUnknown = false;
  const excluded: { id: LimitId; reason: ExclusionReason }[] = [];
  for (const id of limitIds) {
    const weight = pool.weights[id];
    if (weight === undefined) continue;
    const legacy = isTranscriptId(id);
    const reading = legacy ? legacyReading(id) : providerPoolReading(id, nowMs, providers);
    if (reading === undefined || reading.pct === null) {
      excluded.push({ id, reason: reading?.reason ?? "missing" });
      legacyUnknown ||= legacy && reading !== undefined;
      continue;
    }
    used += weight * reading.pct;
    includedWeight += weight;
  }
  const noContributors = includedWeight === 0;
  return {
    mode: "combined", weights: pool.weights, used_pct: legacyUnknown || noContributors ? null : used,
    included_weight: includedWeight, excluded, ...(noContributors ? { reason: "no_contributors" } : {}),
  };
}
