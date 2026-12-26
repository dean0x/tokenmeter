import { homedir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_USAGE_VERSION, readAccountFile, usageDue, writeAccountFile, type AccountFile } from "./account-usage.ts";
import { readAppServerLimits } from "./appserver.ts";
import { readCodexTail } from "./codex-tail.ts";
import { readAppServerSetting } from "./config.ts";
import { err, ok, type Result } from "./core.ts";
import { defaultDeps, prepareDataDir, releaseLock, resolveDataDirPath, type FsDeps, type FsError } from "./fsafe.ts";
import {
  acquireRefreshLock, appServerGate, backoffMs, codexRefreshDue, readRefreshState, REFRESH_INTERVAL_MS,
  writeRefreshState, type RefreshOutcome, type RefreshState,
} from "./gate.ts";
import { refreshLimits, type ProviderAdapters } from "./limits-refresh.ts";
import type { LimitsStoreFailure } from "./limits-store.ts";
import { providerAdapters } from "./providers.ts";
import { readCodexLatest, storeAppServerReading, storeCodexQuota } from "./quota.ts";
import { resolveCodex, type ResolvedCodex } from "./spawn.ts";

// The 20 s deadline covers the async work and leaves room for the longest provider budget, 15 s.
// Bounded synchronous reads cannot be preempted.
// A stuck pass delays refreshes for at most LOCK_STALE_MS, by the stale break of refresh.lock.
const DEADLINE_MS = 20_000;

type RefreshError = FsError | LimitsStoreFailure;

interface RefreshOptions {
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly adapters?: Partial<ProviderAdapters>;
  readonly monotonicNow?: (() => number) | undefined;
}

type ActiveOptions = RefreshOptions & { readonly signal: AbortSignal };

function startRecord(prior: RefreshState | null, now: number): RefreshState {
  return {
    nextAppServerAt: 0, outcome: "error", binKey: null, codexFound: false,
    ...prior, lastAttemptAt: now, nextRefreshAt: now + REFRESH_INTERVAL_MS,
  };
}

function recordUsageAttempt(dataDir: string, binKey: string, deps: FsDeps): AccountFile | null {
  const now = deps.nowMs();
  const old = readAccountFile(dataDir, now, deps);
  if (!usageDue(old, binKey, now)) return null;
  const attempt: AccountFile = {
    version: ACCOUNT_USAGE_VERSION, fetched_at: old?.fetched_at ?? null, rows: old?.rows ?? [],
    attempt_at: now, attempt: "error", bin_key: binKey,
  };
  return writeAccountFile(dataDir, attempt, deps).ok ? attempt : null;
}

async function refreshAppServer(
  dataDir: string,
  prior: RefreshState | null,
  current: RefreshState,
  codex: ResolvedCodex | null,
  options: ActiveOptions,
  timeLeft: () => boolean,
  deps: FsDeps,
): Promise<Result<null, FsError>> {
  const binKey = codex?.binKey ?? null;
  const gate = appServerGate(dataDir, prior, binKey, deps);
  if (gate === "off") {
    const nextAppServerAt = Math.min(current.nextAppServerAt, deps.nowMs() + REFRESH_INTERVAL_MS);
    return writeRefreshState(dataDir, { ...current, outcome: "off", nextAppServerAt }, deps);
  }
  if (gate === "backoff" || !timeLeft()) return writeRefreshState(dataDir, current, deps);

  // The record must survive an interruption before or during either child start.
  const attempt: RefreshState = {
    ...current, binKey, outcome: "error", nextAppServerAt: deps.nowMs() + REFRESH_INTERVAL_MS,
  };
  const recorded = writeRefreshState(dataDir, attempt, deps);
  if (!recorded.ok) return recorded;

  const usageAttempt = binKey === null ? null : recordUsageAttempt(dataDir, binKey, deps);
  let switchedOff = false;
  const reading = await readAppServerLimits(codex, {
    cwd: dataDir, env: options.env, now: deps.nowMs, signal: options.signal, usage: usageAttempt !== null,
    mayStart: () => {
      switchedOff = readAppServerSetting(dataDir, deps) === "off";
      return !switchedOff && timeLeft();
    },
  });
  let outcome: RefreshOutcome;
  if (reading.ok) outcome = storeAppServerReading(dataDir, reading.value.limits, deps).ok ? "ok" : "error";
  else outcome = switchedOff ? "off" : reading.error;
  // The usage wait does not extend the limits schedule.
  const limitsAt = (reading.ok ? reading.value.limits[0]?.at : undefined) ?? deps.nowMs();
  const stored = writeRefreshState(dataDir, { ...attempt, outcome, nextAppServerAt: limitsAt + backoffMs(outcome) }, deps);

  const usage = reading.ok ? reading.value.usage : null;
  if (usageAttempt !== null && usage !== null && readAppServerSetting(dataDir, deps) === "on") {
    writeAccountFile(dataDir, usage.ok
      ? { ...usageAttempt, attempt: "ok", fetched_at: deps.nowMs(), rows: usage.value }
      : { ...usageAttempt, attempt: usage.error }, deps);
  }
  return stored;
}

