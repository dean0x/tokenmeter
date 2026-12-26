import { PROVIDERS_REGISTRY, err, ok, refreshableIds, type RefreshableId, type Result } from "./core.ts";
import type { FsDeps } from "./fsafe.ts";
import { enabledLimitIds, limitAttemptDue, limitEnabled } from "./gate.ts";
import {
  readLimitsState, writeLimitsState, writeProviderLimits, type FetchCtx, type LimitAttempt, type LimitFailure,
  type LimitOutcome, type LimitsStoreFailure, type ProviderAdapter, type ProviderReading,
} from "./limits-store.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HOLD_CHECK_MS = 30 * MINUTE;

type Backoff = { readonly ms: number; readonly hold?: true };
const FLOOR = { ms: 5 * MINUTE } as const;
const RETRY = { ms: 15 * MINUTE } as const;
const WAIT_HOUR = { ms: HOUR } as const;
const WAIT_DAY = { ms: DAY } as const;
const WAIT_SIX_HOURS = { ms: 6 * HOUR } as const;
const HOLD_SIX_HOURS = { ...WAIT_SIX_HOURS, hold: true } as const;
const HOLD_DAY = { ms: DAY, hold: true } as const;

type ProviderKind = "agy" | "https" | "cursor" | "grok";
const POLICIES: Readonly<Record<ProviderKind, {
  readonly timeoutMs: number;
  readonly backoff: Readonly<Record<LimitOutcome, Backoff>>;
}>> = {
  agy: { timeoutMs: 6_000, backoff: {
    ok: FLOOR, off: FLOOR, timeout: RETRY, error: RETRY, missing: WAIT_HOUR, rate: WAIT_HOUR,
    auth: { ms: 6 * HOUR }, shape: HOLD_DAY, old: HOLD_DAY, bad_percent: HOLD_DAY, bad_reset: HOLD_DAY,
    unsafe: RETRY, too_large: RETRY, bad_token: RETRY, expired: RETRY, moved: RETRY,
    unsupported: RETRY, zero_limit: RETRY, stale: RETRY,
  } },
  https: { timeoutMs: 5_000, backoff: {
    ok: FLOOR, off: FLOOR, timeout: RETRY, error: RETRY, rate: WAIT_HOUR, missing: WAIT_HOUR, zero_limit: WAIT_HOUR,
    auth: HOLD_SIX_HOURS, expired: HOLD_SIX_HOURS, unsafe: HOLD_DAY, too_large: HOLD_DAY, bad_token: HOLD_DAY,
    shape: WAIT_DAY, moved: WAIT_DAY, bad_percent: WAIT_DAY, bad_reset: WAIT_DAY, unsupported: WAIT_DAY,
    old: RETRY, stale: RETRY,
  } },
  cursor: { timeoutMs: 9_000, backoff: {
    ok: FLOOR, off: FLOOR, timeout: RETRY, error: WAIT_HOUR, missing: WAIT_HOUR, rate: WAIT_HOUR, expired: WAIT_HOUR,
    auth: WAIT_SIX_HOURS, bad_token: WAIT_SIX_HOURS, shape: WAIT_DAY, unsupported: WAIT_DAY, unsafe: WAIT_DAY,
    too_large: WAIT_DAY, moved: WAIT_DAY, bad_percent: WAIT_DAY, bad_reset: WAIT_DAY,
    old: RETRY, stale: RETRY, zero_limit: WAIT_HOUR,
  } },
  grok: { timeoutMs: 15_000, backoff: {
    ok: WAIT_HOUR, off: WAIT_HOUR, timeout: WAIT_HOUR, error: WAIT_HOUR, missing: WAIT_HOUR, rate: WAIT_HOUR,
    auth: WAIT_HOUR, shape: HOLD_DAY, old: HOLD_DAY, bad_percent: HOLD_DAY, bad_reset: WAIT_HOUR, unsupported: WAIT_DAY,
    unsafe: WAIT_HOUR, too_large: WAIT_HOUR, bad_token: WAIT_HOUR, expired: WAIT_HOUR, moved: WAIT_HOUR,
    zero_limit: WAIT_HOUR, stale: WAIT_HOUR,
  } },
};

