// Task windows, attribution, freeze and week shares (plan 3.7, B3 of section 4).
//
//   windows.json   { version, windows: [{label, start, end, folderKeys, tags, features, source?}],
//                    open: [{key, tags, features, source?}] }
//   tasks.jsonl    one line for each frozen task:
//                  {version, label, tags, start, end, shared, claude: [5], codex: [5], proxy: [5],
//                   kimi?: [5], features, models?, models_from?}
//   tasks-archive.jsonl    older frozen tasks, in the same line format
//
// The history is the newest tasks of tasks.jsonl and the archive together. A task
// that is in both files counts once, with the line of tasks.jsonl.
//
// `sync` replaces one source under the collect lock. A plain sync replaces only
// entries without a source. Each input keeps its open items, open windows and
// windows that ended inside the horizon. Folder paths become keys at once.
// The report counts collisions between paths in the input. No path is stored.
// A named sync refuses the whole batch for one bad entry or feature. A plain
// sync counts each refusal and keeps the rest. A bad envelope gives usage_error.
//
// A bucket row belongs to the windows that hold its longest known folder key
// (its own, else the longest cut before a "-" that some window holds) and whose
// time covers its 15-minute slot. No covering window gives nobody; a shorter
// key is not a fallback. Several matches split the row evenly and set `shared`.
// `freezeTasks` saves the totals of a window once in the history, more than
// the freeze delay after its end, when the scan has no backlog. A frozen row
// keeps its stored value. The history holds no session id, no path and no
// folder key. Shares use the calibration at read time.
//
// Each file has a byte cap. A rotation stages both files and makes the archive
// durable first. If a file cannot be read, exceeds its cap or has the wrong
// shape, the write stops with store_corrupt. A newer version gives store_newer.
// Only the archive is different: its error is a part of the loaded history, the
// tasks of tasks.jsonl still count, and that file still takes new tasks.

import type { Stats } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import {
  DAYS_MAX_MODELS,
  EARLIEST_TIME_MS,
  type ErrorRecord,
  MADE_INCOMPLETE_WAIT_MS,
  MAX_FEATURES,
  MAX_TAGS,
  providerOf,
  type Result,
  STORE_VERSION,
  SYNC_MAX_BYTES,
  SYNC_MAX_FOLDERS,
  SYNC_MAX_OPEN_ITEMS,
  SYNC_MAX_WINDOWS,
  SYNC_PATH_MAX_CHARS,
  SLOT_MS,
  TASK_FREEZE_DELAY_MS,
  TASK_HISTORY_KEEP,
  TASK_HISTORY_MAX,
  TASK_HISTORY_MAX_AGE_DAYS,
  TASK_HISTORY_TOTAL_MAX,
  TOKEN_BUCKETS,
  type TokenRecord,
  asRow,
  compareText,
  err,
  errorRecord,
  familyOf,
  folderKey,
  isFeatureName,
  isLabel,
  isMadeLabel,
  isRegistryId,
  type RegistryId,
  ok,
  parseJson,
  rawTokens,
  sanitizeFeature,
  sanitizeModel,
  sanitizeTime,
  transcriptIds,
  windowId,
} from "./core.ts";
import {
  type BucketRow,
  type Calibration,
  NO_PERIOD_SLOTS,
  PERIOD_NAMES,
  type PeriodName,
  type PeriodSlots,
  type TokenTotals,
  addColumns,
  loadBucketRows,
  newColumns,
  within,
} from "./analysis.ts";
import { pctOfWeek } from "./estimator.ts";
import { type CollectError, refreshCollectLock, withCollectLock } from "./collect.ts";
import { TASK_PRICE_ROUTES, needsDayMix, taskDayBounds, taskDayMix } from "./convert-tasks.ts";
import {
  type FsDeps, type Lock, defaultDeps, fsyncDir, isOwnPrivateFile, linkFileExclusive, lstatEntry,
  removeFile, renameFile, safeReadBytes, stageAtomic, writeAtomic,
} from "./fsafe.ts";
import type { Zone } from "./periods.ts";
import { costOf, costOfFamily, flatTotals, isPriceRoute, type PriceRoute, tokensFromColumns } from "./prices.ts";
import { UNKNOWN_FOLDER } from "./sources.ts";
import {
  DAY_MS,
  FILE_CAPS,
  type Provider,
  type StoreError,
  failure,
  horizonStartMs,
  isCount,
  isSubscriptionRoute,
  loadDayRows,
  openVersioned,
  readJson,
} from "./store.ts";

// ---------------------------------------------------------------------------
// Names and limits
// ---------------------------------------------------------------------------

export const TASK_WINDOWS_FILE = "windows.json";
export const TASK_HISTORY_FILE = "tasks.jsonl";
export const TASK_ARCHIVE_FILE = "tasks-archive.jsonl";
export const SHARE_NOT_READY_LABEL = "not ready yet";

// The second share shows from this part of the task's weighted tokens on.
const SECOND_SHARE_MIN_FRACTION = 0.1;

const FOLDER_KEY_PATTERN = /^[A-Za-z0-9-]{1,200}$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Tags = Readonly<Record<string, string>>;

// Numbers by name, such as a size or a count. At most MAX_FEATURES, each a valid
// feature name with a value from 0 to 1e12.
export type Features = Readonly<Record<string, number>>;

export interface TaskWindow {
  readonly source?: string;
  readonly label: string;
  // Epoch milliseconds.
  readonly start: number;
  // Epoch milliseconds, or null while the task is open.
  readonly end: number | null;
  readonly folderKeys: readonly string[];
  // Only made windows have a separate time range per folder.
  readonly folderTimes?: ReadonlyMap<string, { readonly start: number; readonly end: number | null }>;
  readonly tags: Tags;
  readonly features: Features;
}

export interface OpenItem {
  readonly source?: string;
  readonly key: string;
  readonly tags: Tags;
  readonly features: Features;
}

export interface Refused {
  readonly windows: number;
  readonly open: number;
  // Bad features of the windows and items that were kept.
  readonly features: number;
}

// Folder keys that two or more different paths of one sync input gave. The rows
// of those folders merge. It holds no path and no key.
export interface Collisions {
  // The number of such keys.
  readonly keys: number;
  // The labels of the stored windows that hold such a key, sorted, each once.
  readonly windows: readonly string[];
}

export interface SyncInput {
  readonly windows: readonly TaskWindow[];
  readonly open: readonly OpenItem[];
  readonly refused: Refused;
  readonly collisions: Collisions;
}

export interface SyncReport {
  readonly windows: number;
  readonly open: number;
  readonly refused: Refused;
  // Windows that ended before the horizon.
  readonly expired: number;
  readonly collisions: Collisions;
}

export interface StoredTasks {
  readonly windows: readonly TaskWindow[];
  readonly open: readonly OpenItem[];
  // Bad features that the file held. They are left out of the windows and items.
  readonly featuresRefused: number;
}

export type SubscriptionTotals = Readonly<Record<Provider, TokenTotals>>;

type ModelColumns = ReadonlyMap<string, readonly number[]>;
export type TaskModels = Readonly<Partial<Record<PriceRoute, ModelColumns>>>;

// Weighted tokens inside today, the week and the month.
export type PeriodWeighted = Readonly<Record<PeriodName, number>>;

export type SubscriptionPeriods = Readonly<Record<Provider, PeriodWeighted>>;

interface RouteUsage {
  readonly total: TokenTotals;
  readonly periods: PeriodWeighted;
}

export interface WindowUsage {
  readonly window: TaskWindow;
  readonly totals: SubscriptionTotals;
  readonly models?: TaskModels;
  // The weighted tokens of the window inside each period, split like `totals`.
  readonly periods: SubscriptionPeriods;
  /** Proxy use is measured apart from the quota and estimate inputs. */
  readonly routes: { readonly proxy: RouteUsage; readonly kimi?: TokenTotals };
  // The window split at least one row with another window.
  readonly shared: boolean;
}

// One frozen task. It has no session id, no path and no folder key.
export interface TaskEntry {
  readonly label: string;
  readonly tags: Tags;
  readonly start: number;
  readonly end: number;
  readonly shared: boolean;
  readonly totals: SubscriptionTotals;
  readonly routes: { readonly proxy: TokenTotals; readonly kimi?: TokenTotals };
  readonly features: Features;
  readonly models?: TaskModels;
  readonly models_from?: "days";
}

// One history file with all its lines, in the order of the file.
export interface HistoryFile {
  readonly entries: readonly TaskEntry[];
  // Bad features that the file held. They are left out of the entries.
  readonly featuresRefused: number;
}

type HistoryIdentity = Readonly<Pick<Stats, "dev" | "ino" | "size" | "mtimeMs">> | "missing" | "unknown";
type HistoryIdentities = Readonly<Record<typeof TASK_HISTORY_FILE | typeof TASK_ARCHIVE_FILE, HistoryIdentity>>;

export interface TaskHistory {
  // The newest tasks of both files, each task once. With an archive, sorted by end.
  readonly entries: readonly TaskEntry[];
  // The sum of both files.
  readonly featuresRefused: number;
  readonly recent: HistoryFile;
  // Empty if the archive is missing or cannot be read.
  readonly archive: HistoryFile;
  readonly archiveError: "store_corrupt" | "store_newer" | null;
  readonly identities: HistoryIdentities;
}

export interface FreezeInput {
  readonly windows: readonly TaskWindow[];
  readonly history: readonly TaskEntry[];
  readonly rows: readonly BucketRow[];
  readonly nowMs: number;
  readonly attributionOnly?: ReadonlySet<TaskWindow>;
  readonly madeIncomplete?: boolean;
}