async function refreshCodex(
  dataDir: string, options: ActiveOptions, timeLeft: () => boolean, deps: FsDeps,
): Promise<Result<null, RefreshError>> {
  const prior = readRefreshState(dataDir, deps);
  if (!prior.ok) return prior;
  const now = deps.nowMs();
  let readingAt: number | null = null;
  for (const sample of readCodexLatest(dataDir, now, deps)) readingAt = Math.max(readingAt ?? 0, sample.at);
  let binary: ReturnType<typeof resolveCodex> | undefined;
  const resolveOnce = (): ResolvedCodex | null => {
    binary ??= resolveCodex(options.env);
    return binary.ok ? binary.value : null;
  };
  if (!timeLeft() || !codexRefreshDue(readingAt, prior.value, now, () => resolveOnce()?.binKey ?? null)) return ok(null);

  const started = startRecord(prior.value, now);
  const marked = writeRefreshState(dataDir, started, deps);
  if (!marked.ok) return marked;
  const codex = resolveOnce();
  const current = { ...started, codexFound: codex !== null };

  // The log and app-server reads can succeed independently of each other.
  const tail = readCodexTail(join(options.homeDir, ".codex", "sessions"), now, deps);
  const logs = tail.ok && tail.value.length > 0 ? storeCodexQuota(dataDir, tail.value, deps) : tail;
  const server = await refreshAppServer(dataDir, prior.value, current, codex, options, timeLeft, deps);
  return logs.ok ? server : logs;
}

async function refreshLocked(
  dataDir: string, options: ActiveOptions, timeLeft: () => number, deps: FsDeps,
): Promise<Result<null, RefreshError>> {
  const results = await Promise.allSettled([
    refreshCodex(dataDir, options, () => timeLeft() > 0, deps),
    refreshLimits({ ...options, dataDir, timeLeft, deps, adapters: { ...providerAdapters, ...options.adapters } }),
  ]);
  for (const result of results) {
    if (result.status === "rejected") return err("error");
    if (!result.value.ok) return result.value;
  }
  return ok(null);
}

export async function refresh(
  path: string, options: RefreshOptions, deps: FsDeps = defaultDeps(),
): Promise<Result<null, RefreshError>> {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const deadline = monotonicNow() + DEADLINE_MS;
  const timeout = AbortSignal.timeout(DEADLINE_MS);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const timeLeft = () => signal.aborted ? 0 : deadline - monotonicNow();
  if (timeLeft() <= 0) return ok(null);
  const dir = prepareDataDir(path, deps);
  if (!dir.ok) return dir;
  const lock = acquireRefreshLock(dir.value, deps);
  if (!lock.ok) return lock.error.code === "lock_held" ? ok(null) : lock;
  try {
    return await refreshLocked(dir.value, { ...options, signal }, timeLeft, deps);
  } finally {
    releaseLock(lock.value, deps);
  }
}

export async function refreshMain(): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    const homeDir = homedir();
    const env = process.env;
    const path = resolveDataDirPath({ homeDir, env, platform: process.platform, flag: null });
    await refresh(path, { homeDir, env, signal: controller.signal });
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