function providerKind(id: RefreshableId): ProviderKind | null {
  switch (id) {
    case "cursor": return "cursor";
    case "gemini": return "agy";
    case "kimi": return "https";
    case "grok": return "grok";
    default: id satisfies never; return null;
  }
}

type Attempts = Partial<Record<RefreshableId, LimitAttempt>>;
export type ProviderAdapters = Readonly<Record<RefreshableId, ProviderAdapter>>;

interface Pass {
  readonly dataDir: string;
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly timeLeft: () => number;
  readonly adapters: ProviderAdapters;
  readonly deps: FsDeps;
}

interface Step {
  readonly id: RefreshableId;
  readonly kind: ProviderKind;
}

type Due = (Step & { readonly action: "read"; readonly key?: string }) |
  (Step & { readonly action: "update"; readonly attempt: LimitAttempt });
type ReadStep = Extract<Due, { readonly action: "read" }>;
type Reading = Result<ProviderReading, LimitFailure>;
type StepResult = { readonly reading: Reading; readonly key?: string };

function reservation(id: RefreshableId, now: number): LimitAttempt {
  return { attempt_at: now, outcome: "error", next_at: now + PROVIDERS_REGISTRY[id].limits.intervalMs };
}

function canFit(pass: Pass, step: Step): boolean {
  return pass.timeLeft() >= POLICIES[step.kind].timeoutMs;
}

function refusal(pass: Pass, id: RefreshableId): "off" | "timeout" | null {
  if (!limitEnabled(pass.dataDir, id, pass.deps)) return "off";
  return pass.timeLeft() > 0 ? null : "timeout";
}

function context(pass: Pass, step: Step, now: number): FetchCtx {
  const signal = AbortSignal.any([pass.signal, AbortSignal.timeout(POLICIES[step.kind].timeoutMs)]);
  return {
    dataDir: pass.dataDir, homeDir: pass.homeDir, env: pass.env, nowMs: now, signal,
    mayContinue: () => refusal(pass, step.id) === null && !signal.aborted,
  };
}

async function checkKey(pass: Pass, step: Step, ctx: FetchCtx): Promise<string | undefined> {
  if (!ctx.mayContinue()) return undefined;
  try {
    const key = await pass.adapters[step.id].holdKey(ctx);
    return key.ok && ctx.mayContinue() ? key.value : undefined;
  } catch {
    return undefined;
  }
}

async function planStep(pass: Pass, id: RefreshableId, prior: LimitAttempt | undefined, now: number): Promise<Due | null> {
  if (!limitAttemptDue(prior, now) || refusal(pass, id) !== null) return null;
  const kind = providerKind(id);
  if (kind === null) return null;
  const step: ReadStep = { id, kind, action: "read" };
  if (!canFit(pass, step)) return null;
  if (prior?.hold_until === undefined) return step;
  const backoff = POLICIES[kind].backoff[prior.outcome];
  const until = Math.min(prior.hold_until, prior.attempt_at + backoff.ms);
  if (!backoff.hold || now >= until) return step;

  const key = await checkKey(pass, step, context(pass, step, now));
  const stopped = refusal(pass, id);
  if (stopped === "timeout") return null;
  if (stopped === "off") {
    return { id, kind, action: "update", attempt: { attempt_at: prior.attempt_at, next_at: prior.next_at, outcome: "off" } };
  }
  if (key !== undefined && key !== prior.key) return { ...step, key };
  return { id, kind, action: "update", attempt: { ...prior, next_at: Math.min(until, pass.deps.nowMs() + HOLD_CHECK_MS) } };
}

async function runStep(pass: Pass, step: ReadStep, now: number): Promise<StepResult | null> {
  const stopped = refusal(pass, step.id);
  if (stopped === "timeout") return null;
  if (stopped === "off") return { reading: err("off") };
  const ctx = context(pass, step, now);
  if (!ctx.mayContinue()) {
    return refusal(pass, step.id) === "off" ? { reading: err("off") } : null;
  }
  try {
    let attemptKey = step.key;
    const reading = await pass.adapters[step.id].readLimits(ctx, (key) => { attemptKey = key; });
    if (ctx.signal.aborted) return { reading: err("timeout") };
    if (reading.ok || !POLICIES[step.kind].backoff[reading.error].hold) return { reading };
    const key = attemptKey ?? await checkKey(pass, step, ctx);
    return key === undefined ? { reading } : { reading, key };
  } catch {
    return { reading: err("error") };
  }
}