export interface FreezeReport {
  readonly frozen: number;
  // Entries in the history after the call.
  readonly total: number;
}

export interface FreezeOptions {
  readonly lock?: Lock;
  readonly conversionZone?: Zone;
  // An incomplete scan permits conversion only before this local day.
  readonly conversionBefore?: string;
  readonly extraWindows?: readonly TaskWindow[];
  // These windows still split rows but cannot freeze again.
  readonly attributionOnly?: ReadonlySet<TaskWindow>;
  readonly madeIncomplete?: boolean;
  // Use the inputs from the same collect pass under its lock.
  readonly preloaded?: {
    readonly windows: StoredTasks;
    readonly history: TaskHistory;
    readonly rows: readonly BucketRow[];
  };
}

export interface FreezeResult extends FreezeReport {
  readonly history: readonly TaskEntry[];
  readonly conversionNote?: string;
  readonly conversionWaiting?: number;
  // Refusals in the files that the pass did not write.
  readonly featuresRefused: { readonly windows: number; readonly history: number };
}

export type ShareValue =
  | { readonly ready: true; readonly pct: number }
  | { readonly ready: false; readonly label: typeof SHARE_NOT_READY_LABEL };

export interface TaskShare {
  readonly provider: Provider;
  readonly weighted: number;
  // The five columns added with no weight.
  readonly raw: number;
  // The subscription with the most weighted tokens of the task.
  readonly main: boolean;
  // The main share, or a share with a tenth or more of the task's weighted tokens.
  readonly shown: boolean;
  // The part of the subscription's week, in percent.
  readonly share: ShareValue;
}

export interface EstimateInput {
  readonly subscription: RegistryId;
  readonly items: readonly OpenItem[];
  readonly refused: number;
  // The bad features of the kept items only.
  readonly featuresRefused: number;
}

// ---------------------------------------------------------------------------
// Parse at the boundary
// ---------------------------------------------------------------------------

type Row = Readonly<Record<string, unknown>>;

function usageError(): Result<never, ErrorRecord> {
  return err(errorRecord("usage_error"));
}

// The envelope: within the byte limit, valid JSON, an object.
function parseBody(text: string): Result<Row, ErrorRecord> {
  if (Buffer.byteLength(text, "utf8") > SYNC_MAX_BYTES) return usageError();
  const parsed = parseJson(text);
  const body = parsed.ok ? asRow(parsed.value) : null;
  return body === null ? usageError() : ok(body);
}

// A missing list is empty. A list that is not an array, or is over its limit, is null.
function listOf(value: unknown, limit: number): readonly unknown[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.length <= limit ? (value as unknown[]) : null;
}

function parseTags(value: unknown): Tags | null {
  const row = asRow(value);
  if (row === null) return null;
  const keys = Object.keys(row);
  if (keys.length > MAX_TAGS) return null;
  const entries: Array<readonly [string, string]> = [];
  for (const key of keys) {
    const tagValue = row[key];
    if (!isLabel(key) || !isLabel(tagValue)) return null;
    entries.push([key, tagValue]);
  }
  return Object.fromEntries(entries);
}

// A parsed value and the number of bad features that were left out of it.
interface Parsed<T> {
  readonly item: T;
  readonly featuresRefused: number;
}

// A missing value has no features. Each bad entry is refused on its own and
// counted: a bad name, a bad number, or a good one past MAX_FEATURES. A value
// that is not an object is refused as one entry. The rest of the row stays.
function parseFeatures(value: unknown): Parsed<Features> {
  if (value === undefined) return { item: {}, featuresRefused: 0 };
  const row = asRow(value);
  if (row === null) return { item: {}, featuresRefused: 1 };
  const entries: Array<readonly [string, number]> = [];
  let refused = 0;
  for (const name of Object.keys(row)) {
    const number = sanitizeFeature(row[name]);
    if (!isFeatureName(name) || !number.ok || entries.length >= MAX_FEATURES) {
      refused += 1;
      continue;
    }
    entries.push([name, number.value]);
  }
  return { item: Object.fromEntries(entries), featuresRefused: refused };
}

function parseOpenItem(value: unknown, stored = false): Parsed<OpenItem> | null {
  const row = asRow(value);
  if (row === null) return null;
  const key = row["key"];
  const source = stored ? row["source"] : undefined;
  const tags = parseTags(row["tags"]);
  const features = parseFeatures(row["features"]);
  if (!isLabel(key) || tags === null || (source !== undefined && !isLabel(source))) return null;
  if (!stored && (isMadeLabel(key) || Object.hasOwn(tags, "made"))) return null;
  return {
    item: { key, tags, features: features.item, ...(source === undefined ? {} : { source }) },
    featuresRefused: features.featuresRefused,
  };
}

// A folder of a sync input: its clean path and its key. The path is kept only
// for the collision check, and never leaves parseSyncInput.
interface Folder {
  readonly path: string;
  readonly key: string;
}

// A parsed window with the folders it came from.
interface WindowDraft {
  readonly window: TaskWindow;
  readonly folders: readonly Folder[];
}

// An absolute path as a folder. The root folder would match nothing, so it is refused.
function folderOfPath(path: unknown): Folder | null {
  if (typeof path !== "string" || path.length === 0 || path.length > SYNC_PATH_MAX_CHARS) return null;
  if (!isAbsolute(path)) return null;
  const clean = normalize(path);
  const trimmed = clean.length > 1 && clean.endsWith("/") ? clean.slice(0, -1) : clean;
  return trimmed === "/" ? null : { path: trimmed, key: folderKey(trimmed) };
}

function foldersOf(value: unknown): readonly Folder[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > SYNC_MAX_FOLDERS) return null;
  const folders: Folder[] = [];
  for (const path of value as unknown[]) {
    const folder = folderOfPath(path);
    if (folder === null) return null;
    folders.push(folder);
  }
  return folders;
}

function parseWindow(value: unknown, nowMs: number): Parsed<WindowDraft> | null {
  const row = asRow(value);
  if (row === null) return null;
  const label = row["label"];
  const start = sanitizeTime(row["start"], nowMs);
  const rawEnd = row["end"];
  const end = rawEnd === undefined || rawEnd === null ? ok(null) : sanitizeTime(rawEnd, nowMs);
  const tags = parseTags(row["tags"]);
  const features = parseFeatures(row["features"]);
  const folders = foldersOf(asRow(row["match"])?.["folders"]);
  if (!isLabel(label) || !start.ok || !end.ok || tags === null || folders === null) return null;
  if (isMadeLabel(label) || Object.hasOwn(tags, "made")) return null;
  if (end.value !== null && end.value <= start.value) return null;
  const folderKeys = [...new Set(folders.map((folder) => folder.key))];
  return {
    item: {
      window: { label, start: start.value, end: end.value, folderKeys, tags, features: features.item },
      folders,
    },
    featuresRefused: features.featuresRefused,
  };
}

// A window that sync stores: an open one, or one that ended inside the horizon.
function isLive(window: TaskWindow, horizon: number): boolean {
  return window.end === null || window.end >= horizon;
}

// The keys that two or more different paths gave, over the windows that sync
// stores, and the labels of the windows that hold one. A window that ended before
// the horizon gets no rows, so it takes no part. The input has at most
// SYNC_MAX_WINDOWS windows of SYNC_MAX_FOLDERS folders each, so the loops are bounded.
function collisionsOf(all: readonly WindowDraft[], horizon: number): Collisions {
  const drafts = all.filter(({ window }) => isLive(window, horizon));
  const pathsByKey = new Map<string, Set<string>>();
  for (const { folders } of drafts) {
    for (const { key, path } of folders) {
      const paths = pathsByKey.get(key) ?? new Set<string>();
      paths.add(path);
      pathsByKey.set(key, paths);
    }
  }
  const colliding = new Set([...pathsByKey].filter(([, paths]) => paths.size > 1).map(([key]) => key));
  const labels = drafts
    .filter(({ window }) => window.folderKeys.some((key) => colliding.has(key)))
    .map(({ window }) => window.label);
  return { keys: colliding.size, windows: [...new Set(labels)].sort() };
}

// The one warning line of a sync with a collision, or null when there is none.
// It names the windows by their labels only: no path and no key.
export function collisionWarning(collisions: Collisions): string | null {
  if (collisions.keys === 0) return null;
  const count = collisions.keys === 1 ? "1 folder key comes" : `${collisions.keys} folder keys come`;
  return (
    `tokenmeter: warning: ${count} from 2 or more different paths (windows ${collisions.windows.join(", ")}). ` +
    'Their rows merge. See https://github.com/dean0x/tokenmeter/blob/main/docs/estimates.md#the-folder-match\n'
  );
}

export { windowId } from "./core.ts";

interface Kept<T> {
  readonly kept: readonly T[];
  readonly refused: number;
  // The bad features of the kept entries only.
  readonly featuresRefused: number;
}

// Keeps the first entry of each id. A bad entry or a repeat is refused and counted.
function keepValid<T>(
  raws: readonly unknown[],
  parse: (raw: unknown) => Parsed<T> | null,
  idOf: (item: T) => string,
): Kept<T> {
  const seen = new Set<string>();
  const kept: T[] = [];
  let refused = 0;
  let featuresRefused = 0;
  for (const raw of raws) {
    const parsed = parse(raw);
    const id = parsed === null ? null : idOf(parsed.item);
    if (parsed === null || id === null || seen.has(id)) {
      refused += 1;
      continue;
    }
    seen.add(id);
    kept.push(parsed.item);
    featuresRefused += parsed.featuresRefused;
  }
  return { kept, refused, featuresRefused };
}

