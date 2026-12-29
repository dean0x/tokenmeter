import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import {
  KIMI_WIRE_CAP_BYTES, findClaudeSessionFiles, findCodexSessionFiles, findKimiSessionFiles,
  type Candidate, type SessionFileSearch,
} from "./collect.ts";
import {
  PROVIDERS_REGISTRY, TOKEN_MAX, asRow, compareText, err, errorRecord, isRegistryId, ok, sanitizeModel, sanitizeTokens,
  type ErrorRecord, type RegistryId, type Result,
} from "./core.ts";
import { defaultDeps, type FsDeps } from "./fsafe.ts";
import { readRows, type Row } from "./lines.ts";
import { parseClaudeContext, parseKimiRow } from "./sources.ts";
import { spanText, tokensText } from "./statusline.ts";

export const LIVE_WINDOW_MS = 30 * 60_000;
export const WALK_MS = 1_000;
export const TOTAL_DEADLINE_MS = 3_000;
export const MAX_SESSIONS = 64;
export const TAIL_BYTES = 256 * 1024;
export const GROWTH_BYTES = 2 * 1024 * 1024;
export const READ_BUDGET_BYTES = 16 * 1024 * 1024;
export const SESSION_JSON_MAX_BYTES = 64 * 1024;
export const SESSION_LIVE_BASIS = "mtime";
export const SESSION_STATES = ["scanned", "absent", "unsafe", "incomplete", "no_local_figure"] as const;
export const SESSION_REASONS = ["no_recent_usage", "window_unknown", "unreadable", "read_budget", "long_row_skipped", null] as const;
export const SESSION_WINDOW_SOURCES = ["log", "table", null] as const;

export const SESSION_SOURCES = {
  claude: "claude_log", codex: "codex_log", proxy: "not_listed", cursor: "no_local_figure", gemini: "no_local_figure",
  kimi: "kimi_log", devin: "not_listed", grok: "not_listed", together: "not_listed", proxy_other: "not_listed",
} as const satisfies Readonly<Record<RegistryId, "claude_log" | "codex_log" | "kimi_log" | "no_local_figure" | "not_listed">>;

const REGISTRY_IDS = Object.keys(PROVIDERS_REGISTRY).filter(isRegistryId);
const FINDERS = { claude: findClaudeSessionFiles, codex: findCodexSessionFiles, kimi: findKimiSessionFiles } as const;
const PREFILTER = { claude: ['"usage"'], codex: ['"token_count"'], kimi: ['"usage.record"'] } as const;
const UUID_SHAPE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_PATTERNS = {
  claude: new RegExp(`^(${UUID_SHAPE})$`, "i"),
  // A second file of one thread adds "_" and a rollout ID after the thread ID.
  codex: new RegExp(`^rollout-.*?(${UUID_SHAPE})(?:_${UUID_SHAPE})?$`, "is"),
  kimi: new RegExp(`^session_(${UUID_SHAPE})$`),
};

export type LogProvider = keyof typeof FINDERS;
type SessionProvider = { [Id in RegistryId]: (typeof SESSION_SOURCES)[Id] extends "not_listed" ? never : Id }[RegistryId];
type SessionState = (typeof SESSION_STATES)[number];
type SessionReason = (typeof SESSION_REASONS)[number];
type SessionWindowSource = (typeof SESSION_WINDOW_SOURCES)[number];
type SessionFile = Extract<Candidate, { provider: LogProvider }>;

export type SessionRoots = Readonly<Record<LogProvider, string | null>>;
export type ContextWindows = Readonly<Record<"claude" | "kimi", ReadonlyMap<string, {
  readonly window: number;
  readonly citation: string;
}>>>;

// Add only exact model IDs with a vendor citation for the context window.
export const CONTEXT_WINDOWS: ContextWindows = { claude: new Map(), kimi: new Map() };

export interface SessionReadOptions {
  readonly readRows?: typeof readRows;
  readonly contextWindows?: ContextWindows;
}

export interface SessionProviderRow {
  readonly id: SessionProvider;
  readonly state: SessionState;
}