function finishedAttempt(step: Step, at: number, outcome: LimitOutcome, key?: string): LimitAttempt {
  const floor = PROVIDERS_REGISTRY[step.id].limits.intervalMs;
  const backoff = POLICIES[step.kind].backoff[outcome];
  const until = at + Math.max(floor, backoff.ms);
  if (!backoff.hold) return { attempt_at: at, outcome, next_at: until };
  return { attempt_at: at, outcome, next_at: Math.min(until, at + Math.max(floor, HOLD_CHECK_MS)),
    hold_until: until, ...(key === undefined ? {} : { key }) };
}

function goodOutcome(saved: ReturnType<typeof writeProviderLimits>, id: RefreshableId): LimitOutcome {
  if (!saved.ok) return saved.error === "too_large" ? "too_large" : "error";
  const outcome = saved.value[id];
  return outcome === undefined || outcome === "unsafe" ? "error" : outcome;
}

// No await here, so the writes of two providers can not interleave.
function judgeStep(pass: Pass, step: ReadStep, at: number, { reading, key }: StepResult): LimitAttempt {
  const stopped = refusal(pass, step.id);
  if (stopped === "timeout") return reservation(step.id, at);
  if (stopped === null && reading.ok) {
    const good = { [step.id]: { ...reading.value, good_at: at } };
    const saved = writeProviderLimits(pass.dataDir, good, pass.deps, (id) => refusal(pass, id));
    return finishedAttempt(step, at, goodOutcome(saved, step.id));
  }
  return finishedAttempt(step, at, stopped ?? (reading.ok ? "error" : reading.error), key);
}

// Each provider is saved when it finishes, so a slow one does not delay or change the others.
async function runReserved(
  pass: Pass, steps: readonly ReadStep[], at: number, prior: Attempts, reserved: Attempts,
): Promise<Result<null, LimitsStoreFailure>> {
  const attempts = { ...prior, ...reserved };
  const save = (step: ReadStep, result: StepResult | null) => {
    // With no result the read never ran, so the provider does not wait for it.
    const before = prior[step.id];
    if (result !== null) attempts[step.id] = judgeStep(pass, step, at, result);
    else if (before !== undefined) attempts[step.id] = before;
    else delete attempts[step.id];
    return writeLimitsState(pass.dataDir, attempts, pass.deps);
  };
  // No callback rejects. An early end would release the refresh lock while others still write.
  const saved = await Promise.all(steps.map(async (step) => {
    try {
      return save(step, await runStep(pass, step, at));
    } catch {
      return err("error" as const);
    }
  }));
  return saved.find((result) => !result.ok) ?? ok(null);
}

// Call only under refresh.lock. This branch owns the attempt map and the good writes.
export async function refreshLimits(pass: Pass): Promise<Result<null, LimitsStoreFailure>> {
  if (pass.timeLeft() <= 0) return ok(null);
  const enabled = enabledLimitIds(pass.dataDir, pass.deps);
  if (enabled.length === 0) return ok(null);
  const before = readLimitsState(pass.dataDir, pass.deps);
  const now = pass.deps.nowMs();
  if (!before.ok) {
    const repaired: Attempts = {};
    for (const id of refreshableIds) repaired[id] = reservation(id, now);
    return writeLimitsState(pass.dataDir, repaired, pass.deps);
  }
  const planned = await Promise.all(enabled.map((id) => planStep(pass, id, before.value[id], now)));
  const prior = { ...before.value };
  const reserved: Attempts = {};
  const steps: ReadStep[] = [];
  let updated = false;
  const at = pass.deps.nowMs();
  for (const due of planned) {
    if (due === null || pass.timeLeft() <= 0) continue;
    if (due.action === "update") {
      prior[due.id] = due.attempt;
      updated = true;
    } else if (canFit(pass, due) && limitEnabled(pass.dataDir, due.id, pass.deps)) {
      reserved[due.id] = reservation(due.id, at);
      steps.push(due);
    }
  }
  if (steps.length === 0) return updated ? writeLimitsState(pass.dataDir, prior, pass.deps) : ok(null);
  const saved = writeLimitsState(pass.dataDir, { ...prior, ...reserved }, pass.deps);
  return saved.ok ? runReserved(pass, steps, at, prior, reserved) : saved;
}