export function parseSyncInput(text: string, nowMs: number): Result<SyncInput, ErrorRecord> {
  const body = parseBody(text);
  if (!body.ok) return body;
  const windows = listOf(body.value["windows"], SYNC_MAX_WINDOWS);
  const open = listOf(body.value["open"], SYNC_MAX_OPEN_ITEMS);
  if (windows === null || open === null) return usageError();
  const keptWindows = keepValid(
    windows,
    (raw) => parseWindow(raw, nowMs),
    ({ window }) => windowId(window.label, window.start),
  );
  const keptOpen = keepValid(open, parseOpenItem, (item) => item.key);
  return ok({
    windows: keptWindows.kept.map(({ window }) => window),
    open: keptOpen.kept,
    refused: {
      windows: keptWindows.refused,
      open: keptOpen.refused,
      features: keptWindows.featuresRefused + keptOpen.featuresRefused,
    },
    collisions: collisionsOf(keptWindows.kept, horizonStartMs(nowMs)),
  });
}

export function parseEstimateInput(text: string): Result<EstimateInput, ErrorRecord> {
  const body = parseBody(text);
  if (!body.ok) return body;
  const subscription = body.value["subscription"] ?? "claude";
  const items = listOf(body.value["items"], SYNC_MAX_OPEN_ITEMS);
  if (!isRegistryId(subscription) || items === null) return usageError();
  const keptItems = keepValid(items, parseOpenItem, (item) => item.key);
  return ok({
    subscription,
    items: keptItems.kept,
    refused: keptItems.refused,
    featuresRefused: keptItems.featuresRefused,
  });
}

// ---------------------------------------------------------------------------
// Store files
// ---------------------------------------------------------------------------

function isStoredTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= EARLIEST_TIME_MS;
}

function parseStoredWindow(value: unknown): Parsed<TaskWindow> | null {
  const row = asRow(value);
  if (row === null) return null;
  const { label, start, end, folderKeys, source } = row;
  const tags = parseTags(row["tags"]);
  const features = parseFeatures(row["features"]);
  if (!isLabel(label) || tags === null || !isStoredTime(start) || (source !== undefined && !isLabel(source))) return null;
  if (end !== null && (!isStoredTime(end) || end <= start)) return null;
  const keysOk =
    Array.isArray(folderKeys) &&
    folderKeys.length >= 1 &&
    folderKeys.length <= SYNC_MAX_FOLDERS &&
    folderKeys.every((key) => typeof key === "string" && FOLDER_KEY_PATTERN.test(key));
  if (!keysOk) return null;
  return {
    item: { label, start, end, folderKeys: folderKeys as string[], tags, features: features.item, ...(source === undefined ? {} : { source }) },
    featuresRefused: features.featuresRefused,
  };
}

// All entries must be valid. A list over its limit is not valid.
function parseAll<T>(
  value: unknown,
  limit: number,
  parse: (raw: unknown) => Parsed<T> | null,
): { readonly items: T[]; readonly featuresRefused: number } | null {
  if (!Array.isArray(value) || value.length > limit) return null;
  const items: T[] = [];
  let featuresRefused = 0;
  for (const raw of value as unknown[]) {
    const parsed = parse(raw);
    if (parsed === null) return null;
    items.push(parsed.item);
    featuresRefused += parsed.featuresRefused;
  }
  return { items, featuresRefused };
}

export function loadTaskWindows(dataDir: string, deps: FsDeps = defaultDeps()): Result<StoredTasks, StoreError> {
  const read = readJson(dataDir, TASK_WINDOWS_FILE, FILE_CAPS.windows, deps);
  if (!read.ok) return read;
  if (read.value === undefined) return ok({ windows: [], open: [], featuresRefused: 0 });
  const body = openVersioned(TASK_WINDOWS_FILE, read.value);
  if (!body.ok) return body;
  const windows = parseAll(body.value["windows"], SYNC_MAX_WINDOWS, parseStoredWindow);
  const open = parseAll(body.value["open"], SYNC_MAX_OPEN_ITEMS, (raw) => parseOpenItem(raw, true));
  if (windows === null || open === null) return failure("store_corrupt", TASK_WINDOWS_FILE);
  return ok({
    windows: windows.items,
    open: open.items,
    featuresRefused: windows.featuresRefused + open.featuresRefused,
  });
}

function columnsOf(totals: TokenRecord): number[] {
  return TOKEN_BUCKETS.map((bucket) => totals[bucket]);
}

// Include the newline in the budget for each archive line.
const TASK_LINE_MAX_BYTES = Math.floor(FILE_CAPS.tasksArchive / TASK_HISTORY_TOTAL_MAX);

function entryBody(entry: TaskEntry) {
  return {
    version: STORE_VERSION,
    label: entry.label,
    tags: entry.tags,
    start: entry.start,
    end: entry.end,
    shared: entry.shared,
    claude: columnsOf(entry.totals.claude),
    codex: columnsOf(entry.totals.codex),
    proxy: columnsOf(entry.routes.proxy),
    ...(entry.routes.kimi === undefined ? {} : { kimi: columnsOf(entry.routes.kimi) }),
    features: entry.features,
  };
}

function encodeEntry(entry: TaskEntry): string {
  const { models, models_from } = entry;
  const body = entryBody(entry);
  const source = models_from === undefined ? {} : { models_from };
  if (models === undefined) return JSON.stringify({ ...body, ...source });
  const saved: Partial<Record<PriceRoute, Record<string, readonly number[]>>> = {};
  for (const route of TASK_PRICE_ROUTES) {
    const rows = models[route];
    if (rows === undefined) continue;
    const fields: Record<string, readonly number[]> = Object.create(null);
    for (const [name, columns] of rows) fields[name] = columns;
    saved[route] = fields;
  }
  return JSON.stringify({ ...body, models: saved, ...source });
}

function pricedTotals(route: PriceRoute, columns: readonly number[], models?: ModelColumns): TokenTotals {
  return { ...tokensFromColumns(columns), weighted: costOf(route, columns, models) };
}

// Fit the saved rows first. Both the freeze and the next read use that same mix.
export function withTaskModels(entry: TaskEntry, models: TaskModels, modelsFrom = entry.models_from): TaskEntry {
  return fitTaskModels(entry, models, modelsFrom).entry;
}

function fitTaskModels(entry: TaskEntry, models: TaskModels, modelsFrom: TaskEntry["models_from"]) {
  const kept: Partial<Record<PriceRoute, Map<string, readonly number[]>>> = {};
  const ranked: Array<{ target: Map<string, readonly number[]>; name: string; columns: readonly number[]; cost: number }> = [];
  for (const route of TASK_PRICE_ROUTES) {
    const rows = models[route];
    if (rows === undefined) continue;
    const target = new Map<string, readonly number[]>();
    kept[route] = target;
    for (const [name, columns] of rows) {
      if (name !== "other") ranked.push({ target, name, columns, cost: costOfFamily(route, name, columns) });
    }
  }
  ranked.sort((a, b) => b.cost - a.cost || compareText(a.name, b.name));
  const fitted = { ...entry, models: kept, ...(modelsFrom === undefined ? {} : { models_from: modelsFrom }) };
  // Try the whole mix first, but do not encode a wide mix just to cut it.
  let line: string | null = null;
  if (ranked.length <= DAYS_MAX_MODELS) {
    for (const { target, name, columns } of ranked) target.set(name, columns);
    line = encodeEntry(fitted);
    if (Buffer.byteLength(line) + 1 > TASK_LINE_MAX_BYTES) {
      for (const target of Object.values(kept)) target.clear();
      line = null;
    }
  }
  if (line === null) {
    let room = TASK_LINE_MAX_BYTES - 1 - Buffer.byteLength(encodeEntry(fitted));
    for (const { target, name, columns } of ranked) {
      // The pair uses the same bytes as the field, plus two brackets.
      const bytes = Buffer.byteLength(JSON.stringify([name, columns])) - 2 + (target.size === 0 ? 0 : 1);
      if (bytes > room) break;
      target.set(name, columns);
      room -= bytes;
    }
    line = encodeEntry(fitted);
    if (Buffer.byteLength(line) + 1 > TASK_LINE_MAX_BYTES) line = null;
  }
  const claude = pricedTotals("claude", columnsOf(entry.totals.claude), kept.claude);
  const codex = pricedTotals("codex", columnsOf(entry.totals.codex), kept.codex);
  return { entry: { ...fitted, totals: { claude, codex } }, line };
}

function entryLine(entry: TaskEntry): string {
  const line = encodeEntry(entry);
  // A hand-written line can grow when missing base fields are added.
  return entry.models !== undefined && Buffer.byteLength(line) + 1 > TASK_LINE_MAX_BYTES
    ? encodeEntry(withTaskModels(entry, entry.models)) : line;
}

function parseColumns(value: unknown): readonly number[] | null {
  const columns: readonly unknown[] | null = Array.isArray(value) ? value : null;
  return columns !== null && columns.length === TOKEN_BUCKETS.length && columns.every(isCount) ? columns : null;
}