export interface SessionRow {
  readonly provider: LogProvider;
  readonly id: string | null;
  readonly live_basis: typeof SESSION_LIVE_BASIS;
  readonly last_write_at: number;
  readonly tokens: number | null;
  readonly window: number | null;
  readonly window_source: SessionWindowSource;
  readonly percent: number | null;
  readonly over: boolean | null;
  readonly reason: SessionReason;
}

export interface SessionsData {
  readonly at: number;
  readonly live_window_ms: number;
  readonly providers: readonly SessionProviderRow[];
  readonly sessions: readonly SessionRow[];
}

interface ScanContext {
  readonly at: number;
  readonly deadline: number;
  readonly deps: FsDeps;
  readonly reader: typeof readRows;
  readonly windows: ContextWindows;
}

interface Usage {
  readonly tokens: number;
  readonly limit: { readonly window: number; readonly source: NonNullable<SessionWindowSource> } | null;
}

function windowSize(value: unknown): number | null {
  const size = sanitizeTokens(value);
  return size.ok && size.value > 0 ? size.value : null;
}

function tableUsage(tokens: number, model: unknown, table: ContextWindows["claude"]): Usage {
  const entry = typeof model === "string" && model !== "other" && sanitizeModel(model) === model ? table.get(model) : undefined;
  const window = entry?.citation ? windowSize(entry.window) : null;
  return { tokens, limit: window === null ? null : { window, source: "table" } };
}

function usageOf(provider: LogProvider, row: Row, ctx: ScanContext): Usage | null {
  if (provider === "claude") {
    const parsed = parseClaudeContext(row);
    return parsed.ok ? tableUsage(parsed.value.tokens, parsed.value.model, ctx.windows.claude) : null;
  }
  if (provider === "kimi") {
    const parsed = parseKimiRow(row, ctx.at);
    if (!parsed.ok) return null;
    const counts = parsed.value.tokens;
    const sum = sanitizeTokens(counts.input + counts.cacheRead + counts.cacheWrite5m);
    // The billing parser normalizes model IDs. A context window needs an exact match.
    return sum.ok ? tableUsage(sum.value, row["model"], ctx.windows.kimi) : null;
  }
  const payload = asRow(row["payload"]);
  if (row["type"] !== "event_msg" || payload?.["type"] !== "token_count") return null;
  const info = asRow(payload["info"]);
  const tokens = sanitizeTokens(asRow(info?.["last_token_usage"])?.["total_tokens"]);
  if (!tokens.ok) return null;
  const window = windowSize(info?.["model_context_window"]);
  return { tokens: tokens.value, limit: window === null ? null : { window, source: "log" } };
}

function isLogProvider(id: RegistryId): id is LogProvider {
  return Object.hasOwn(FINDERS, id);
}

function isSessionProvider(id: unknown): id is SessionProvider {
  return isRegistryId(id) && SESSION_SOURCES[id] !== "not_listed";
}

function stateOf(search: SessionFileSearch): SessionState {
  if (search.incomplete) return "incomplete";
  if (search.state === "missing" || search.state === "skipped") return "absent";
  return search.state;
}

