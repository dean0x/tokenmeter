// Core types, constants and sanitisers for tokenmeter.
// Erasable syntax only: no enums, namespaces or parameter properties.

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

export const ERROR_CODES = [
  "node_too_old",
  "usage_error",
  "internal_error",
  "not_installed",
  "not_collected",
  "store_corrupt",
  "store_newer",
  "store_too_large",
  "data_dir_unsafe",
  "root_missing",
  "lock_held",
  "history_changed",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorRecord {
  readonly code: ErrorCode;
  readonly hint: string;
}

// One fixed hint per code. A hint never holds input text.
const ERROR_HINTS: Readonly<Record<ErrorCode, string>> = {
  node_too_old: "Node 22.0 or newer is required.",
  usage_error: "The command or a flag is not valid.",
  internal_error: "An internal error occurred.",
  not_installed: "The tokenmeter command was not found.",
  not_collected: "No collect has run yet. Run tokenmeter collect.",
  store_corrupt: "A store file is damaged. Counting stopped and nothing was written.",
  store_newer: "The store was written by a newer tokenmeter. Update tokenmeter.",
  store_too_large: "A store file would pass its size limit. Counting stopped and nothing was written.",
  data_dir_unsafe: "The data folder is not safe to use. It was refused.",
  root_missing: "The source folder does not exist yet.",
  lock_held: "Another tokenmeter process holds the lock. Nothing was changed.",
  history_changed: "A task history file changed during this collect. tokenmeter did not replace that file, and no task is lost. The next collect reads the new file.",
};

export function errorRecord(code: ErrorCode): ErrorRecord {
  return { code, hint: ERROR_HINTS[code] };
}

// ---------------------------------------------------------------------------
// Tokens and weights
// ---------------------------------------------------------------------------

// Bucket order is the stored array order: [input, cw5m, cw1h, cacheRead, output].
export const TOKEN_BUCKETS = [
  "input",
  "cacheWrite5m",
  "cacheWrite1h",
  "cacheRead",
  "output",
] as const;

export type TokenBucket = (typeof TOKEN_BUCKETS)[number];

export type TokenRecord = { readonly [B in TokenBucket]: number };

export const WEIGHTS: TokenRecord = {
  input: 1,
  cacheWrite5m: 1.25,
  cacheWrite1h: 2,
  cacheRead: 0.1,
  output: 5,
};

// Keep the factor for the original flat weights.
export const MODEL_FACTOR = 1;

export function weighted(tokens: TokenRecord, rates: TokenRecord = WEIGHTS): number {
  return (
    MODEL_FACTOR *
    (tokens.input * rates.input +
      tokens.cacheWrite5m * rates.cacheWrite5m +
      tokens.cacheWrite1h * rates.cacheWrite1h +
      tokens.cacheRead * rates.cacheRead +
      tokens.output * rates.output)
  );
}

// The five columns added with no weight.
export function rawTokens(tokens: TokenRecord): number {
  return tokens.input + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.cacheRead + tokens.output;
}

// ---------------------------------------------------------------------------
// Schema and bounds
// ---------------------------------------------------------------------------

export const SCHEMA_ID = "tokenmeter.v1";
export const STORE_VERSION = 2;

const KIB = 1024;
const MIB = 1024 * KIB;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const RESET_TOLERANCE_MS = MINUTE_MS;

// Line reader (3.3)
export const CHUNK_BYTES = 64 * KIB;
export const LINE_CAP_BYTES = MIB;
export const TOKEN_MAX = 1e8;
export const FOLDER_KEY_MAX = 200;
export const EARLIEST_TIME_MS = Date.UTC(2020, 0, 1);
export const FUTURE_SLACK_MS = MINUTE_MS;

// Scan and locks (3.4)
export const SCAN_BUDGET_BYTES = 200 * MIB;
export const SCAN_BUDGET_MS = 20_000;
export const MAX_ENTRIES_PER_FOLDER = 5000;
// A lock that was not refreshed for this long is stale, also when its pid is alive.
export const LOCK_STALE_MS = 120_000;
// A pass refreshes its lock between files when the last refresh is this old.
export const LOCK_REFRESH_MS = LOCK_STALE_MS / 4;
export const LOCK_BODY_CAP_BYTES = 4096;
export const MAX_LOCK_ATTEMPTS = 2;
export const MAX_TEMP_ATTEMPTS = 8;

// Status output (3.5)
export const STATUS_TOP_MODELS = 8;
export const STATUS_FINISHED_TASKS = 8;
// Open tasks in the status: one for each parallel session, and a few more.
export const STATUS_OPEN_TASKS = 20;
// The snapshot and `usage` keep up to this many models, within their byte caps.
export const SNAPSHOT_MAX_MODELS = 200;
// The snapshot keeps the Codex raw sums of at most this many UTC dates, and its
// reader refuses more. The writer keeps the dates from the store horizon through
// tomorrow: at most HORIZON_DAYS + 31 + 1 = 39.
export const CODEX_UTC_DAYS_MAX = 64;

// The per-day totals. The 15 minute rows keep their short horizon; a day row
// lives this many local days, today included, then it is pruned.
export const DAYS_HORIZON_DAYS = 400;
// Models kept in one day row, and in one row of the status periods: the ones with
// the most weighted tokens. The provider totals of a row keep every model.
export const DAYS_MAX_MODELS = 40;
// The one-time backfill of the day rows from the logs reads at most this many
// bytes, for at most this long, and keeps at most this many message keys in
// memory. Past one of them the backfill ends and the older days stay as they are.
export const BACKFILL_BUDGET_BYTES = 1024 * MIB;
// Leave 10 s for overhead and one file read beyond the two scan budgets under a 60 s timeout.
export const BACKFILL_BUDGET_MS = 30_000;
export const BACKFILL_MAX_KEYS = 500_000;

// The periods of the status output: rows kept of each kind (the newest). A week
// row and a month row keep this many models; a day row keeps DAYS_MAX_MODELS.
export const PERIODS_MAX_DAYS = 410;
export const PERIODS_MAX_WEEKS = 60;
export const PERIODS_MAX_MONTHS = 15;
// Long rows keep up to 16 families. If weeks do not fit the output cap,
// periods.cut.weeks counts the omitted weeks.
export const PERIODS_LONG_ROW_MODELS = 16;
// Model names with a Devin prompt count, per day and per row of the output. The last one is "other" when there are more.
export const PROMPT_MODELS_MAX = 16;
// The whole output of `status` and `usage` stays under this many bytes: the reader
// caps its input at 1 MiB. Allow 50 KiB for up to 500 three-cost guides.
// Reserve room for the newest day if it fits. Use the rest for months, weeks
// and older days. Drop the oldest rows first.
export const STATUS_OUTPUT_MAX_BYTES = 950 * KIB;

// Tasks sync (3.7)
export const SYNC_MAX_BYTES = MIB;
export const SYNC_MAX_WINDOWS = 500;
export const SYNC_MAX_OPEN_ITEMS = 500;
export const MAX_TAGS = 8;
// A feature is a name and a number. A window, an open item and a finished task
// each keep at most this many.
export const MAX_FEATURES = 16;
export const FEATURE_NAME_MAX = 16;
export const FEATURE_VALUE_MAX = 1e12;
const FEATURE_DECIMALS = 6;
export const SYNC_MAX_FOLDERS = 16;
export const SYNC_PATH_MAX_CHARS = 4096;
export const TASK_FREEZE_DELAY_MS = HOUR_MS;
// Line cap of tasks.jsonl. The newest tasks up to this number stay at any age.
// Do not raise it: a released version refuses a file with more lines.
export const TASK_HISTORY_MAX = 5000;
// When tasks.jsonl is full, this many of its newest tasks stay in it. The older
// ones move to the archive file.
export const TASK_HISTORY_KEEP = 4000;
// The newest tasks of both files that count. Also the line cap of the archive.
export const TASK_HISTORY_TOTAL_MAX = 20_000;
// Beyond the newest TASK_HISTORY_MAX tasks, a task stays at most this many UTC days.
export const TASK_HISTORY_MAX_AGE_DAYS = 400;

export const MADE_LABEL_PREFIX = "made:";
export const MADE_INCOMPLETE_WAIT_MS = 24 * HOUR_MS;
export const MADE_RECORDS_MAX = 4096;
export const MADE_FOLDERS_PER_RECORD = 16;
// Beyond the first folder of each record.
export const MADE_EXTRA_FOLDERS_MAX = 7_168;
export const MADE_TASKS_FILE = "made-tasks.json";
export const MADE_TASKS_MAX_BYTES = 2 * MIB;
export const REPO_LOOKUPS_PER_PASS = 256;
export const REPO_WALK_LEVELS = 32;
export const REPO_GIT_FILE_MAX_BYTES = KIB;
export const REPO_CWD_MAX_BYTES = 4 * KIB;

// Store (3.8)
export const SLOT_MS = 15 * MINUTE_MS;
export const HORIZON_DAYS = 7;

// ---------------------------------------------------------------------------
// Provider registry
// ---------------------------------------------------------------------------

export const FIVE_HOUR_MS = 5 * HOUR_MS;
export const RESET_SLACK_MS = 5 * MINUTE_MS;
export const QUOTA_MAX_AHEAD_MS = 8 * 24 * HOUR_MS;
export const MONTH_MAX_AHEAD_MS = 31 * 24 * HOUR_MS + RESET_SLACK_MS;

interface ProviderRoles {
  readonly route: boolean;
  readonly transcript: boolean;
  readonly view: boolean;
  readonly scan: boolean;
}

interface LimitWindowDescriptor {
  readonly key: string;
  readonly maxAheadMs: number;
  readonly unit: "percent" | "usd";
}

interface LimitDescriptor {
  readonly source: "record" | "codex" | "provider";
  readonly switchKey?: string;
  readonly intervalMs: number;
  readonly pools: readonly { readonly id: string; readonly windows: readonly LimitWindowDescriptor[] }[];
  readonly poolWindow: { readonly pool: string; readonly window: string };
  readonly staleAfterMs: number;
}

interface ProviderDescriptor {
  readonly label: string;
  readonly roles: ProviderRoles;
  readonly limits: LimitDescriptor | null;
  readonly estimateBasis: "tokens" | "pct_delta" | "none";
}

const WEEK_WINDOW = { key: "week", maxAheadMs: QUOTA_MAX_AHEAD_MS, unit: "percent" } as const;
const CLAUDE_FIVE_HOUR = { key: "five_hour", maxAheadMs: QUOTA_MAX_AHEAD_MS, unit: "percent" } as const;
const FIVE_HOUR_WINDOW = { ...CLAUDE_FIVE_HOUR, maxAheadMs: FIVE_HOUR_MS + RESET_SLACK_MS } as const;
const PERCENT_WINDOWS = [FIVE_HOUR_WINDOW, WEEK_WINDOW] as const;
const MAIN_WEEK = { pool: "main", window: "week" } as const;
const CURSOR_INTERVAL_MS = 5 * MINUTE_MS;
const GEMINI_INTERVAL_MS = 5 * MINUTE_MS;
const KIMI_INTERVAL_MS = 5 * MINUTE_MS;
const MONTH_WINDOW = { key: "month", maxAheadMs: MONTH_MAX_AHEAD_MS, unit: "percent" } as const;

// Declaration order is the route and view order.
export const PROVIDERS_REGISTRY = {
  claude: {
    label: "Claude",
    roles: { route: true, transcript: true, view: true, scan: true },
    limits: {
      source: "record", intervalMs: MINUTE_MS, staleAfterMs: QUOTA_MAX_AHEAD_MS,
      pools: [{ id: "main", windows: [CLAUDE_FIVE_HOUR, WEEK_WINDOW] }], poolWindow: MAIN_WEEK,
    },
    estimateBasis: "tokens",
  },
  codex: {
    label: "Codex",
    roles: { route: true, transcript: true, view: true, scan: true },
    limits: {
      source: "codex", switchKey: "app_server", intervalMs: MINUTE_MS, staleAfterMs: QUOTA_MAX_AHEAD_MS,
      pools: [{ id: "main", windows: PERCENT_WINDOWS }], poolWindow: MAIN_WEEK,
    },
    estimateBasis: "tokens",
  },
  proxy: {
    label: "Proxy",
    roles: { route: true, transcript: false, view: false, scan: false },
    limits: null,
    estimateBasis: "none",
  },
  cursor: {
    label: "Cursor",
    roles: { route: true, transcript: false, view: true, scan: true },
    limits: {
      source: "provider", switchKey: "cursor_limits", intervalMs: CURSOR_INTERVAL_MS, staleAfterMs: 2 * CURSOR_INTERVAL_MS,
      pools: [
        { id: "included", windows: [WEEK_WINDOW, MONTH_WINDOW] },
        { id: "spend", windows: [{ ...MONTH_WINDOW, unit: "usd" }] },
      ],
      poolWindow: { pool: "included", window: "month" },
    },
    estimateBasis: "none",
  },
  gemini: {
    label: "Gemini",
    roles: { route: false, transcript: false, view: true, scan: false },
    limits: {
      source: "provider", switchKey: "gemini_limits", intervalMs: GEMINI_INTERVAL_MS, staleAfterMs: 2 * GEMINI_INTERVAL_MS,
      pools: [
        { id: "gemini", windows: PERCENT_WINDOWS }, { id: "claude_gpt", windows: PERCENT_WINDOWS },
        { id: "other", windows: PERCENT_WINDOWS },
      ],
      poolWindow: { pool: "gemini", window: "week" },
    },
    estimateBasis: "pct_delta",
  },
  kimi: {
    label: "Kimi",
    roles: { route: true, transcript: false, view: true, scan: true },
    limits: {
      source: "provider", switchKey: "kimi_limits", intervalMs: KIMI_INTERVAL_MS, staleAfterMs: 2 * KIMI_INTERVAL_MS,
      pools: [{ id: "main", windows: [...PERCENT_WINDOWS, MONTH_WINDOW] }, { id: "code", windows: [MONTH_WINDOW] }],
      poolWindow: MAIN_WEEK,
    },
    estimateBasis: "tokens",
  },
  devin: {
    label: "Devin",
    roles: { route: true, transcript: false, view: true, scan: true },
    limits: null,
    estimateBasis: "none",
  },
  together: {
    label: "Together",
    roles: { route: false, transcript: false, view: true, scan: false },
    limits: null,
    estimateBasis: "none",
  },
  proxy_other: {
    label: "Other proxy",
    roles: { route: false, transcript: false, view: true, scan: false },
    limits: null,
    estimateBasis: "none",
  },
} as const satisfies Readonly<Record<string, ProviderDescriptor>>;

type Registry = typeof PROVIDERS_REGISTRY;
export type RegistryId = keyof Registry;

export function isRegistryId(value: unknown): value is RegistryId {
  return typeof value === "string" && Object.hasOwn(PROVIDERS_REGISTRY, value);
}
type IdsWithRole<Role extends keyof ProviderRoles> = {
  [Id in RegistryId]: Registry[Id]["roles"][Role] extends true ? Id : never;
}[RegistryId];

export type RouteId = IdsWithRole<"route">;
export type TranscriptId = IdsWithRole<"transcript">;
export type Provider = TranscriptId;
export type ViewId = IdsWithRole<"view">;
export type ScanId = IdsWithRole<"scan">;
export type StatusRouteId = Exclude<RouteId, TranscriptId>;
export type LimitId = {
  [Id in RegistryId]: Registry[Id]["limits"] extends null ? never : Id;
}[RegistryId];
export type RefreshableId = {
  [Id in LimitId]: Registry[Id]["limits"]["source"] extends "provider" ? Id : never;
}[LimitId];
export type SwitchKey = {
  [Id in LimitId]: Registry[Id]["limits"] extends { readonly switchKey: infer Key } ? Key : never;
}[LimitId];

const registryIds = Object.keys(PROVIDERS_REGISTRY).filter((id): id is RegistryId => Object.hasOwn(PROVIDERS_REGISTRY, id));

function idsWithRole<Role extends keyof ProviderRoles>(role: Role): readonly IdsWithRole<Role>[] {
  return registryIds.filter((id): id is IdsWithRole<Role> => PROVIDERS_REGISTRY[id].roles[role]);
}

export const routeIds = idsWithRole("route");
export const transcriptIds = idsWithRole("transcript");
export const ROUTES = routeIds;
export const SUBSCRIPTIONS = transcriptIds;

const transcriptIdSet: ReadonlySet<unknown> = new Set(transcriptIds);

export function isTranscriptId(id: unknown): id is TranscriptId {
  return transcriptIdSet.has(id);
}

export const viewIds = idsWithRole("view");
export const scanIds = idsWithRole("scan");
export const statusRouteIds: readonly StatusRouteId[] =
  routeIds.filter((id): id is StatusRouteId => !PROVIDERS_REGISTRY[id].roles.transcript);
export const limitIds: readonly LimitId[] = registryIds.filter((id): id is LimitId => PROVIDERS_REGISTRY[id].limits !== null);
export const refreshableIds: readonly RefreshableId[] =
  limitIds.filter((id): id is RefreshableId => PROVIDERS_REGISTRY[id].limits.source === "provider");
export const switchKeys: readonly SwitchKey[] = limitIds.flatMap((id) => {
  const limits = PROVIDERS_REGISTRY[id].limits;
  return "switchKey" in limits ? [limits.switchKey] : [];
});

export const sampleOrder = {
  claude: "latest",
  codex: "highest",
} as const satisfies Readonly<Record<TranscriptId, "latest" | "highest">>;

export const routeRoot = {
  proxy: "claude",
  cursor: "cursor",
  kimi: "kimi",
  devin: "devin",
} as const satisfies Readonly<Record<StatusRouteId, ScanId>>;
// Released builds refuse a snapshot whose route lists hold an ID that they do not know.
// A route with "none" is in no list of the snapshot.
export const snapshotRoute = {
  proxy: "legacy",
  cursor: "legacy",
  kimi: "extra",
  devin: "none",
} as const satisfies Readonly<Record<StatusRouteId, "legacy" | "extra" | "none">>;
export const scanFlag = {
  claude: "always",
  codex: "always",
  cursor: "readCursor",
  kimi: "always",
  devin: "readDevin",
} as const satisfies Readonly<Record<ScanId, "always" | "readCursor" | "readDevin">>;

type ScanSwitch = Exclude<(typeof scanFlag)[ScanId], "always">;
export type ScanFlags = Readonly<Partial<Record<ScanSwitch, boolean>>>;

export function scanEnabled(id: ScanId, flags: ScanFlags): boolean {
  const flag = scanFlag[id];
  return flag === "always" || flags[flag] === true;
}

export function providerOf(route: RouteId, rawModel: string): ViewId {
  if (route !== "proxy") return route;
  const name = rawModel.toLowerCase();
  if (name.includes("gemini")) return "gemini";
  const hasVendor = name.includes("/");
  if (!hasVendor && (name.startsWith("kimi") || name.startsWith("k3") || name.startsWith("moonshot"))) return "kimi";
  return hasVendor ? "together" : "proxy_other";
}

/** D5: Store keys accept route names even when this build has no reader for them. */
export const ROUTE_TOKEN = "[a-z][a-z0-9]{0,15}";
export const ROUTE_MAX_MODELS_PER_MONTH = 32;

export const CLAUDE_KEY_SEPARATOR = "|";
export const CODEX_PROXY_KEY_TAG = "codex";
export const RESERVED_KEY_TAGS = [CODEX_PROXY_KEY_TAG, "proxy"] as const;
export const KIMI_MODEL_IDS = ["kimi-code/k3.1-pro", "kimi-code/kimi-for-coding"] as const;

export const CURSOR_ROUTE_ID_PREFIX = "msg_cursor_";
export const DEVIN_ROUTE_ID_PREFIX = "msg_devin_";
export const ESTIMATE_SUFFIX = ":estimate";

// The last limit that a provider reported, in epoch milliseconds. `retryAt` is
// normally in the future, so only `isLimitRetry` can check it.
export interface ReportedLimit {
  readonly at: number;
  readonly retryAt: number | null;
}

const LIMIT_RETRY_MAX_SECONDS = 86_400;

export function isLimitRetry(limitAt: number, retryAt: unknown): retryAt is number {
  const seconds = typeof retryAt === "number" ? (retryAt - limitAt) / 1000 : Number.NaN;
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= LIMIT_RETRY_MAX_SECONDS;
}

export function routeOfClaudeKey(key: string): "claude" | (typeof RESERVED_KEY_TAGS)[number] {
  for (const tag of RESERVED_KEY_TAGS) {
    if (key.endsWith(`${CLAUDE_KEY_SEPARATOR}${tag}`)) return tag;
  }
  return "claude";
}

export function isProxyKey(key: string): boolean {
  return routeOfClaudeKey(key) !== "claude";
}

// ---------------------------------------------------------------------------
// Sanitisers (3.3, 3.7)
// ---------------------------------------------------------------------------

export type RejectReason = "bad_token" | "bad_time";

export const MODEL_NAME_MAX = 64;
export const MODEL_TOKEN = `[A-Za-z0-9][A-Za-z0-9._:@/-]{0,${MODEL_NAME_MAX - 1}}`;
const MODEL_PATTERN = new RegExp(`^${MODEL_TOKEN}$`);
const LABEL_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const ISO_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_TIME_MAX_CHARS = 40;

export function sanitizeModel(value: unknown): string {
  return typeof value === "string" && MODEL_PATTERN.test(value) ? value : "other";
}

// The model names that Subswitch writes for its own providers. An email address or a path does not fit.
const SUBSWITCH_MODEL_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${MODEL_NAME_MAX - 1}}$`);

export function isSubswitchModel(value: unknown): value is string {
  return typeof value === "string" && SUBSWITCH_MODEL_PATTERN.test(value);
}

const FAMILY_DATE_SUFFIX = /-\d{4}(?:\d{4})?$/;
const CURSOR_EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/;
const FAMILY_ALIASES: ReadonlyMap<string, string> = new Map([["k3.1-pro", "kimi-k3.1-pro"]]);

/** D3: Normalize the view name without a change to the stored model name. */
export function familyOf(route: string, model: string): string {
  // Older versions stored Cursor names with no check for an address or a path.
  if (route === "cursor" && !isSubswitchModel(model)) return "other";
  const lower = model.toLowerCase();
  const undated = lower.slice(lower.lastIndexOf("/") + 1).replace(FAMILY_DATE_SUFFIX, "");
  const name =
    route === "cursor" && !undated.endsWith("-codex-max") ? undated.replace(CURSOR_EFFORT_SUFFIX, "") : undated;
  return sanitizeModel(FAMILY_ALIASES.get(name) ?? name);
}

// Cut first: the output length is the same, and the work stays bounded.
export function folderKey(path: string): string {
  return path.slice(0, FOLDER_KEY_MAX).replace(/[^A-Za-z0-9]/g, "-");
}

export function sanitizeTokens(value: unknown): Result<number, "bad_token"> {
  if (typeof value !== "number" || !Number.isInteger(value)) return err("bad_token");
  if (value < 0 || value > TOKEN_MAX) return err("bad_token");
  return ok(value);
}

// Input is an ISO 8601 string. `nowMs` is injected so tests control the clock.
// Returns epoch milliseconds.
export function sanitizeTime(value: unknown, nowMs: number): Result<number, "bad_time"> {
  if (typeof value !== "string" || value.length > ISO_TIME_MAX_CHARS) return err("bad_time");
  if (!ISO_TIME_PATTERN.test(value)) return err("bad_time");
  return sanitizeEpochMs(Date.parse(value), nowMs);
}

export function sanitizeEpochMs(value: unknown, nowMs: number): Result<number, "bad_time"> {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return err("bad_time");
  if (!(value >= EARLIEST_TIME_MS && value <= nowMs + FUTURE_SLACK_MS)) return err("bad_time");
  return ok(value);
}

// The UTC month of an epoch time as "YYYY-MM", or null for a time that a date
// cannot hold. The one place that names a month: the estimate log files and the
// choice of the files to keep both go through it.
export function utcMonthOf(atMs: number): string | null {
  const date = new Date(atMs);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 7);
}

export function isLabel(value: unknown): value is string {
  return typeof value === "string" && LABEL_PATTERN.test(value);
}

export function isMadeLabel(label: string): boolean {
  return label.startsWith(MADE_LABEL_PREFIX);
}

export function windowId(label: string, start: number): string {
  return `${label}|${start}`;
}

const FEATURE_NAME_PATTERN = new RegExp(`^[a-z][a-z0-9_]{0,${FEATURE_NAME_MAX - 1}}$`);
// "elapsed_hours" is not an input: a running item has no elapsed time here.
// "constructor" is a name that every object already has, so a lookup of a
// feature that is absent would find it. The basis names are the names of the
// estimate models that are not a feature fit, so a feature with one of these
// names would give a basis name that means another model. "spent" is the name
// of the model for an item whose cost so far is past the start of its range.
export const BASIS_TYPE = "type";
export const BASIS_ALL = "all";
export const BASIS_NONE = "none";
export const BASIS_SPENT = "spent";
export const MODEL_BASIS_NAMES: ReadonlySet<string> = new Set([BASIS_TYPE, BASIS_ALL, BASIS_NONE, BASIS_SPENT]);
const RESERVED_FEATURE_NAMES: ReadonlySet<string> = new Set(["elapsed_hours", "constructor", ...MODEL_BASIS_NAMES]);

export function isFeatureName(value: unknown): value is string {
  return typeof value === "string" && FEATURE_NAME_PATTERN.test(value) && !RESERVED_FEATURE_NAMES.has(value);
}

// A finite number from 0 to 1e12, kept to six decimal places.
export function sanitizeFeature(value: unknown): Result<number, "bad_feature"> {
  if (typeof value !== "number" || !Number.isFinite(value)) return err("bad_feature");
  if (value < 0 || value > FEATURE_VALUE_MAX) return err("bad_feature");
  return ok(Number(value.toFixed(FEATURE_DECIMALS)));
}

// ---------------------------------------------------------------------------
// Percentile
// ---------------------------------------------------------------------------

// Linear interpolation between the closest ranks, on a sorted list. An empty
// list gives 0.
export function percentile(sorted: readonly number[], fraction: number): number {
  const position = fraction * (sorted.length - 1);
  const low = sorted[Math.floor(position)] ?? 0;
  const high = sorted[Math.ceil(position)] ?? low;
  return low + (high - low) * (position - Math.floor(position));
}

// ---------------------------------------------------------------------------
// Text order
// ---------------------------------------------------------------------------

// By code unit, with no locale, so the order is the same on every machine.
export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Rows and quota readings (3.3)
// ---------------------------------------------------------------------------

export function parseJson(text: string): Result<unknown, "bad_json"> {
  try {
    return ok(JSON.parse(text));
  } catch {
    return err("bad_json");
  }
}

export function asRow(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

export const PERCENT_MAX = 100;
// Epoch values from this size up are milliseconds; smaller ones are seconds.
const MILLISECOND_EPOCH_FLOOR = 1e11;
const MS_PER_SECOND = 1000;

export function fitsFiveHour(at: number, resetsAt: number): boolean {
  return at >= resetsAt - FIVE_HOUR_MS - RESET_SLACK_MS;
}

// A reset time in epoch seconds or milliseconds, as epoch milliseconds.
export function epochMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value >= MILLISECOND_EPOCH_FLOOR ? value : value * MS_PER_SECOND);
}

export interface QuotaPoint {
  readonly usedPercent: number;
  // Epoch milliseconds.
  readonly resetsAt: number;
}

// The one range rule for a quota reading taken at `atMs`: a percent from 0 to
// 100, and a reset time after the sample and at most 8 days later.
export function checkQuotaPoint(
  percent: unknown,
  resetsAtMs: number | null,
  atMs: number,
): Result<QuotaPoint, "bad_percent" | "bad_reset"> {
  return checkQuotaBounds(percent, resetsAtMs, atMs, QUOTA_MAX_AHEAD_MS);
}

function checkQuotaBounds(
  percent: unknown, resetsAtMs: number | null, atMs: number, maxAheadMs: number,
): Result<QuotaPoint, "bad_percent" | "bad_reset"> {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > PERCENT_MAX) return err("bad_percent");
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs)) return err("bad_reset");
  if (resetsAtMs <= atMs || resetsAtMs > atMs + maxAheadMs) return err("bad_reset");
  return ok({ usedPercent: percent, resetsAt: resetsAtMs });
}

export type LimitWindow = "five_hour" | "week" | "month";
export type WindowPoint = { readonly pct: number; readonly resets_at: number } & (
  | { readonly unit: "percent"; readonly over: false }
  | { readonly unit: "usd"; readonly used_cents: number; readonly limit_cents: number; readonly over: boolean }
);

export function ownField(row: Readonly<Record<string, unknown>> | null, key: string): unknown {
  return row !== null && Object.hasOwn(row, key) ? row[key] : undefined;
}

function isCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1e9;
}

export function checkWindowPoint(
  window: LimitWindow, input: unknown, atMs: number,
): Result<WindowPoint, "shape" | "zero_limit" | "bad_percent" | "bad_reset"> {
  if (!Number.isFinite(atMs)) return err("bad_reset");
  const row = asRow(input);
  const unit = ownField(row, "unit");
  const reset = ownField(row, "resets_at");
  const resetsAt = typeof reset === "number" ? reset : null;
  const bound = (pct: unknown) => {
    switch (window) {
      case "month": return checkQuotaBounds(pct, resetsAt, atMs, MONTH_MAX_AHEAD_MS);
      case "week": return checkQuotaPoint(pct, resetsAt, atMs);
      case "five_hour": {
        const checked = checkQuotaPoint(pct, resetsAt, atMs);
        if (checked.ok && !fitsFiveHour(atMs, checked.value.resetsAt)) return err("bad_reset" as const);
        return checked;
      }
      default:
        window satisfies never;
        return err("shape" as const);
    }
  };
  if (unit === "percent") {
    const point = bound(ownField(row, "pct"));
    return point.ok ? ok({ unit, pct: point.value.usedPercent, resets_at: point.value.resetsAt, over: false }) : point;
  }
  if (unit !== "usd") return err("shape");
  const used = ownField(row, "used_cents");
  const limit = ownField(row, "limit_cents");
  if (!isCents(used) || !isCents(limit)) return err("shape");
  if (limit === 0) return err("zero_limit");
  const point = bound(Math.min(PERCENT_MAX, used / limit * PERCENT_MAX));
  if (!point.ok) return point;
  return ok({ unit, pct: point.value.usedPercent, resets_at: point.value.resetsAt, used_cents: used, limit_cents: limit, over: used > limit });
}

// Same rule for a reading whose reset time is in epoch seconds or milliseconds.
export function quotaPoint(
  percent: unknown,
  resetsAt: unknown,
  atMs: number,
): Result<QuotaPoint, "bad_percent" | "bad_reset"> {
  return checkQuotaPoint(percent, epochMs(resetsAt), atMs);
}