function checkedModelRows(rows: Iterable<readonly [string, unknown]>, total: readonly number[]): ModelColumns | undefined {
  const rest = [...total];
  const parsed = new Map<string, readonly number[]>();
  for (const [name, rawColumns] of rows) {
    if (name === "other" || name !== sanitizeModel(name) || name !== name.toLowerCase() || name.includes("/")) return undefined;
    const columns = parseColumns(rawColumns);
    if (columns === null || !columns.some((count) => count > 0)) return undefined;
    for (let i = 0; i < columns.length; i += 1) {
      const left = (rest[i] ?? 0) - columns[i]!;
      if (left < 0) return undefined;
      rest[i] = left;
    }
    parsed.set(name, columns);
  }
  return parsed;
}

function parseModels(value: unknown, totals: Readonly<Record<PriceRoute, readonly number[]>>): TaskModels | undefined {
  const body = asRow(value);
  if (body === null) return undefined;
  const models: Partial<Record<PriceRoute, ModelColumns>> = {};
  for (const [route, rawRows] of Object.entries(body)) {
    if (!isPriceRoute(route)) return undefined;
    const rows = asRow(rawRows);
    if (rows === null) return undefined;
    const parsed = checkedModelRows(Object.entries(rows), totals[route]);
    if (parsed === undefined) return undefined;
    models[route] = parsed;
  }
  return models;
}

const ZERO_TOTALS: TokenTotals = { ...tokensFromColumns([]), weighted: 0 };

// A line holds raw columns only. The weighted value is worked out from them, so
// a change of the weights cannot leave an old value in the history.
function parseEntryLine(file: string, line: string): Result<Parsed<TaskEntry>, StoreError> {
  const parsed = parseJson(line);
  if (!parsed.ok) return failure("store_corrupt", file);
  const body = openVersioned(file, parsed.value);
  if (!body.ok) return body;
  const { label, start, end, shared } = body.value;
  const tags = parseTags(body.value["tags"]);
  const features = parseFeatures(body.value["features"]);
  const claude = parseColumns(body.value["claude"]);
  const codex = parseColumns(body.value["codex"]);
  const proxy = body.value["proxy"] === undefined ? [] : parseColumns(body.value["proxy"]);
  const kimi = body.value["kimi"] === undefined ? undefined : parseColumns(body.value["kimi"]);
  const valid =
    isLabel(label) &&
    tags !== null &&
    isStoredTime(start) &&
    isStoredTime(end) &&
    end > start &&
    typeof shared === "boolean" &&
    claude !== null &&
    codex !== null &&
    proxy !== null && kimi !== null;
  if (!valid) return failure("store_corrupt", file);
  const models = Object.hasOwn(body.value, "models") && Buffer.byteLength(line) + 1 <= TASK_LINE_MAX_BYTES
    ? parseModels(body.value["models"], { claude, codex }) : undefined;
  const totals = { claude: pricedTotals("claude", claude, models?.claude), codex: pricedTotals("codex", codex, models?.codex) };
  return ok({
    item: { label, tags, start, end, shared, totals, features: features.item,
      routes: { proxy: flatTotals(proxy), ...(kimi === undefined ? {} : { kimi: flatTotals(kimi) }) },
      ...(models === undefined ? {} : { models }),
      // An unknown source cannot make the rows exact.
      ...(Object.hasOwn(body.value, "models_from") ? { models_from: "days" } : {}),
    },
    featuresRefused: features.featuresRefused,
  });
}

interface HistorySource {
  readonly name: keyof HistoryIdentities;
  readonly maxBytes: number;
  readonly maxLines: number;
}

const RECENT_SOURCE: HistorySource = { name: TASK_HISTORY_FILE, maxBytes: FILE_CAPS.tasks, maxLines: TASK_HISTORY_MAX };
const ARCHIVE_SOURCE: HistorySource = { name: TASK_ARCHIVE_FILE, maxBytes: FILE_CAPS.tasksArchive, maxLines: TASK_HISTORY_TOTAL_MAX };
const NO_HISTORY: HistoryFile = { entries: [], featuresRefused: 0 };

function historyIdentity(path: string): HistoryIdentity {
  const stat = lstatEntry(path);
  if (!stat.ok) return stat.error.sys === "ENOENT" ? "missing" : "unknown";
  const { dev, ino, size, mtimeMs } = stat.value;
  return { dev, ino, size, mtimeMs };
}

function sameIdentity(current: HistoryIdentity, expected: HistoryIdentity): boolean {
  if (expected === "missing") return current === "missing";
  return typeof expected === "object" && typeof current === "object" &&
    current.dev === expected.dev && current.ino === expected.ino &&
    current.size === expected.size && current.mtimeMs === expected.mtimeMs;
}

function sameHistoryIdentity(path: string, expected: HistoryIdentity): boolean {
  return sameIdentity(historyIdentity(path), expected);
}

function readHistoryFile(
  path: string, { name, maxBytes, maxLines }: HistorySource, deps: FsDeps,
): Result<HistoryFile, StoreError> {
  const read = safeReadBytes(path, maxBytes, deps);
  if (!read.ok) return read.error.code === "not_found" ? ok(NO_HISTORY) : failure("store_corrupt", name);
  // A short read can end at a complete line. Never rewrite just that prefix.
  if (read.value.bytes.length !== read.value.size) return failure("store_corrupt", name);
  const text = new TextDecoder().decode(read.value.bytes);
  // A full file has one part for each line and an empty one after its last newline.
  // With one part more, the split can hide the end of the file, so refuse it.
  const parts = text.split("\n", maxLines + 2);
  const lines = parts.filter((line) => line !== "");
  if (parts.length > maxLines + 1 || lines.length > maxLines) return failure("store_corrupt", name);
  const entries: TaskEntry[] = [];
  let featuresRefused = 0;
  for (const line of lines) {
    const parsed = parseEntryLine(name, line);
    if (!parsed.ok) return parsed;
    entries.push(parsed.value.item);
    featuresRefused += parsed.value.featuresRefused;
  }
  return ok({ entries, featuresRefused });
}

function entryId({ label, start }: TaskEntry): string {
  return windowId(label, start);
}

// A sync can supply the same tags and features in a different key order.
// Sort only for the copy check. Keep the original order on disk.
function orderedFields<T>(fields: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(fields).sort(([a], [b]) => compareText(a, b)));
}

// How an archive entry matches its copy in tasks.jsonl, the best match first: the
// same content, the same end, or only the same label and start.
const COPY_KEYS: ReadonlyArray<(entry: TaskEntry) => string> = [
  (entry) => JSON.stringify(entryBody({ ...entry, tags: orderedFields(entry.tags), features: orderedFields(entry.features) })),
  (entry) => `${entryId(entry)}|${entry.end}`,
  entryId,
];

function takeOne(counts: Map<string, number>, key: string): boolean {
  const count = counts.get(key) ?? 0;
  if (count > 0) counts.set(key, count - 1);
  return count > 0;
}

// The archive entries that have no copy in tasks.jsonl. Each entry of tasks.jsonl
// takes at most one archive entry with its label and start, so a second real task
// with the same label and start stays.
function withoutCopies(archive: readonly TaskEntry[], recent: readonly TaskEntry[]): readonly TaskEntry[] {
  const recentIds = new Set(recent.map(entryId));
  let copies = archive.filter((entry) => recentIds.has(entryId(entry)));
  if (copies.length === 0) return archive;
  const inBoth = new Set(copies.map(entryId));
  let open = recent.filter((entry) => inBoth.has(entryId(entry)));
  for (const keyOf of COPY_KEYS) {
    const counts = new Map<string, number>();
    for (const key of open.map(keyOf)) counts.set(key, (counts.get(key) ?? 0) + 1);
    copies = copies.filter((entry) => !takeOne(counts, keyOf(entry)));
    // What is left in the counts found no match in this round.
    open = open.filter((entry) => takeOne(counts, keyOf(entry)));
  }
  const kept = new Set(copies);
  return archive.filter((entry) => !inBoth.has(entryId(entry)) || kept.has(entry));
}

// The one list that counts. With no archive, it is tasks.jsonl in its own order.
// At an equal end, an archive entry comes first.
function mergeHistory(archive: readonly TaskEntry[], recent: readonly TaskEntry[]): readonly TaskEntry[] {
  if (archive.length === 0) return recent;
  return [...withoutCopies(archive, recent), ...recent].sort((a, b) => a.end - b.end).slice(-TASK_HISTORY_TOTAL_MAX);
}

function archiveErrorOf(read: Result<HistoryFile, StoreError>): TaskHistory["archiveError"] {
  if (read.ok) return null;
  return read.error.code === "store_newer" ? "store_newer" : "store_corrupt";
}