function discover(roots: SessionRoots, ctx: ScanContext) {
  const files: SessionFile[] = [];
  const states = new Map<SessionProvider, SessionState>();
  const horizon = ctx.at - LIVE_WINDOW_MS;
  for (const id of REGISTRY_IDS) {
    if (!isSessionProvider(id)) continue;
    if (SESSION_SOURCES[id] === "no_local_figure") {
      states.set(id, "no_local_figure");
      continue;
    }
    if (!isLogProvider(id)) continue;
    const now = ctx.deps.nowMs();
    if (now >= ctx.deadline) {
      states.set(id, "incomplete");
      continue;
    }
    const search = FINDERS[id](roots[id], horizon, Math.min(now + WALK_MS, ctx.deadline), ctx.deps);
    states.set(id, search.ok ? stateOf(search.value) : "incomplete");
    if (!search.ok) continue;
    for (const file of search.value.candidates) {
      if (file.provider === id) files.push(file);
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || compareText(a.path, b.path));
  for (const file of files.slice(MAX_SESSIONS)) states.set(file.provider, "incomplete");
  return { files: files.slice(0, MAX_SESSIONS), states };
}

interface TailRead {
  readonly usage: Usage | null;
  readonly skippedLong: boolean;
}

type ReadFailure = "read_budget" | "unreadable";

function tailReader(ctx: ScanContext) {
  let remaining = READ_BUDGET_BYTES;
  return (file: SessionFile, cap: number): Result<TailRead, ReadFailure> => {
    // Reserve the whole request. Neither short reads nor failures restore bytes.
    const maxBytes = Math.min(file.size, cap);
    if (maxBytes > remaining || ctx.deps.nowMs() >= ctx.deadline) return err("read_budget");
    remaining -= maxBytes;
    let usage: Usage | null = null;
    const result = ctx.reader(file.path, {
      offset: file.size - maxBytes, maxBytes, discardFirstLine: true,
      identity: { dev: file.dev, ino: file.ino }, stopAtMs: ctx.deadline, prefilter: PREFILTER[file.provider],
      ...(file.provider === "kimi" ? { strict: true, strictFileCapBytes: KIMI_WIRE_CAP_BYTES } : {}),
    }, (row) => { usage = usageOf(file.provider, row, ctx) ?? usage; }, ctx.deps);
    if (!result.ok) return err("unreadable");
    if (result.value.stopped) return err("read_budget");
    return ok({ usage, skippedLong: result.value.skippedLong > 0 });
  };
}

function recentUsage(file: SessionFile, read: ReturnType<typeof tailReader>): Result<TailRead, ReadFailure> {
  const first = read(file, TAIL_BYTES);
  if (!first.ok || first.value.usage !== null || file.size <= TAIL_BYTES) return first;
  const grown = read(file, GROWTH_BYTES);
  if (!grown.ok) return grown;
  return ok({ usage: grown.value.usage, skippedLong: first.value.skippedLong || grown.value.skippedLong });
}

// The UUID in the name of a log, given without the file ending.
export function uuidOfName(provider: LogProvider, stem: string): string | null {
  return UUID_PATTERNS[provider].exec(stem)?.[1] ?? null;
}

export function shortIdOf(provider: LogProvider, uuid: string): string {
  return createHash("sha256").update(`${provider}\0${uuid}`).digest("hex").slice(0, 12);
}

function sessionId(file: SessionFile): string | null {
  const provider = file.provider;
  const stem = provider === "kimi" ? basename(dirname(dirname(dirname(file.path)))) : basename(file.path, ".jsonl");
  const uuid = uuidOfName(provider, stem);
  return uuid === null ? null : shortIdOf(provider, uuid);
}

function sessionRow(file: SessionFile, result: Result<TailRead, ReadFailure>, now: number): SessionRow {
  const usage = result.ok ? result.value.usage : null;
  const tokens = usage?.tokens ?? null;
  const limit = usage?.limit ?? null;
  const percent = tokens === null || limit === null ? null : Math.round(tokens * 1000 / limit.window) / 10;
  let reason: SessionReason = null;
  if (!result.ok) reason = result.error;
  else if (result.value.skippedLong) reason = "long_row_skipped";
  else if (tokens === null) reason = "no_recent_usage";
  else if (limit === null) reason = "window_unknown";
  return {
    provider: file.provider, id: sessionId(file), live_basis: SESSION_LIVE_BASIS, last_write_at: Math.min(file.mtimeMs, now),
    tokens, window: limit?.window ?? null, window_source: limit?.source ?? null, percent,
    over: tokens === null || limit === null ? null : tokens > limit.window, reason,
  };
}

function displayOrder(a: SessionRow, b: SessionRow): number {
  return REGISTRY_IDS.indexOf(a.provider) - REGISTRY_IDS.indexOf(b.provider) || b.last_write_at - a.last_write_at
    || compareText(a.id ?? "~", b.id ?? "~");
}

export function readSessions(roots: SessionRoots, deps: FsDeps = defaultDeps(), options: SessionReadOptions = {}): Result<SessionsData, ErrorRecord> {
  const at = deps.nowMs();
  const deadline = at + TOTAL_DEADLINE_MS;
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(deadline) || at < 0) return err(errorRecord("internal_error"));
  // File calls are synchronous. The cooperative deadline cannot stop a call in progress.
  const ctx: ScanContext = { at, deadline, deps, reader: options.readRows ?? readRows, windows: options.contextWindows ?? CONTEXT_WINDOWS };
  const { files, states } = discover(roots, ctx);
  const read = tailReader(ctx);
  const sessions = files.map((file) => sessionRow(file, recentUsage(file, read), at)).sort(displayOrder);
  const providers = Array.from(states, ([id, state]) => ({ id, state }));
  const data: SessionsData = { at, live_window_ms: LIVE_WINDOW_MS, providers, sessions };
  return Buffer.byteLength(JSON.stringify(data)) <= SESSION_JSON_MAX_BYTES ? ok(data) : err(errorRecord("internal_error"));
}

export const TABLE_MAX_LINES = MAX_SESSIONS + 4;
export const TABLE_MAX_LINE_CHARS = 80;
export const TABLE_MAX_BYTES = 16 * 1024;
export const SESSIONS_UNAVAILABLE = "tokenmeter: sessions unavailable";

const DIGEST_ID = /^[a-f0-9]{12}$/;
const MAX_PERCENT = TOKEN_MAX * 100;
const TABLE_HEADER = "Source ID             Age Tokens Window        Context Flag Reason";

function countText(value: number | null): string {
  return value === null ? "-" : tokensText(value);
}

function tableRow(row: SessionRow, nowMs: number): string | null {
  if (!isRegistryId(row.provider) || !isLogProvider(row.provider)) return null;
  if (row.id !== null && (typeof row.id !== "string" || !DIGEST_ID.test(row.id))) return null;
  if (row.live_basis !== SESSION_LIVE_BASIS || !Number.isFinite(row.last_write_at) || row.last_write_at < 0) return null;
  if (!SESSION_REASONS.includes(row.reason) || !SESSION_WINDOW_SOURCES.includes(row.window_source)) return null;
  if (row.tokens !== null && !sanitizeTokens(row.tokens).ok) return null;
  if (row.window !== null && windowSize(row.window) === null) return null;
  if (row.percent !== null && (!Number.isFinite(row.percent) || row.percent < 0 || row.percent > MAX_PERCENT)) return null;
  if (row.over !== null && typeof row.over !== "boolean") return null;

  const label = PROVIDERS_REGISTRY[row.provider].label;
  const age = spanText(Math.max(0, nowMs - row.last_write_at));
  const percent = row.percent === null ? "-" : `${row.percent.toFixed(1)}%`;
  const flag = row.over ? "over" : "-";
  const columns = [label.padEnd(6), (row.id ?? "-").padEnd(12), age.padStart(5),
    countText(row.tokens).padStart(6), countText(row.window).padStart(6), percent.padStart(14), flag.padEnd(4)];
  return columns.join(" ") + (row.reason === null ? "" : ` ${row.reason}`);
}

export function renderSessions(data: SessionsData, nowMs: number): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || data.sessions.length > MAX_SESSIONS || data.providers.length > REGISTRY_IDS.length) {
    return SESSIONS_UNAVAILABLE;
  }
  const lines = [TABLE_HEADER];
  for (const row of data.sessions) {
    const text = tableRow(row, nowMs);
    if (text === null) return SESSIONS_UNAVAILABLE;
    lines.push(text.trimEnd());
  }
  const unavailable: string[] = [];
  const incomplete: string[] = [];
  for (const { id, state } of data.providers) {
    if (!isSessionProvider(id) || !SESSION_STATES.includes(state)) return SESSIONS_UNAVAILABLE;
    if (state === "no_local_figure") unavailable.push(PROVIDERS_REGISTRY[id].label);
    if (state === "incomplete") incomplete.push(PROVIDERS_REGISTRY[id].label);
  }
  if (unavailable.length > 0) lines.push(`no_local_figure: ${unavailable.join(", ")}`);
  if (incomplete.length > 0) lines.push(`incomplete: ${incomplete.join(", ")}`);
  if (data.sessions.length === 0) lines.push("No recent sessions.");

  const table = lines.join("\n");
  if (lines.length > TABLE_MAX_LINES || lines.some((line) => line.length > TABLE_MAX_LINE_CHARS) ||
    Buffer.byteLength(table) > TABLE_MAX_BYTES || !/^[\x20-\x7E\n]*$/.test(table)) return SESSIONS_UNAVAILABLE;
  return table;
}