// Read tasks.jsonl first. A task moves only to the archive, so a read with no lock
// can see a moved task in both files, but never in none.
export function loadTaskHistory(dataDir: string, deps: FsDeps = defaultDeps()): Result<TaskHistory, StoreError> {
  const recentPath = join(dataDir, TASK_HISTORY_FILE);
  const recentIdentity = historyIdentity(recentPath);
  const recent = readHistoryFile(recentPath, RECENT_SOURCE, deps);
  if (!recent.ok) return recent;
  const archivePath = join(dataDir, TASK_ARCHIVE_FILE);
  const archiveIdentity = historyIdentity(archivePath);
  const read = readHistoryFile(archivePath, ARCHIVE_SOURCE, deps);
  const archive = read.ok ? read.value : NO_HISTORY;
  return ok({
    entries: mergeHistory(archive.entries, recent.value.entries),
    featuresRefused: recent.value.featuresRefused + archive.featuresRefused,
    recent: recent.value,
    archive,
    archiveError: archiveErrorOf(read),
    identities: { [TASK_HISTORY_FILE]: recentIdentity, [TASK_ARCHIVE_FILE]: archiveIdentity },
  });
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

function replaceSource<T extends { readonly source?: string }>(
  existing: readonly T[], incoming: readonly T[], source: string | undefined,
): readonly T[] {
  return [
    ...existing.filter((entry) => entry.source !== source),
    ...(source === undefined ? incoming : incoming.map((entry) => ({ ...entry, source }))),
  ];
}

// Read the existing file first. Do not overwrite a damaged or newer file.
function applySync(
  lock: Lock, dataDir: string, text: string, nowMs: number, deps: FsDeps, source: string | undefined,
): Result<SyncReport, ErrorRecord> {
  const parsed = parseSyncInput(text, nowMs);
  if (!parsed.ok) return parsed;
  const input = parsed.value;
  const { refused } = input;
  if (source !== undefined && refused.windows + refused.open + refused.features > 0) return usageError();
  const existing = loadTaskWindows(dataDir, deps);
  if (!existing.ok) return err(errorRecord(existing.error.code));
  const horizon = horizonStartMs(nowMs);
  const live = input.windows.filter((w) => isLive(w, horizon));
  const windows = replaceSource(existing.value.windows, live, source);
  const open = replaceSource(existing.value.open, input.open, source);
  if (windows.length > SYNC_MAX_WINDOWS || open.length > SYNC_MAX_OPEN_ITEMS) return err(errorRecord("store_too_large"));
  const merged = JSON.stringify({ version: STORE_VERSION, windows, open });
  if (Buffer.byteLength(merged, "utf8") > FILE_CAPS.windows) return err(errorRecord("store_too_large"));
  const held = refreshCollectLock(lock, deps);
  if (!held.ok) return err(errorRecord(held.error.code));
  const wrote = writeAtomic(join(dataDir, TASK_WINDOWS_FILE), merged, deps);
  if (!wrote.ok) return err(errorRecord("internal_error"));
  return ok({
    windows: live.length,
    open: input.open.length,
    refused,
    expired: input.windows.length - live.length,
    collisions: input.collisions,
  });
}

export function sync(
  dataDir: string,
  text: string,
  nowMs: number,
  deps: FsDeps = defaultDeps(),
  source?: string,
): Result<SyncReport, ErrorRecord> {
  if (source !== undefined && !isLabel(source)) return usageError();
  const result = withCollectLock(dataDir, deps, (lock) => applySync(lock, dataDir, text, nowMs, deps, source));
  return result.ok ? result : err(errorRecord(result.error.code));
}

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

interface RouteColumns {
  readonly total: number[];
  readonly periods: Readonly<Record<PeriodName, number[]>>;
  readonly models?: {
    readonly total: Map<string, number[]>;
    readonly periods: Readonly<Record<PeriodName, Map<string, number[]>>>;
  };
}

// Private accumulator of one attribute() call, changed in place.
interface Acc {
  readonly window: TaskWindow;
  readonly routes: Map<keyof PeriodSlots, RouteColumns>;
  kimi: number[] | null;
  shared: boolean;
}

const EMPTY_ROUTE_USAGE: RouteUsage = { total: ZERO_TOTALS, periods: { today: 0, week: 0, month: 0 } };

// Share each whole column by its model weights. Round the running share, not
// each row, so the split adds back to the original count. With no weight for a
// column its tokens stay in the rest. The share of `other` also stays there.
function modelSplitter(weights: ModelColumns, shape: readonly unknown[] = TOKEN_BUCKETS) {
  const ordered = [...weights].sort(([a], [b]) => compareText(a, b));
  const sums = shape.map(() => 0);
  const prefixes = ordered.map(([name, row]) => [name, shape.map((_, i) => {
    const next = (sums[i] ?? 0) + (row[i] ?? 0);
    sums[i] = next;
    return next;
  })] as const);
  return (columns: readonly number[]): ModelColumns => {
    const rows = new Map<string, number[]>();
    const assigned = newColumns();
    for (const [name, running] of prefixes) {
      const row = columns.map((count, i) => {
        const sum = sums[i] ?? 0;
        if (sum === 0) return 0;
        const prefix = running[i]!;
        const next = sum === count ? Math.round(prefix) : Math.round(count * (prefix / sum));
        const share = next - (assigned[i] ?? 0);
        assigned[i] = next;
        return share;
      });
      if (name !== "other" && row.some((count) => count > 0)) rows.set(name, row);
    }
    return rows;
  };
}

export function splitModelColumns(columns: readonly number[], weights: ModelColumns): ModelColumns {
  return columns.some((count) => count > 0) ? modelSplitter(weights, columns)(columns) : new Map();
}

function routeUsage(route: PriceRoute | "proxy", columns: RouteColumns | undefined): RouteUsage & { readonly models?: ModelColumns } {
  if (columns === undefined) return EMPTY_ROUTE_USAGE;
  const raw = columns.total.map(Math.round);
  const models = columns.models === undefined || !raw.some((count) => count > 0)
    ? undefined : splitModelColumns(raw, columns.models.total);
  const periodCost = (period: PeriodName): number => {
    const raw = columns.periods[period].map(Math.round);
    const weights = columns.models?.periods[period];
    return costOf(route, raw, weights === undefined ? undefined : splitModelColumns(raw, weights));
  };
  return {
    total: { ...tokensFromColumns(raw), weighted: costOf(route, raw, models) },
    periods: { today: periodCost("today"), week: periodCost("week"), month: periodCost("month") },
    ...(models === undefined ? {} : { models }),
  };
}

function addModelColumns(rows: Map<string, number[]>, name: string, tokens: TokenRecord): void {
  const columns = rows.get(name) ?? newColumns();
  addColumns(columns, tokens);
  rows.set(name, columns);
}

interface FolderMatch {
  readonly acc: Acc;
  readonly start: number;
  readonly end: number;
}

// A slot that only touches the start or the end of the range does not count.
function covers(match: FolderMatch, slotStart: number): boolean {
  return slotStart < match.end && slotStart + SLOT_MS > match.start;
}

function scaled(tokens: TokenRecord, factor: number): TokenRecord {
  return {
    input: tokens.input * factor,
    cacheWrite5m: tokens.cacheWrite5m * factor,
    cacheWrite1h: tokens.cacheWrite1h * factor,
    cacheRead: tokens.cacheRead * factor,
    output: tokens.output * factor,
  };
}

// The longest folder key that a window holds and that the row's folder key
// equals or starts with, followed by "-". The folder key has at most 200
// characters.
function longestKnownKey(byFolder: ReadonlyMap<string, readonly FolderMatch[]>, folder: string): string | null {
  if (byFolder.has(folder)) return folder;
  for (let index = folder.length - 1; index >= 1; index -= 1) {
    if (folder[index] === "-" && byFolder.has(folder.slice(0, index))) return folder.slice(0, index);
  }
  return null;
}

function roundedKimiTotals(columns: readonly number[]): TokenTotals {
  return flatTotals(columns.map(Math.round));
}

// A late session can reduce a frozen window's share of a slot. Its saved
// cost cannot change. Limit the new shares to what the group still has.
function reserveFrozen(group: readonly Acc[], history: ReadonlyMap<string, TaskEntry>): void {
  const saved = group.map(({ window }) => history.get(windowId(window.label, window.start)));
  for (const route of ["claude", "codex", "proxy", "kimi"] as const) {
    const shares = group.map((acc) => route === "kimi" ? acc.kimi : acc.routes.get(route)?.total);
    const costs = saved.map((entry) => isSubscriptionRoute(route) ? entry?.totals[route] : entry?.routes[route]);
    TOKEN_BUCKETS.forEach((bucket, column) => {
      let reserved = 0;
      let available = 0;
      for (const [i, share] of shares.entries()) {
        const amount = share?.[column] ?? 0;
        if (saved[i] === undefined) available += amount;
        else reserved += (costs[i]?.[bucket] ?? 0) - amount;
      }
      if (available === 0) return;
      const factor = Math.max(0, 1 - Math.max(0, reserved) / available);
      let sum = 0;
      for (const [i, share] of shares.entries()) {
        if (!share || saved[i] !== undefined) continue;
        const next = sum + (share[column] ?? 0) * factor;
        share[column] = Math.round(next) - Math.round(sum);
        sum = next;
      }
    });
  }
}

// Windows that can claim the same rows belong to one cost group.
class CostGroups {
  readonly #parents = new Map<Acc, Acc>();
  readonly #sizes = new Map<Acc, number>();

  #root(acc: Acc): Acc {
    for (let i = 0; i < this.#parents.size; i += 1) {
      const parent = this.#parents.get(acc);
      if (parent === undefined) break;
      const grandparent = this.#parents.get(parent);
      if (grandparent === undefined) return parent;
      this.#parents.set(acc, grandparent);
      acc = grandparent;
    }
    return acc;
  }

  join(a: Acc, b: Acc): void {
    const left = this.#root(a);
    const right = this.#root(b);
    if (left === right) return;
    const lSize = this.#sizes.get(left) ?? 1;
    const rSize = this.#sizes.get(right) ?? 1;
    const [root, child] = lSize >= rSize ? [left, right] : [right, left];
    this.#parents.set(child, root);
    this.#sizes.delete(child);
    this.#sizes.set(root, lSize + rSize);
  }

  reserve(accs: readonly Acc[], history: ReadonlyMap<string, TaskEntry>): void {
    const groups = new Map<Acc, Acc[]>();
    for (const acc of accs) {
      if (!this.#parents.has(acc) && !this.#sizes.has(acc)) continue;
      const root = this.#root(acc);
      const group = groups.get(root) ?? [];
      group.push(acc);
      groups.set(root, group);
    }
    for (const group of groups.values()) reserveFrozen(group, history);
  }
}

// A frozen task on a shorter prefix can already hold this row's cost.
function joinFrozenPrefixes(
  groups: CostGroups, longest: string, slotStart: number, first: Acc, frozenByFolder: ReadonlyMap<string, readonly FolderMatch[]>,
): void {
  if (frozenByFolder.size === 0) return;
  for (let index = longest.length - 1; index >= 1; index -= 1) {
    if (longest[index] !== "-") continue;
    for (const frozen of frozenByFolder.get(longest.slice(0, index)) ?? []) {
      if (covers(frozen, slotStart)) groups.join(first, frozen.acc);
    }
  }
}

// The tokens of each window, in the order of `windows`. A row that several
// windows match is split evenly, and each of them is marked shared. Tokens of a
// slot outside every window stay unassigned. The totals are whole tokens. The
// same split gives the weighted tokens inside each period: a row counts in a
// period when its slot is in the slot range of the period (see PeriodSlots).
export function attribute(
  windows: readonly TaskWindow[],
  rows: readonly BucketRow[],
  slots: PeriodSlots = NO_PERIOD_SLOTS,
  madeHistory?: ReadonlyMap<string, TaskEntry>,
): readonly WindowUsage[] {
  const accs = windows.map(
    (window): Acc => ({
      window,
      routes: new Map(),
      kimi: null,
      shared: false,
    }),
  );
  const byFolder = new Map<string, FolderMatch[]>();
  // Round made shares once per group, also when there is no history.
  const groups = madeHistory !== undefined || windows.some((w) => w.folderTimes !== undefined) ? new CostGroups() : null;
  const frozenByFolder = new Map<string, FolderMatch[]>();
  for (const acc of accs) {
    const { window } = acc;
    const frozen = madeHistory?.has(windowId(window.label, window.start)) === true;
    for (const key of new Set(window.folderKeys)) {
      const { start, end } = window.folderTimes?.get(key) ?? window;
      const match = { acc, start, end: end ?? Number.POSITIVE_INFINITY };
      const list = byFolder.get(key) ?? [];
      list.push(match);
      byFolder.set(key, list);
      if (frozen) {
        const saved = frozenByFolder.get(key) ?? [];
        saved.push(match);
        frozenByFolder.set(key, saved);
      }
    }
  }
  for (const row of rows) {
    const { provider } = row;
    if (provider !== "proxy" && !isSubscriptionRoute(provider)) continue;
    if (row.folderKey === UNKNOWN_FOLDER) continue;
    // A shorter key is not a fallback when no window on the longest key covers the slot.
    const key = longestKnownKey(byFolder, row.folderKey);
    if (key === null) continue;
    const slotStart = row.slot * SLOT_MS;
    const matched = byFolder.get(key)?.filter((match) => covers(match, slotStart)) ?? [];
    const first = matched[0]?.acc;
    if (first === undefined) continue;
    if (groups !== null) {
      for (let i = 1; i < matched.length; i += 1) groups.join(first, matched[i]!.acc);
      joinFrozenPrefixes(groups, key, slotStart, first, frozenByFolder);
    }
    const tokens = matched.length === 1 ? row.tokens : scaled(row.tokens, 1 / matched.length);
    const kimiRelay = provider === "proxy" && providerOf(provider, row.model) === "kimi";
    const family = isPriceRoute(provider) ? familyOf(provider, row.model) : undefined;
    const inside = PERIOD_NAMES.filter((period) => within(row.slot, slots[provider][period]));
    for (const { acc } of matched) {
      let columns = acc.routes.get(provider);
      if (columns === undefined) {
        columns = {
          total: newColumns(), periods: { today: newColumns(), week: newColumns(), month: newColumns() },
          ...(family === undefined ? {} : { models: { total: new Map(), periods: { today: new Map(), week: new Map(), month: new Map() } } }),
        };
        acc.routes.set(provider, columns);
      }
      addColumns(columns.total, tokens);
      const models = columns.models;
      if (family !== undefined && models !== undefined) addModelColumns(models.total, family, tokens);
      if (kimiRelay) addColumns(acc.kimi ??= newColumns(), tokens);
      for (const period of inside) {
        addColumns(columns.periods[period], tokens);
        if (family !== undefined && models !== undefined) addModelColumns(models.periods[period], family, tokens);
      }
      if (matched.length > 1) acc.shared = true;
    }
  }
  groups?.reserve(accs, madeHistory ?? new Map());
  return accs.map((acc) => {
    const claude = routeUsage("claude", acc.routes.get("claude"));
    const codex = routeUsage("codex", acc.routes.get("codex"));
    const models = {
      ...(claude.models === undefined ? {} : { claude: claude.models }),
      ...(codex.models === undefined ? {} : { codex: codex.models }),
    };
    return {
      window: acc.window,
      totals: { claude: claude.total, codex: codex.total },
      periods: { claude: claude.periods, codex: codex.periods },
      ...(claude.models === undefined && codex.models === undefined ? {} : { models }),
      routes: { proxy: routeUsage("proxy", acc.routes.get("proxy")), ...(acc.kimi === null ? {} : { kimi: roundedKimiTotals(acc.kimi) }) },
      shared: acc.shared,
    };
  });
}

// ---------------------------------------------------------------------------
// Freeze
// ---------------------------------------------------------------------------

// Ended more than the freeze delay ago, and not in the history yet. A reopened
// item has a new start, so it is a new window.
function dueWindows(input: Omit<FreezeInput, "rows">): readonly TaskWindow[] {
  const frozen = new Set(input.history.map((entry) => windowId(entry.label, entry.start)));
  // A made window ends one millisecond after its last row. Start the extra wait at the close.
  const delay = input.madeIncomplete ? TASK_FREEZE_DELAY_MS + MADE_INCOMPLETE_WAIT_MS - 1 : TASK_FREEZE_DELAY_MS;
  return input.windows.filter((w) => w.end !== null && input.nowMs - w.end > delay &&
    !input.attributionOnly?.has(w) && !frozen.has(windowId(w.label, w.start)));
}

function entryOf(usage: WindowUsage): TaskEntry | null {
  const { window } = usage;
  if (window.end === null) return null;
  const entry: TaskEntry = {
    label: window.label,
    tags: window.tags,
    start: window.start,
    end: window.end,
    shared: usage.shared,
    totals: usage.totals,
    routes: { proxy: usage.routes.proxy.total, ...(usage.routes.kimi === undefined ? {} : { kimi: usage.routes.kimi }) },
    features: window.features,
  };
  return usage.models === undefined ? entry : withTaskModels(entry, usage.models);
}

// The new history entries, oldest end first. The split with other windows counts
// every window known, also the open ones.
export function freezeDue(input: FreezeInput): readonly TaskEntry[] {
  const due = new Set(dueWindows(input));
  if (due.size === 0) return [];
  const entries: TaskEntry[] = [];
  const madeHistory = input.attributionOnly === undefined ? undefined
    : new Map(input.history.map((entry) => [windowId(entry.label, entry.start), entry]));
  for (const usage of attribute(input.windows, input.rows, NO_PERIOD_SLOTS, madeHistory)) {
    const entry = due.has(usage.window) ? entryOf(usage) : null;
    if (entry !== null) entries.push(entry);
  }
  return entries.sort((a, b) => a.end - b.end);
}

interface HistoryPlanInput {
  readonly recent: readonly TaskEntry[];
  // Omits copies in tasks.jsonl. Empty if the archive cannot be read.
  readonly archive: readonly TaskEntry[];
  readonly fresh: readonly TaskEntry[];
  readonly nowMs: number;
  readonly archiveReadable: boolean;
}

interface HistoryPlan {
  readonly recent: readonly TaskEntry[];
  readonly archive: readonly TaskEntry[];
  readonly writeRecent: boolean;
  readonly writeArchive: boolean;
  readonly frozen: number;
}

function byEnd(a: TaskEntry, b: TaskEntry): number {
  return a.end - b.end;
}

export function planHistory({ recent, archive, fresh, nowMs, archiveReadable }: HistoryPlanInput): HistoryPlan {
  // At a limit, a task on disk ranks ahead of a new task with the same end.
  if (!archiveReadable) {
    const keep = new Set([...fresh, ...recent].sort(byEnd).slice(-TASK_HISTORY_MAX));
    const admitted = fresh.filter((entry) => keep.has(entry));
    return { recent: admitted.length === 0 ? recent : [...recent.filter((entry) => keep.has(entry)), ...admitted].sort(byEnd),
      archive, writeRecent: admitted.length > 0, writeArchive: false, frozen: admitted.length };
  }

  const rank = [...fresh, ...archive, ...recent].sort(byEnd);
  const cutoff = (Math.floor(nowMs / DAY_MS) - TASK_HISTORY_MAX_AGE_DAYS) * DAY_MS;
  const firstProtected = rank.length - TASK_HISTORY_MAX;
  const firstEligible = rank.length - TASK_HISTORY_TOTAL_MAX;
  const keep = new Set(rank.filter((entry, i) => i >= firstProtected || (i >= firstEligible && entry.end >= cutoff)));
  const admitted = fresh.filter((entry) => keep.has(entry));
  const frozen = admitted.length;
  const old = (entry: TaskEntry): boolean => entry.end < cutoff && !keep.has(entry);
  if (recent.length + frozen <= TASK_HISTORY_MAX && !archive.some(old) && !recent.some(old)) {
    return { recent: frozen === 0 ? recent : [...recent, ...admitted].sort(byEnd),
      archive, writeRecent: frozen > 0, writeArchive: false, frozen };
  }

  const retainedArchive = archive.filter((entry) => keep.has(entry));
  const keptPool = [...admitted, ...recent.filter((entry) => keep.has(entry))].sort(byEnd);
  const cut = keptPool.length > TASK_HISTORY_MAX ? keptPool.length - TASK_HISTORY_KEEP : 0;
  const moved = keptPool.slice(0, cut);
  const archiveIds = new Set([...retainedArchive, ...moved].map(entryId));
  const staying: TaskEntry[] = [];
  for (const entry of keptPool.slice(cut)) {
    if (archiveIds.has(entryId(entry))) moved.push(entry);
    else staying.push(entry);
  }
  return { recent: staying, archive: [...retainedArchive, ...moved].sort(byEnd),
    writeRecent: true, writeArchive: true, frozen };
}

const COPY_NAMES = {
  [TASK_HISTORY_FILE]: "tasks-old-prices.jsonl",
  [TASK_ARCHIVE_FILE]: "tasks-archive-old-prices.jsonl",
} as const;
const COPY_NOTE = "Tokenmeter could not make a private copy of task history. It did not update prices in old task lines.";
const CONVERSION_WRITE_NOTE = "Tokenmeter could not complete the update of prices in old task lines. It used the task history on disk.";

function recheckHistory(dataDir: string, identities: HistoryIdentities): Result<null, CollectError> {
  for (const { name } of [RECENT_SOURCE, ARCHIVE_SOURCE]) {
    if (!sameHistoryIdentity(join(dataDir, name), identities[name])) return err({ code: "history_changed", file: name });
  }
  return ok(null);
}

function privateCopy(path: string, identities: HistoryIdentities, deps: FsDeps): boolean {
  const stat = lstatEntry(path);
  if (!stat.ok || !isOwnPrivateFile(stat.value, deps.uid)) return false;
  return !Object.values(identities).some((source) =>
    typeof source === "object" && source.dev === stat.value.dev && source.ino === stat.value.ino);
}

// Only a verified original or an existing private copy permits the rewrite.
function copyHistoryFile(
  dataDir: string, { name, maxBytes }: HistorySource, identities: HistoryIdentities, deps: FsDeps, lock: Lock,
): Result<boolean, CollectError> {
  const expected = identities[name];
  if (expected === "missing") return ok(true);
  const copy = join(dataDir, COPY_NAMES[name]);
  const existing = lstatEntry(copy);
  let staged: string | undefined;
  try {
    if (!existing.ok && existing.error.sys === "ENOENT") {
      const original = safeReadBytes(join(dataDir, name), maxBytes, deps);
      if (!original.ok || original.value.bytes.length !== original.value.size) {
        const checked = recheckHistory(dataDir, identities);
        return checked.ok ? ok(false) : checked;
      }
      if (!sameIdentity(original.value, expected)) return err({ code: "history_changed", file: name });
      const temp = stageAtomic(copy, original.value.bytes, deps);
      if (!temp.ok) return ok(false);
      staged = temp.value;
    }
    const held = refreshCollectLock(lock, deps);
    if (!held.ok) return held;
    const checked = recheckHistory(dataDir, identities);
    if (!checked.ok) return checked;
    if (staged !== undefined) {
      const linked = linkFileExclusive(staged, copy);
      if (!linked.ok && linked.error.sys !== "EEXIST") return ok(false);
      if (!removeFile(staged).ok) return ok(false);
      staged = undefined;
    }
    return ok(privateCopy(copy, identities, deps));
  } finally {
    if (staged !== undefined) removeFile(staged);
  }
}

function copyHistory(
  dataDir: string, plan: HistoryPlan, identities: HistoryIdentities, deps: FsDeps, lock: Lock,
): Result<boolean, CollectError> {
  const files = historySources(plan);
  let ready = true;
  for (const file of files) {
    const copy = copyHistoryFile(dataDir, file, identities, deps, lock);
    if (!copy.ok) return copy;
    ready = copy.value;
    if (!ready) break;
  }
  const synced = ready && fsyncDir(dataDir).ok;
  const checked = recheckHistory(dataDir, identities);
  if (!checked.ok) return checked;
  return ok(synced && copiesReady(dataDir, files, identities, deps));
}

function copiesReady(dataDir: string, files: readonly HistorySource[], identities: HistoryIdentities, deps: FsDeps): boolean {
  return files.every(({ name }) =>
    identities[name] === "missing" || privateCopy(join(dataDir, COPY_NAMES[name]), identities, deps));
}

function historySources(plan: HistoryPlan): readonly HistorySource[] {
  return plan.writeArchive ? [ARCHIVE_SOURCE, RECENT_SOURCE] : [RECENT_SOURCE];
}

// False means that a copy check failed before any rename. Only then can the
// ordinary plan still use the original file identities.
function writeHistory(
  dataDir: string, plan: HistoryPlan, identities: HistoryIdentities, deps: FsDeps, lock: Lock | undefined,
  converted?: ReadonlyMap<TaskEntry, string>,
): Result<boolean, CollectError> {
  const files = historySources(plan);
  const texts = files.map((file) => {
    const entries = file === ARCHIVE_SOURCE ? plan.archive : plan.recent;
    return entries.length === 0 ? "" : `${entries.map((entry) => converted?.get(entry) ?? entryLine(entry)).join("\n")}\n`;
  });
  for (const [i, file] of files.entries()) {
    if (Buffer.byteLength(texts[i]!, "utf8") > file.maxBytes) return failure("internal_error", file.name);
  }

  const staged = new Set<string>();
  try {
    const renames: { temp: string; target: string; file: HistorySource }[] = [];
    for (const [i, file] of files.entries()) {
      const target = join(dataDir, file.name);
      const temp = stageAtomic(target, texts[i]!, deps);
      if (!temp.ok) return failure("internal_error", file.name);
      staged.add(temp.value);
      renames.push({ temp: temp.value, target, file });
    }
    for (const [i, { temp, target, file }] of renames.entries()) {
      if (lock !== undefined) {
        const held = refreshCollectLock(lock, deps);
        if (!held.ok) return held;
      }
      // A copy can disappear while the files or the lock sync.
      const ready = converted === undefined || copiesReady(dataDir, files.slice(i), identities, deps);
      if (i === 0) {
        const checked = recheckHistory(dataDir, identities);
        if (!checked.ok) return checked;
        if (!ready) return ok(false);
      } else {
        // The archive is already new. Never retry with the old identities.
        if (!sameHistoryIdentity(target, identities[file.name])) return err({ code: "history_changed", file: file.name });
        if (!ready) return failure("internal_error", file.name);
      }
      if (!renameFile(temp, target).ok) return failure("internal_error", file.name);
      staged.delete(temp);
      // Make the archive durable before the recent file can lose a task.
      if (file === ARCHIVE_SOURCE && !fsyncDir(dataDir).ok) return failure("internal_error", ".");
    }
    return ok(true);
  } finally {
    for (const temp of staged) removeFile(temp);
  }
}

function fitConversion(entry: TaskEntry, mix: TaskModels): { entry: TaskEntry; line: string } | null {
  let fitted = fitTaskModels(entry, { ...entry.models, ...mix }, "days");
  // Never replace a route already on disk or mark a new route with no rows.
  const kept: Partial<Record<PriceRoute, ModelColumns>> = {};
  let omitted = false;
  for (const route of TASK_PRICE_ROUTES) {
    if (mix[route] === undefined) continue;
    const rows = fitted.entry.models?.[route];
    if (rows !== undefined && rows.size > 0) kept[route] = mix[route];
    else omitted = true;
  }
  if (Object.keys(kept).length === 0) return null;
  if (omitted) fitted = fitTaskModels(entry, { ...entry.models, ...kept }, "days");
  for (const route of TASK_PRICE_ROUTES) {
    const original = entry.models?.[route];
    const rows = fitted.entry.models?.[route];
    if (kept[route] !== undefined && (rows?.size ?? 0) === 0) return null;
    if (original !== undefined && (rows?.size !== original.size ||
        [...original].some(([name, columns]) => rows.get(name) !== columns))) return null;
    // The base fields came from the reader. Recheck the new columns with its bounds.
    if (rows !== undefined && checkedModelRows(rows, columnsOf(entry.totals[route])) === undefined) return null;
  }
  return fitted.line === null ? null : { entry: fitted.entry, line: fitted.line };
}

interface HistoryConversion {
  readonly recent: readonly TaskEntry[];
  readonly archive: readonly TaskEntry[];
  readonly changed: ReadonlyMap<TaskEntry, string>;
}

type WaitCheck = (entry: TaskEntry) => boolean;

function waitReport(recent: readonly TaskEntry[], archive: readonly TaskEntry[], waits: WaitCheck | undefined) {
  if (waits === undefined) return {};
  const count = [...recent, ...withoutCopies(archive, recent)].filter(waits).length;
  return count === 0 ? {} : { conversionWaiting: count };
}

function conversionRanges(history: TaskHistory, nowMs: number, zone: Zone, canFreeze: boolean, before: string | undefined) {
  const bounds = taskDayBounds(zone, nowMs);
  if (bounds === null) return null;
  type Range = NonNullable<ReturnType<typeof bounds.rangeOf>>;
  const ranges = new Map<TaskEntry, Range>();
  const permits = (range: Range) => canFreeze && (before === undefined || range[1] < before);
  const waiting = new Set<string>();
  for (const entry of [...history.recent.entries, ...history.archive.entries]) {
    const range = bounds.rangeOf(entry);
    if (range === null) continue;
    if (permits(range)) ranges.set(entry, range);
    else waiting.add(entryId(entry));
  }
  // Use task IDs so a reload can still check a task. Do not count fresh tasks.
  const waits: WaitCheck | undefined = waiting.size === 0 ? undefined : (entry) => {
    if (!waiting.has(entryId(entry))) return false;
    const range = bounds.rangeOf(entry);
    return range !== null && !permits(range);
  };
  return { bounds, ranges, waits };
}

function convertHistory(dataDir: string, history: TaskHistory, deps: FsDeps, candidates: ReturnType<typeof conversionRanges>): HistoryConversion | null {
  if (candidates === null || candidates.ranges.size === 0) return null;
  const { bounds, ranges } = candidates;
  const days = loadDayRows(dataDir, deps);
  if (!days.ok) return null;
  const mix = taskDayMix(days.value, bounds, modelSplitter);
  // Keep the line that passed the byte limit for each converted task.
  const changed = new Map<TaskEntry, string>();
  const convert = (entry: TaskEntry): TaskEntry => {
    const range = ranges.get(entry);
    if (range === undefined) return entry;
    const models: Partial<Record<PriceRoute, ModelColumns>> = {};
    for (const route of TASK_PRICE_ROUTES) {
      if (!needsDayMix(entry, route)) continue;
      const split = mix[route](range)(columnsOf(entry.totals[route]));
      if (split.size > 0) models[route] = split;
    }
    if (Object.keys(models).length === 0) return entry;
    const fitted = fitConversion(entry, models);
    if (fitted === null) return entry;
    changed.set(fitted.entry, fitted.line);
    return fitted.entry;
  };
  const recent = history.recent.entries.map(convert);
  const archive = history.archive.entries.map(convert);
  return changed.size === 0 ? null : { recent, archive, changed };
}

function conversionPlan(plan: HistoryPlan, conversion: HistoryConversion): HistoryPlan | null {
  const changedArchive = plan.archive.some((entry) => conversion.changed.has(entry));
  if (!changedArchive && !plan.recent.some((entry) => conversion.changed.has(entry))) return null;
  // If conversion alone adds an archive write, keep the physical copies too.
  return { ...plan, writeArchive: plan.writeArchive || changedArchive, writeRecent: true,
    archive: plan.writeArchive ? plan.archive : conversion.archive };
}

function saveHistory(
  dataDir: string, nowMs: number, history: TaskHistory, fresh: readonly TaskEntry[], windowsRefused: number,
  conversion: HistoryConversion | null, deps: FsDeps, lock: Lock | undefined, waits: WaitCheck | undefined,
): Result<FreezeResult, CollectError> {
  const report = (frozen: number, saved: readonly TaskEntry[], refused: number,
    recent: readonly TaskEntry[], archive: readonly TaskEntry[], note?: string): Result<FreezeResult, CollectError> =>
    ok({ frozen, total: saved.length, history: saved, featuresRefused: { windows: windowsRefused, history: refused },
      ...waitReport(recent, archive, waits), ...(note === undefined ? {} : { conversionNote: note }) });
  const written = (plan: HistoryPlan, archive: HistoryFile, alreadyFrozen = 0, note?: string) => {
    const savedArchive = plan.writeArchive ? plan.archive : archive.entries;
    return report(plan.frozen + alreadyFrozen, mergeHistory(savedArchive, plan.recent),
      plan.writeArchive ? 0 : archive.featuresRefused, plan.recent, savedArchive, note);
  };
  const planFor = (recent: readonly TaskEntry[], archive: readonly TaskEntry[], pending: readonly TaskEntry[], archiveReadable: boolean) =>
    planHistory({ recent, archive: withoutCopies(archive, recent), fresh: pending, nowMs, archiveReadable });
  const ordinary = (base: TaskHistory, pending: readonly TaskEntry[], note?: string) => {
    const plan = planFor(base.recent.entries, base.archive.entries, pending, base.archiveError === null);
    const alreadyFrozen = fresh.length - pending.length;
    if (!plan.writeRecent) return report(alreadyFrozen, base.entries, base.featuresRefused, base.recent.entries, base.archive.entries, note);
    const wrote = writeHistory(dataDir, plan, base.identities, deps, lock);
    return wrote.ok ? written(plan, base.archive, alreadyFrozen, note) : wrote;
  };
  if (conversion === null || lock === undefined) return ordinary(history, fresh);
  const { archive, archiveError, identities } = history;
  const plan = planFor(conversion.recent, conversion.archive, fresh, archiveError === null);
  const converted = conversionPlan(plan, conversion);
  if (converted === null) return ordinary(history, fresh);
  const copied = copyHistory(dataDir, converted, identities, deps, lock);
  if (!copied.ok) return copied;
  const wrote = copied.value ? writeHistory(dataDir, converted, identities, deps, lock, conversion.changed) : copied;
  if (!wrote.ok) {
    // Lock faults have no file. After a file fault, reload before an ordinary write.
    if (wrote.error.code !== "internal_error" || wrote.error.file === null) return wrote;
    const reloaded = loadTaskHistory(dataDir, deps);
    if (!reloaded.ok) return reloaded;
    const ids = new Set([...reloaded.value.recent.entries, ...reloaded.value.archive.entries].map(entryId));
    return ordinary(reloaded.value, fresh.filter((entry) => !ids.has(entryId(entry))), CONVERSION_WRITE_NOTE);
  }
  return wrote.value ? written(converted, archive) : ordinary(history, fresh, COPY_NOTE);
}

// Write due windows and apply retention when the scan permits a freeze.
export function freezeTasks(
  dataDir: string,
  nowMs: number,
  canFreeze: boolean,
  deps: FsDeps = defaultDeps(),
  options: FreezeOptions = {},
): Result<FreezeResult, CollectError> {
  const { lock, conversionZone, conversionBefore, extraWindows, attributionOnly, madeIncomplete, preloaded } = options;
  const stored = preloaded === undefined ? loadTaskWindows(dataDir, deps) : ok(preloaded.windows);
  if (!stored.ok) return stored;
  const history = preloaded === undefined ? loadTaskHistory(dataDir, deps) : ok(preloaded.history);
  if (!history.ok) return history;
  const { entries, recent, archive } = history.value;
  const candidates = lock === undefined || conversionZone === undefined || (!canFreeze && conversionBefore === undefined) ? null
    : conversionRanges(history.value, nowMs, conversionZone, canFreeze, conversionBefore);
  const waits = candidates?.waits;
  if (!canFreeze) return ok({ frozen: 0, total: entries.length, history: entries,
    ...waitReport(recent.entries, archive.entries, waits),
    featuresRefused: { windows: stored.value.featuresRefused, history: history.value.featuresRefused } });

  const conversion = convertHistory(dataDir, history.value, deps, candidates);
  const windows = extraWindows === undefined ? stored.value.windows : [...stored.value.windows, ...extraWindows];
  const made = attributionOnly !== undefined && (attributionOnly.size > 0 || (extraWindows?.length ?? 0) > 0);
  // A task in a line of either file is not due, also if it is too old to count.
  const saved = [...(conversion?.archive ?? archive.entries), ...(conversion?.recent ?? recent.entries)];
  const input = { windows, history: saved, nowMs, ...(made ? { attributionOnly, madeIncomplete: madeIncomplete === true } : {}) };
  let fresh: readonly TaskEntry[] = [];
  if (dueWindows(input).length > 0) {
    const rows = preloaded === undefined ? loadBucketRows(dataDir, nowMs, deps) : ok(preloaded.rows);
    if (!rows.ok) return rows;
    fresh = freezeDue({ ...input, rows: rows.value });
  }
  return saveHistory(dataDir, nowMs, history.value, fresh, stored.value.featuresRefused, conversion, deps, lock, waits);
}

// ---------------------------------------------------------------------------
// Shares (B3)
// ---------------------------------------------------------------------------

function shareOf(calibration: Calibration, weightedTokens: number): ShareValue {
  const pct = pctOfWeek(calibration, weightedTokens);
  return pct === null ? { ready: false, label: SHARE_NOT_READY_LABEL } : { ready: true, pct };
}

// A share on each subscription the task used, the main one first. The main
// share is the subscription with the most weighted tokens; on a tie, claude.
// The others show only from a tenth of the task's weighted tokens on.
export function taskShares(
  totals: SubscriptionTotals,
  calibrations: Readonly<Record<Provider, Calibration>>,
): readonly TaskShare[] {
  const used = transcriptIds.filter((provider) => totals[provider].weighted > 0).sort(
    (a, b) => totals[b].weighted - totals[a].weighted,
  );
  const sum = used.reduce((acc, provider) => acc + totals[provider].weighted, 0);
  return used.map((provider, index): TaskShare => {
    const weightedTokens = totals[provider].weighted;
    const main = index === 0;
    return {
      provider,
      weighted: weightedTokens,
      raw: rawTokens(totals[provider]),
      main,
      shown: main || weightedTokens / sum >= SECOND_SHARE_MIN_FRACTION,
      share: shareOf(calibrations[provider], weightedTokens),
    };
  });
}
