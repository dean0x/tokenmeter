// One collect pass (plan 3.3, 3.4, 3.8).
//
// Finds source files inside the horizon, newest first, reads the
// new lines of each within a byte and time budget, and counts them into the
// store. The roots, the budget, the clock and the data folder are parameters:
// nothing here reads a default home path. devin-pass.ts counts Devin's databases,
// after the backfill of the logs.
//
// The pass keeps its changes in memory and writes them at the end. An error
// before that point (a damaged or newer store file, a held lock) writes nothing.
// The pass refreshes its lock while it works. It checks that it still holds the
// lock right before the write: a lock that another pass took over writes nothing.

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  BACKFILL_BUDGET_BYTES,
  BACKFILL_BUDGET_MS,
  BACKFILL_MAX_KEYS,
  EARLIEST_TIME_MS,
  LOCK_REFRESH_MS,
  type Result,
  type ScanId,
  MAX_ENTRIES_PER_FOLDER,
  SCAN_BUDGET_BYTES,
  SCAN_BUDGET_MS,
  asRow,
  err,
  ok,
  routeOfClaudeKey,
  scanIds as SCAN_SOURCES,
} from "./core.ts";
import { TRANSCRIPT_READ_ROUTES, cutoffDateOf } from "./days.ts";
import { type DevinInput, runDevinPass } from "./devin-pass.ts";
import {
  type FsDeps,
  type FsError,
  type Lock,
  STRICT_FILE_CAP_BYTES,
  acquireLock,
  attemptFs,
  defaultDeps,
  isOwnPrivateFile,
  isOwnSharedFile,
  isOwnedFolder,
  lstatEntry,
  listDir,
  readStrictText,
  refreshLock,
  releaseLock,
} from "./fsafe.ts";
import { type Row, type RowScan, readRows } from "./lines.ts";
import { type MadeCapture, type MadeRecord, type RepoLookup, captureMadeTasks, loadMadeRecords, madeTasksText } from "./made-tasks.ts";
import { type Zone, localZone } from "./periods.ts";
import { type RepoLookupOptions, type RepoResult, createRepoLookup } from "./repo.ts";
import {
  CLAUDE_PARSER_REV,
  CODEX_INITIAL_STATE,
  type CodexFileState,
  type CodexQuotaSample,
  type GrokTurn,
  type QuotaWindow,
  UNKNOWN_FOLDER,
  claudeCallParser,
  parseClaudeRow,
  parseGrokUsage,
  parseKimiRow,
  readGrokKind,
  stepCodexRow,
} from "./sources.ts";
import {
  DAY_MS,
  type Applied,
  type CodexSnapshot,
  type DedupeEntry,
  type LedgerEntry,
  type LocalRoute,
  type Provider,
  Store,
  type StoreError,
  type StoreRowCounters,
  fileKeyOf,
  horizonStartMs,
  slotOf,
} from "./store.ts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type RootState = "scanned" | "missing" | "skipped" | "unsafe";

export interface CollectRoots {
  // Absolute path of the Claude projects folder, or null to skip it.
  readonly claude: string | null;
  // Absolute path of the Codex sessions folder, or null to skip it.
  readonly codex: string | null;
  // Absolute path of the Kimi sessions folder.
  readonly kimi?: string | null;
  // Absolute path of the Grok Build home folder.
  readonly grok?: string | null;
}

type RootStates = Readonly<Record<Provider, RootState> & Partial<Record<Exclude<ScanId, Provider>, RootState>>>;

export interface CollectBudget {
  // Bytes read from source files in one pass. At least 1.
  readonly bytes: number;
  // Wall time of one pass. The walk over the source folders checks it between
  // folders, and the scan checks it between files. A pass always reads one file.
  readonly ms: number;
}

// A null frozen set: the task history could not be read.
export type MadeMode =
  | { readonly mode: "make"; readonly frozen: ReadonlySet<string> | null }
  | { readonly mode: "clear" };

export interface CollectInput {
  // A data folder that prepareDataDir has accepted.
  readonly dataDir: string;
  readonly roots: CollectRoots;
  readonly budget: CollectBudget;
  // Entries read per folder. Defaults to MAX_ENTRIES_PER_FOLDER.
  readonly maxEntriesPerFolder?: number;
  // Files found in one pass, all sources together. Defaults to MAX_FILES_PER_PASS.
  readonly maxFilesPerPass?: number;
  // The zone of the local days in the day rows. Defaults to the zone of this process.
  readonly zone?: Zone;
  // The limits of the one-time backfill of the day rows: bytes read, wall time in
  // ms, and message keys held in memory. They default to BACKFILL_BUDGET_BYTES,
  // BACKFILL_BUDGET_MS and BACKFILL_MAX_KEYS.
  readonly maxBackfillBytes?: number;
  readonly maxBackfillMs?: number;
  readonly maxBackfillKeys?: number;
  readonly made?: MadeMode & { readonly repo: RepoInput | null };
  // The time of an earlier pass that did not read all Devin use.
  readonly devinUnreadAt?: number;
  // Devin's databases. With no value, the pass does no Devin work.
  readonly devin?: DevinInput;
}

export interface CollectError {
  readonly code: "store_corrupt" | "store_newer" | "store_too_large" | "lock_held" | "history_changed" | "internal_error";
  // The store file name when a store file is the cause, else null.
  readonly file: string | null;
}

export interface RowCounts extends StoreRowCounters {
  // Messages and events counted for the first time.
  readonly counted: number;
  // Found again with nothing to change.
  readonly repeats: number;
  // A Claude repeat with a larger output replaced the counted values.
  readonly replaced: number;
  // A repeat with an earlier time moved the counted values to the earlier slot.
  readonly moved: number;
  readonly beforeHorizon: number;
  // Skipped rows by reason code.
  readonly skipped: Readonly<Record<string, number>>;
  readonly badJson: number;
  readonly notObject: number;
  readonly skippedLong: number;
  // Codex events counted for the first time whose cache write count was not valid.
  // The count was taken as 0 and the event stays counted.
  readonly codexCacheInvalid: number;
}

// The one-time backfill of the day rows from the logs. It runs in the first
// pass that finds no mark of it in the days file.
export interface BackfillReport {
  readonly ran: boolean;
  // Files it read, and entries it added to the day rows.
  readonly files: number;
  readonly rows: number;
  // True when a limit ended it before it had read everything.
  readonly cut: boolean;
}

type RepoInput = Pick<RepoLookupOptions, "home" | "fs">;
type RepoCounts = Record<RepoResult["reason"], number>;

export interface MadeCollectReport {
  readonly added: number;
  readonly skipped: number;
  readonly folderSkipped: number;
  readonly refused: number;
  readonly complete: boolean;
  readonly backlogBytes: number;
  readonly logsUnavailable: boolean;
  readonly repo: Readonly<RepoCounts>;
}

export interface CollectReport {
  readonly made?: MadeCollectReport;
  readonly sessionListingIncomplete: boolean;
  readonly stoppedBy: "none" | "bytes" | "time";
  readonly roots: RootStates;
  // Files inside the horizon.
  readonly files: number;
  readonly filesRead: number;
  readonly bytesRead: number;
  // Bytes of those files, and the part not read yet. Progress is 1 - backlog / total.
  readonly totalBytes: number;
  readonly backlogBytes: number;
  readonly rows: RowCounts;
  readonly skippedLinks: number;
  readonly unreadable: number;
  readonly cappedFolders: number;
  readonly prunedFiles: number;
  // Stays 0 unless the store files disagree. For the doctor.
  readonly bucketUnderflow: number;
  readonly filesWritten: number;
  readonly backfill: BackfillReport;
  // Codex limit samples of this pass, in time order, for the caller to store.
  readonly codexQuota: readonly CodexQuotaSample[];
}

export const DEFAULT_BUDGET: CollectBudget = { bytes: SCAN_BUDGET_BYTES, ms: SCAN_BUDGET_MS };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LOCK_FILE = "collect.lock";
const CLAUDE_PREFILTER: readonly string[] = ['"usage"'];
export const CODEX_PREFILTER: readonly string[] = ["token_count", "token_usage_record", "session_meta", "turn_context"];
// A request row comes shortly before its answer row.
const CLAUDE_CALLS_LOOK_BACK_BYTES = 1024 * 1024;
const CODEX_META_READ_MAX_BYTES = 64 * 1024;
const KIMI_PREFILTER: readonly string[] = ['"usage.record"'];
const KIMI_WORK_DIR = /^wd_.+_[0-9a-f]{12}$/s;
const KIMI_SESSION_DIR = /^session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KIMI_WALK_MAX_ENTRIES = 100_000;
export const KIMI_WIRE_CAP_BYTES = 256 * 1024 * 1024;
// The entries of one Grok walk, and the most that one of its folders may list.
const GROK_WALK_MAX_ENTRIES = 100_000;
export const GROK_USAGE_CAP_BYTES = STRICT_FILE_CAP_BYTES;
const GROK_SUMMARY_CAP_BYTES = 1024 * 1024;
const GROK_USAGE_FILE = "usage.json";
const GROK_SUMMARY_FILE = "summary.json";
// A session this old with no usage.json is one whose use is not known.
const GROK_UNSAVED_AGE_MS = DAY_MS;
// The size cap of a file that must pass the strict owner checks. Null: a transcript, with the open checks.
const STRICT_FILE_CAPS: Readonly<Record<ScanId, number | null>> = {
  claude: null, codex: null, kimi: KIMI_WIRE_CAP_BYTES, grok: GROK_USAGE_CAP_BYTES,
};
const MAX_FILES_PER_PASS = 100_000;
export const SUBAGENTS_FOLDER = "subagents";
export const CLAUDE_CALLS_FOLDER = "model-calls";
export const CLAUDE_CALLS_FILE = "calls.jsonl.record";
const JSONL_SUFFIX = ".jsonl";
const CODEX_FILE = /^rollout-.*\.jsonl$/;
const FOUR_DIGITS = /^\d{4}$/;
const TWO_DIGITS = /^\d{2}$/;

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

// One folder of a Grok session: under sessions/, or under agent-host/sessions/.
interface GrokPlace {
  readonly folder: string;
  readonly host: boolean;
}

type Source =
  // `calls` marks the file with the requests that shorten a conversation.
  | { readonly provider: "claude"; readonly parent?: string; readonly calls?: true }
  | { readonly provider: Exclude<ScanId, "claude" | "grok"> }
  // `session` is the name of the session folder, and `places` are its folders.
  | { readonly provider: "grok"; readonly session: string; readonly places: readonly GrokPlace[] };
type ScanSource = Source["provider"];
const MADE_SOURCES = ["claude", "codex"] as const;

export type Candidate = Source & {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly dev: number;
  readonly ino: number;
};

// The time the walk may take: it ends at the first folder after `deadlineMs`.
interface WalkClock {
  readonly nowMs: () => number;
  readonly deadlineMs: number;
}

export interface Finder {
  readonly allowFirstFile: boolean;
  readonly horizonMs: number;
  readonly maxEntries: number;
  readonly maxFiles: number;
  readonly clock: WalkClock;
  readonly uid: number;
  readonly found: Candidate[];
  // Files found for each provider.
  readonly foundBy: Set<ScanSource>;
  skippedLinks: number;
  cappedFolders: number;
  routeUnreadable: number;
  // True when the listing of a provider may have missed files. Its ledger is then kept whole.
  readonly incomplete: Set<ScanSource>;
  // True inside the Codex folders from before the horizon. Few of them hold new rows, so
  // one that cannot be read does not make the listing incomplete.
  inOldFolder: boolean;
  // Logs the walk could not inspect, apart from the normal scan deadline.
  readonly unavailable: Set<ScanSource>;
  // True when the walk of a provider ended early, at the file cap or at the deadline.
  readonly halted: Set<ScanSource>;
  // The latest time for which Grok use is possibly not counted, or null.
  grokSignAt: number | null;
}

interface OpenedRoot {
  readonly state: RootState;
  // The canonical path of the root, when it can be scanned.
  readonly real: string | null;
}

export function openRoot(root: string | null): OpenedRoot {
  if (root === null) return { state: "skipped", real: null };
  if (!isAbsolute(root)) return { state: "unsafe", real: null };
  const resolved = attemptFs(() => realpathSync.native(root));
  if (!resolved.ok) return { state: resolved.error.code === "not_found" ? "missing" : "unsafe", real: null };
  const info = lstatEntry(resolved.value);
  if (!info.ok || !info.value.isDirectory()) return { state: "unsafe", real: null };
  return { state: "scanned", real: resolved.value };
}

// What a collect would find at the root: the doctor looks at it without a scan.
export function rootStateOf(root: string | null): RootState {
  return openRoot(root).state;
}

function ownedFolderState(path: string, uid: number, onLink?: () => void): RootState {
  const info = lstatEntry(path);
  if (!info.ok) return info.error.code === "not_found" ? "missing" : "unsafe";
  if (info.value.isSymbolicLink()) onLink?.();
  return isOwnedFolder(info.value, uid) ? "scanned" : "unsafe";
}

function openOwnedRoot(root: string | null, uid: number, onLink?: () => void): OpenedRoot {
  if (root === null) return { state: "skipped", real: null };
  if (!isAbsolute(root)) return { state: "unsafe", real: null };
  const path = resolve(root);
  const parent = dirname(path);
  const parentState = ownedFolderState(parent, uid, onLink);
  if (parentState !== "scanned") return { state: parentState, real: null };
  const rootState = ownedFolderState(path, uid, onLink);
  if (rootState !== "scanned") return { state: rootState, real: null };

  const realParent = attemptFs(() => realpathSync.native(parent));
  const realRoot = attemptFs(() => realpathSync.native(path));
  if (!realParent.ok || !realRoot.ok || realRoot.value !== join(realParent.value, basename(path))) {
    return { state: "unsafe", real: null };
  }
  return { state: "scanned", real: realRoot.value };
}

export function localRootStateOf(root: string | null, uid: number): RootState {
  return openOwnedRoot(root, uid).state;
}

function isInside(realRoot: string, path: string): boolean {
  const resolved = attemptFs(() => realpathSync.native(path));
  return resolved.ok && (resolved.value === realRoot || resolved.value.startsWith(`${realRoot}${sep}`));
}

function markUnavailable(finder: Finder, provider: ScanSource): void {
  if (finder.inOldFolder) return;
  finder.incomplete.add(provider);
  finder.unavailable.add(provider);
}

function haltWalk(finder: Finder, provider: ScanSource): void {
  finder.halted.add(provider);
  finder.incomplete.add(provider);
}

// Collect checks its deadline only after it finds a file for this provider.
function walkStopped(finder: Finder, provider: ScanSource): boolean {
  if (!finder.halted.has(provider) && (!finder.allowFirstFile || finder.foundBy.has(provider))
    && finder.clock.nowMs() >= finder.clock.deadlineMs) haltWalk(finder, provider);
  return finder.halted.has(provider);
}

export function listFolder(finder: Finder, provider: ScanSource, path: string, cap = finder.maxEntries): readonly string[] {
  if (walkStopped(finder, provider)) return [];
  const listing = listDir(path, cap);
  if (!listing.ok) {
    markUnavailable(finder, provider);
    if (STRICT_FILE_CAPS[provider] !== null) finder.routeUnreadable += 1;
    return [];
  }
  if (listing.value.capped) {
    finder.cappedFolders += 1;
    markUnavailable(finder, provider);
  }
  return listing.value.names;
}

// A real folder under the root: not a link, and its realpath is inside the root.
export function enterFolder(finder: Finder, provider: Provider, realRoot: string, path: string): boolean {
  const info = lstatEntry(path);
  if (!info.ok) {
    if (info.error.code !== "not_found") markUnavailable(finder, provider);
    return false;
  }
  if (info.value.isSymbolicLink()) {
    finder.skippedLinks += 1;
    return false;
  }
  if (!info.value.isDirectory()) return false;
  if (isInside(realRoot, path)) return true;
  markUnavailable(finder, provider);
  return false;
}

// A regular file that is not a link. A link is counted and skipped. At the file
// cap the walk ends, before it looks at the file. A file that is there and is
// refused gives its time.
function addFile(finder: Finder, source: Source, path: string, checkAge: boolean, realRoot?: string): number | null {
  const { provider } = source;
  if (finder.found.length >= finder.maxFiles) {
    markUnavailable(finder, provider);
    haltWalk(finder, provider);
    return null;
  }
  const info = lstatEntry(path);
  if (!info.ok) {
    if (info.error.code !== "not_found") {
      markUnavailable(finder, provider);
      if (STRICT_FILE_CAPS[provider] !== null) finder.routeUnreadable += 1;
    }
    return null;
  }
  const stats = info.value;
  if (stats.isSymbolicLink()) {
    finder.skippedLinks += 1;
    return stats.mtimeMs;
  }
  // Refused files must not spend the one-time backfill budget.
  const strictCap = STRICT_FILE_CAPS[provider];
  // Grok writes its files for all to read, and none of them empty.
  const isOwn = provider === "grok" ? isOwnSharedFile : isOwnPrivateFile;
  if (strictCap !== null && (!isOwn(stats, finder.uid) || stats.nlink !== 1 || stats.size > strictCap
    || (provider === "grok" && stats.size === 0))) {
    finder.routeUnreadable += 1;
    finder.incomplete.add(provider);
    return stats.mtimeMs;
  }
  if (!stats.isFile() || (checkAge && stats.mtimeMs < finder.horizonMs)) return null;
  if (realRoot !== undefined && !isInside(realRoot, path)) {
    if (STRICT_FILE_CAPS[provider] !== null) finder.routeUnreadable += 1;
    else markUnavailable(finder, provider);
    return stats.mtimeMs;
  }
  const { size, mtimeMs, dev, ino } = stats;
  finder.found.push({ ...source, path, size, mtimeMs, dev, ino });
  finder.foundBy.add(provider);
  return null;
}

function addFolderFiles(
  finder: Finder, source: Source & { readonly provider: Provider },
  folder: string, wanted: (name: string) => boolean, checkAge: boolean,
): void {
  const { provider } = source;
  for (const name of listFolder(finder, provider, folder)) {
    if (finder.halted.has(provider)) return;
    if (wanted(name)) addFile(finder, source, join(folder, name), checkAge);
  }
}

function isClaudeFile(name: string): boolean {
  return name.endsWith(JSONL_SUFFIX);
}

function findClaude(finder: Finder, realRoot: string): void {
  for (const project of listFolder(finder, "claude", realRoot)) {
    if (finder.halted.has("claude")) return;
    const projectPath = join(realRoot, project);
    if (!enterFolder(finder, "claude", realRoot, projectPath)) continue;
    for (const name of listFolder(finder, "claude", projectPath)) {
      if (finder.halted.has("claude")) return;
      const path = join(projectPath, name);
      if (isClaudeFile(name)) {
        addFile(finder, { provider: "claude" }, path, true);
        continue;
      }
      // A session folder may hold subagents/*.jsonl. The session folder is
      // checked first: a path through a link would be followed otherwise.
      if (!enterFolder(finder, "claude", realRoot, path)) continue;
      const subagents = join(path, SUBAGENTS_FOLDER);
      if (!enterFolder(finder, "claude", realRoot, subagents)) continue;
      const source = { provider: "claude", parent: `${path}${JSONL_SUFFIX}` } as const;
      addFolderFiles(finder, source, subagents, isClaudeFile, true);
      const calls = join(subagents, CLAUDE_CALLS_FOLDER);
      if (enterFolder(finder, "claude", realRoot, calls)) {
        addFile(finder, { ...source, calls: true }, join(calls, CLAUDE_CALLS_FILE), true);
      }
    }
  }
}

function findClaudeTop(finder: Finder, realRoot: string): void {
  for (const project of listFolder(finder, "claude", realRoot)) {
    if (walkStopped(finder, "claude")) return;
    if (project === SUBAGENTS_FOLDER) continue;
    const folder = join(realRoot, project);
    if (!enterFolder(finder, "claude", realRoot, folder)) continue;
    for (const name of listFolder(finder, "claude", folder)) {
      if (walkStopped(finder, "claude")) return;
      if (isClaudeFile(name)) addFile(finder, { provider: "claude" }, join(folder, name), true, realRoot);
    }
  }
}

// Folders are YYYY/MM/DD in local time and give the day a session began. A session
// that goes on later still writes to its first file, so a file in a folder from
// before the horizon is taken by its file time. The first day of the horizon has one
// day of slack. The newest folders come first: a cut walk misses only the oldest.
function findCodex(finder: Finder, realRoot: string): void {
  walkCodexDays(finder, realRoot);
  finder.inOldFolder = false;
}

function walkCodexDays(finder: Finder, realRoot: string): void {
  const floorStamp = dayStampOf(finder.horizonMs - DAY_MS);
  for (const year of descendingNames(finder, realRoot, FOUR_DIGITS)) {
    if (finder.halted.has("codex")) return;
    finder.inOldFolder = Number(`${year}1231`) < floorStamp;
    const yearPath = join(realRoot, year);
    if (!enterFolder(finder, "codex", realRoot, yearPath)) continue;
    for (const month of descendingNames(finder, yearPath, TWO_DIGITS)) {
      if (finder.halted.has("codex")) return;
      finder.inOldFolder = Number(`${year}${month}31`) < floorStamp;
      const monthPath = join(yearPath, month);
      if (!enterFolder(finder, "codex", realRoot, monthPath)) continue;
      for (const day of descendingNames(finder, monthPath, TWO_DIGITS)) {
        if (finder.halted.has("codex")) return;
        finder.inOldFolder = Number(`${year}${month}${day}`) < floorStamp;
        const dayPath = join(monthPath, day);
        if (!enterFolder(finder, "codex", realRoot, dayPath)) continue;
        addFolderFiles(finder, { provider: "codex" }, dayPath, (name) => CODEX_FILE.test(name), finder.inOldFolder);
      }
    }
  }
}

function enterOwnedFolder(finder: Finder, provider: LocalRoute | "grok", path: string): boolean {
  const info = lstatEntry(path);
  if (info.ok && info.value.isSymbolicLink()) {
    finder.skippedLinks += 1;
    return false;
  }
  const real = info.ok && isOwnedFolder(info.value, finder.uid) ? attemptFs(() => realpathSync.native(path)) : null;
  if (real?.ok && real.value === path) return true;
  if (info.ok || info.error.code !== "not_found") {
    finder.routeUnreadable += 1;
    finder.incomplete.add(provider);
  }
  return false;
}

// sessions/wd_<dirname>_<hash>/session_<uuid>/agents/main/wire.jsonl.
function findKimi(finder: Finder, root: string, checkAge: boolean): void {
  let remaining = KIMI_WALK_MAX_ENTRIES;
  const canVisit = (): boolean => {
    if (remaining === 0) haltWalk(finder, "kimi");
    if (walkStopped(finder, "kimi")) return false;
    remaining -= 1;
    return true;
  };
  for (const project of listFolder(finder, "kimi", root)) {
    if (!canVisit()) return;
    if (!KIMI_WORK_DIR.test(project)) continue;
    const path = join(root, project);
    if (!enterOwnedFolder(finder, "kimi", path)) continue;
    for (const name of listFolder(finder, "kimi", path)) {
      if (!canVisit()) return;
      if (!KIMI_SESSION_DIR.test(name)) continue;
      const session = join(path, name);
      if (!enterOwnedFolder(finder, "kimi", session)) continue;
      if (!finder.allowFirstFile && walkStopped(finder, "kimi")) return;
      const agents = join(session, "agents");
      if (!enterOwnedFolder(finder, "kimi", agents)) continue;
      if (!finder.allowFirstFile && walkStopped(finder, "kimi")) return;
      const main = join(agents, "main");
      if (!enterOwnedFolder(finder, "kimi", main)) continue;
      if (!finder.allowFirstFile && walkStopped(finder, "kimi")) return;
      addFile(finder, { provider: "kimi" }, join(main, "wire.jsonl"), checkAge, main);
    }
  }
}

function noteGrokSign(holder: { grokSignAt: number | null }, at: number): void {
  if (holder.grokSignAt === null || at > holder.grokSignAt) holder.grokSignAt = at;
}

// An owned folder of the Grok home. A folder or a link that is refused sets the
// sign at the time of the pass: its own time does not change with the use below
// it. A file is passed over.
function enterGrokFolder(finder: Finder, path: string): boolean {
  const info = lstatEntry(path);
  if (info.ok && !info.value.isDirectory() && !info.value.isSymbolicLink()) return false;
  if (enterOwnedFolder(finder, "grok", path)) return true;
  if (info.ok || info.error.code !== "not_found") noteGrokSign(finder, finder.clock.nowMs());
  return false;
}

type GrokMark = "subagent" | "main" | "unknown";

// The mark is in summary.json. A session under sessions/ with no kind is one of
// the user; the files of the background service do not say this. A kind that is
// not known in one place is not hidden by the other place: it can be a subagent.
function readGrokMark(places: readonly GrokPlace[], deps: FsDeps): GrokMark {
  let known = false;
  let unknownKind = false;
  for (const { folder, host } of places) {
    const text = readStrictText(join(folder, GROK_SUMMARY_FILE), GROK_SUMMARY_CAP_BYTES, deps, true);
    const kind = text.ok ? readGrokKind(text.value) : null;
    if (kind === "subagent") return "subagent";
    if (kind === "unknown") unknownKind = true;
    if (kind === "main" || (kind === "unstated" && !host)) known = true;
  }
  return known && !unknownKind ? "main" : "unknown";
}

// A folder is a session when it has a summary.json, or is a folder of the
// background service with something in it.
function isGrokSession({ folder, host }: GrokPlace): boolean {
  if (!host) return lstatEntry(join(folder, GROK_SUMMARY_FILE)).ok;
  const listing = listDir(folder, 1);
  return listing.ok && listing.value.names.length > 0;
}

// A session with no usage.json sets the sign once the last change of its folder
// and its summary.json is old: the folder time does not change when a file in it
// grows. Behind a linked summary.json that change is not known, so the sign has
// the time of the pass. The summary is read only when the sign can change.
function noteUnsavedGrok(finder: Finder, places: readonly GrokPlace[], nowMs: number, deps: FsDeps): void {
  let changedAt = 0;
  let linked = false;
  for (const { folder } of places) {
    for (const path of [folder, join(folder, GROK_SUMMARY_FILE)]) {
      const info = lstatEntry(path);
      if (!info.ok) continue;
      changedAt = Math.max(changedAt, info.value.mtimeMs);
      linked ||= info.value.isSymbolicLink();
    }
  }
  const at = linked ? nowMs : changedAt;
  if (nowMs - changedAt <= GROK_UNSAVED_AGE_MS || (finder.grokSignAt !== null && at <= finder.grokSignAt)) return;
  if (places.some(isGrokSession) && readGrokMark(places, deps) !== "subagent") noteGrokSign(finder, at);
}

// <home>/sessions/<group>/<id>/ and <home>/agent-host/sessions/<id>/. Only the
// names of folders are listed. A session can be in both places.
function findGrok(finder: Finder, home: string, checkAge: boolean, entryCap: number, deps: FsDeps): void {
  const sessions = new Map<string, GrokPlace[]>();
  let remaining = GROK_WALK_MAX_ENTRIES;
  const folders = (parent: string): string[] => {
    const out: string[] = [];
    for (const name of listFolder(finder, "grok", parent, entryCap)) {
      if (remaining === 0) haltWalk(finder, "grok");
      if (walkStopped(finder, "grok")) break;
      remaining -= 1;
      if (enterGrokFolder(finder, join(parent, name))) out.push(name);
    }
    return out;
  };
  const add = (parent: string, host: boolean): void => {
    for (const id of folders(parent)) sessions.set(id, [...sessions.get(id) ?? [], { folder: join(parent, id), host }]);
  };
  const cli = join(home, "sessions");
  if (enterGrokFolder(finder, cli)) {
    for (const group of folders(cli)) add(join(cli, group), false);
  }
  const service = join(home, "agent-host");
  if (enterGrokFolder(finder, service) && enterGrokFolder(finder, join(service, "sessions"))) add(join(service, "sessions"), true);
  const nowMs = finder.clock.nowMs();
  for (const [session, places] of sessions) {
    let saved = false;
    for (const { folder } of places) {
      const path = join(folder, GROK_USAGE_FILE);
      const info = lstatEntry(path);
      if (!info.ok && info.error.code === "not_found") continue;
      saved = true;
      const refusedAt = addFile(finder, { provider: "grok", session, places }, path, checkAge);
      // Only a regular file has the time of the use in it. Behind a link it is not known.
      if (refusedAt !== null) noteGrokSign(finder, info.ok && info.value.isFile() ? refusedAt : nowMs);
    }
    if (!saved) noteUnsavedGrok(finder, places, nowMs, deps);
  }
}

function newestFirst(a: Candidate, b: Candidate): number {
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
}

const CODEX_WALK_LIMITS = { maxDays: 14, maxFilesPerDay: 200, walkMs: 1000 };
const CODEX_MTIME_AGE_MS = 8 * DAY_MS;

type CodexWalkLimits = Readonly<typeof CODEX_WALK_LIMITS>;

function descendingNames(finder: Finder, path: string, pattern: RegExp): string[] {
  return listFolder(finder, "codex", path).filter((name) => pattern.test(name)).sort().reverse();
}

// A rollout folder gives its start day, not its last use. Search the newest day
// folders by name, then rank the recent files by mtime. Do not floor by day date.
export function findCodexFiles(
  root: string,
  nowMs: number,
  limits: CodexWalkLimits = CODEX_WALK_LIMITS,
  deps: FsDeps = defaultDeps(),
): Result<readonly Candidate[], FsError> {
  const { maxDays, maxFilesPerDay, walkMs } = limits;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0
    || !isCount(maxDays) || maxDays > CODEX_WALK_LIMITS.maxDays
    || !isCount(maxFilesPerDay) || maxFilesPerDay > CODEX_WALK_LIMITS.maxFilesPerDay
    || !isCount(walkMs) || walkMs > CODEX_WALK_LIMITS.walkMs) return err({ code: "bad_input", sys: null });
  const clock = { nowMs: deps.nowMs, deadlineMs: deps.nowMs() + walkMs };
  const { state, real } = openRoot(root);
  if (state === "unsafe") return err({ code: "unsafe_file", sys: null });
  if (real === null || maxDays === 0 || maxFilesPerDay === 0) return ok([]);
  const finder = makeFinder(nowMs - CODEX_MTIME_AGE_MS, MAX_ENTRIES_PER_FOLDER, maxDays * maxFilesPerDay, clock, false, deps.uid);
  findCodexByMtime(finder, real, maxDays, maxFilesPerDay);
  return ok(finder.found.sort(newestFirst));
}

function findCodexByMtime(finder: Finder, real: string, maxDays: number, maxFilesPerDay: number, reportDayCut = false): void {
  let days = 0;
  for (const year of descendingNames(finder, real, FOUR_DIGITS)) {
    if (walkStopped(finder, "codex")) return;
    const yearPath = join(real, year);
    if (!enterFolder(finder, "codex", real, yearPath)) continue;
    for (const month of descendingNames(finder, yearPath, TWO_DIGITS)) {
      if (walkStopped(finder, "codex")) return;
      const monthPath = join(yearPath, month);
      if (!enterFolder(finder, "codex", real, monthPath)) continue;
      for (const day of descendingNames(finder, monthPath, TWO_DIGITS)) {
        if (walkStopped(finder, "codex")) return;
        const dayPath = join(monthPath, day);
        if (!enterFolder(finder, "codex", real, dayPath)) continue;
        if (days >= maxDays) {
          haltWalk(finder, "codex");
          return;
        }
        days += 1;
        const names = descendingNames(finder, dayPath, CODEX_FILE);
        if (names.length > maxFilesPerDay) finder.incomplete.add("codex");
        for (const name of names.slice(0, maxFilesPerDay)) {
          if (walkStopped(finder, "codex")) return;
          addFile(finder, { provider: "codex" }, join(dayPath, name), true, real);
        }
        if (days >= maxDays && !reportDayCut) return;
      }
    }
  }
}

interface Discovery {
  readonly candidates: readonly Candidate[];
  readonly roots: RootStates;
  readonly finder: Finder;
}

export function makeFinder(horizonMs: number, maxEntries: number, maxFiles: number, clock: WalkClock, allowFirstFile: boolean, uid: number): Finder {
  return {
    horizonMs,
    maxEntries,
    maxFiles,
    clock,
    allowFirstFile,
    uid,
    found: [],
    foundBy: new Set(),
    skippedLinks: 0,
    cappedFolders: 0,
    routeUnreadable: 0,
    incomplete: new Set(),
    inOldFolder: false,
    unavailable: new Set(),
    halted: new Set(),
    grokSignAt: null,
  };
}

const SESSION_MAX_FILES = 256;

export interface SessionFileSearch {
  readonly state: RootState;
  readonly candidates: readonly Candidate[];
  readonly incomplete: boolean;
}

function findSessionFiles(
  provider: ScanSource,
  root: string | null,
  horizonMs: number,
  deadlineMs: number,
  deps: FsDeps,
  walk: (finder: Finder, realRoot: string) => void,
): Result<SessionFileSearch, FsError> {
  if (!Number.isSafeInteger(deadlineMs) || !Number.isSafeInteger(horizonMs)) return err({ code: "bad_input", sys: null });
  const { state, real } = provider === "kimi" ? openOwnedRoot(root, deps.uid) : openRoot(root);
  const finder = makeFinder(horizonMs, MAX_ENTRIES_PER_FOLDER, SESSION_MAX_FILES, { nowMs: deps.nowMs, deadlineMs }, false, deps.uid);
  if (real !== null) walk(finder, real);
  return ok({ state, candidates: finder.found.sort(newestFirst), incomplete: finder.incomplete.has(provider) });
}

export function findClaudeSessionFiles(
  root: string | null, horizonMs: number, deadlineMs: number, deps: FsDeps = defaultDeps(),
): Result<SessionFileSearch, FsError> {
  return findSessionFiles("claude", root, horizonMs, deadlineMs, deps, findClaudeTop);
}

export function findKimiSessionFiles(
  root: string | null, horizonMs: number, deadlineMs: number, deps: FsDeps = defaultDeps(),
): Result<SessionFileSearch, FsError> {
  return findSessionFiles("kimi", root, horizonMs, deadlineMs, deps, (finder, real) => findKimi(finder, real, true));
}

export function findCodexSessionFiles(
  root: string | null, horizonMs: number, deadlineMs: number, deps: FsDeps = defaultDeps(),
): Result<SessionFileSearch, FsError> {
  return findSessionFiles("codex", root, horizonMs, deadlineMs, deps, (finder, real) => {
    findCodexByMtime(finder, real, CODEX_WALK_LIMITS.maxDays, CODEX_WALK_LIMITS.maxFilesPerDay, true);
  });
}

// `grokSignAt` is the saved sign of Grok: the walk looks only for later ones.
function discover(
  input: CollectInput, horizonMs: number, clock: WalkClock, deps: FsDeps, backfill: Pass["backfill"], grokSignAt: number | null,
): Discovery {
  const { uid } = deps;
  const finder = makeFinder(
    horizonMs, input.maxEntriesPerFolder ?? MAX_ENTRIES_PER_FOLDER, input.maxFilesPerPass ?? MAX_FILES_PER_PASS, clock, true, uid,
  );
  // Claude files can hold rows for any transcript route, including Codex.
  const claude = openRoot(backfill === null || TRANSCRIPT_READ_ROUTES.some((route) => backfill.includes(route)) ? input.roots.claude : null);
  const codex = openRoot(backfill === null || backfill.includes("codex") ? input.roots.codex : null);
  const kimi = openOwnedRoot(backfill === null || backfill.includes("kimi") ? input.roots.kimi ?? null : null, uid, () => {
    finder.skippedLinks += 1;
  });
  if (claude.real !== null) findClaude(finder, claude.real);
  if (codex.real !== null) findCodex(finder, codex.real);
  if (kimi.real !== null) findKimi(finder, kimi.real, backfill === null);
  finder.grokSignAt = grokSignAt;
  const grokHome = backfill === null || backfill.includes("grok") ? input.roots.grok ?? null : null;
  const grok = openOwnedRoot(grokHome, uid, () => {
    finder.skippedLinks += 1;
  });
  if (grok.real !== null) {
    findGrok(finder, grok.real, backfill === null, input.maxEntriesPerFolder ?? GROK_WALK_MAX_ENTRIES, deps);
  }
  // The sessions that a cap or a refused home left out have no known time.
  if (grok.state === "unsafe" || finder.unavailable.has("grok") || finder.halted.has("grok")) {
    noteGrokSign(finder, clock.nowMs());
  }
  return {
    candidates: [...finder.found].sort(newestFirst),
    roots: {
      claude: claude.state, codex: codex.state,
      ...(input.roots.kimi === undefined ? {} : { kimi: kimi.state }),
      ...(input.roots.grok === undefined ? {} : { grok: grok.state }),
    },
    finder,
  };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface Tally {
  counted: number;
  repeats: number;
  replaced: number;
  moved: number;
  beforeHorizon: number;
  badJson: number;
  notObject: number;
  skippedLong: number;
  codexCacheInvalid: number;
  readonly skipped: Record<string, number>;
}

function newTally(): Tally {
  return {
    counted: 0,
    repeats: 0,
    replaced: 0,
    moved: 0,
    beforeHorizon: 0,
    badJson: 0,
    notObject: 0,
    skippedLong: 0,
    codexCacheInvalid: 0,
    skipped: {},
  };
}

function noteApplied(tally: Tally, applied: Applied): void {
  if (applied === "added") tally.counted += 1;
  else if (applied === "repeat") tally.repeats += 1;
  else if (applied === "replaced") tally.replaced += 1;
  else if (applied === "moved") tally.moved += 1;
  else if (applied === "bad_key") noteSkip(tally, applied);
  else {
    tally.replaced += 1;
    tally.moved += 1;
  }
}

function noteSkip(tally: Tally, reason: string): void {
  tally.skipped[reason] = (tally.skipped[reason] ?? 0) + 1;
}

function noteScan(tally: Tally, scan: RowScan): void {
  tally.badJson += scan.badJson;
  tally.notObject += scan.notObject;
  tally.skippedLong += scan.skippedLong;
}

interface TokenColumns {
  readonly input: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

function entryOf(at: number, model: string, folderKey: string, tokens: TokenColumns): DedupeEntry {
  return [
    slotOf(at),
    model,
    folderKey,
    tokens.input,
    tokens.cacheWrite5m,
    tokens.cacheWrite1h,
    tokens.cacheRead,
    tokens.output,
  ];
}

// Keeps the first and the last sample of each run of equal samples per window,
// so a long quiet stretch does not fill the list.
interface Run {
  readonly first: CodexQuotaSample;
  last: CodexQuotaSample;
}

class QuotaRuns {
  readonly #out: CodexQuotaSample[];
  readonly #runs = new Map<QuotaWindow, Run>();

  constructor(out: CodexQuotaSample[]) {
    this.#out = out;
  }

  add(sample: CodexQuotaSample): void {
    const run = this.#runs.get(sample.window);
    if (run !== undefined && run.first.usedPercent === sample.usedPercent && run.first.resetsAt === sample.resetsAt) {
      run.last = sample;
      return;
    }
    if (run !== undefined) this.#close(run);
    this.#runs.set(sample.window, { first: sample, last: sample });
  }

  finish(): void {
    for (const run of this.#runs.values()) this.#close(run);
    this.#runs.clear();
  }

  #close(run: Run): void {
    this.#out.push(run.first);
    if (run.last !== run.first) this.#out.push(run.last);
  }
}

function sampleOrder(a: CodexQuotaSample, b: CodexQuotaSample): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a.window === b.window) return 0;
  return a.window < b.window ? -1 : 1;
}

function restoreState(snapshot: CodexSnapshot): CodexFileState {
  return { ...snapshot, sessionId: null, pending: snapshot.pending ?? null };
}

function snapshotOf(state: CodexFileState): CodexSnapshot {
  const { metaSeen, folderKey, model, previous, pending } = state;
  return { metaSeen, folderKey, model, previous, ...(pending === null ? {} : { pending }) };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

interface Pass {
  readonly store: Store;
  readonly deps: FsDeps;
  readonly nowMs: number;
  readonly horizonMs: number;
  readonly tally: Tally;
  readonly quota: CodexQuotaSample[];
  readonly made?: MadeCapture;
  // The backfill counts these routes before the horizon. Null means a normal
  // scan, which counts all routes from the horizon on.
  readonly backfill: Store["pendingBackfillRoutes"] | null;
  // The first store error. Once set, the rest of the rows are not counted.
  failure: StoreError | null;
  // The latest time for which the files of this pass left Grok use out, or null.
  grokSignAt: number | null;
}

interface FileScan {
  readonly scan: RowScan;
  // The Codex state after the last line read. Unused for a Claude file.
  readonly codex: CodexFileState;
}

interface CapturePosition {
  readonly replayEnd?: number;
  readonly made?: true;
}

// The parser for a file of requests must know the request rows before the start.
function claudeCallParserAt(file: Candidate, start: number, nowMs: number, deps: FsDeps): Result<typeof parseClaudeRow, FsError> {
  const parse = claudeCallParser();
  const offset = Math.max(0, start - CLAUDE_CALLS_LOOK_BACK_BYTES);
  const read = readRows(file.path, { offset, maxBytes: start - offset, discardFirstLine: true, identity: file }, (row) => {
    parse(row, nowMs);
  }, deps);
  return read.ok ? ok(parse) : read;
}

function scanClaude(
  pass: Pass, file: Candidate & { readonly provider: "claude" }, start: number, maxBytes: number, replayEnd = 0,
): Result<FileScan, FsError> {
  const capture = pass.made;
  const key = capture === undefined ? "" : fileKeyOf(file.parent ?? file.path);
  const parser = file.calls === true ? claudeCallParserAt(file, start, pass.nowMs, pass.deps) : ok(parseClaudeRow);
  if (!parser.ok) return parser;
  const options = { offset: start, maxBytes, ...(file.calls === true ? {} : { prefilter: CLAUDE_PREFILTER }) };
  const scanned = readRows(file.path, options, (row, _raw, lineEnd) => {
    if (pass.failure !== null) return;
    const parsed = parser.value(row, pass.nowMs);
    if (!parsed.ok) {
      noteSkip(pass.tally, parsed.error);
      return;
    }
    const entry = parsed.value;
    if (pass.backfill !== null) {
      if (entry.at < pass.horizonMs && pass.backfill.includes(routeOfClaudeKey(entry.key))) {
        pass.store.backfillClaude(entry.key, entryOf(entry.at, entry.model, entry.folderKey, entry.tokens));
      }
      return;
    }
    if (entry.at < pass.horizonMs) {
      pass.tally.beforeHorizon += 1;
      return;
    }
    const captureRow = capture !== undefined && entry.folderKey !== UNKNOWN_FOLDER;
    const incoming = entryOf(entry.at, entry.model, entry.folderKey, entry.tokens);
    const applied = pass.store.applyClaude(entry.key, incoming, captureRow ? (outcome, stored, claimed) => {
      const replay = lineEnd <= replayEnd;
      if (stored[0] !== incoming[0] || stored[2] !== incoming[2]) return false;
      if ((outcome === "repeat" && !replay) || (replay && claimed)) return false;
      const cwd = row["cwd"];
      capture.capture({ key, folderKey: entry.folderKey, at: entry.at, compact: file.calls === true, ...(typeof cwd === "string" ? { cwd } : {}) });
      return true;
    } : undefined);
    if (!applied.ok) {
      pass.failure = applied.error;
      return;
    }
    noteApplied(pass.tally, applied.value);
  }, pass.deps);
  return scanned.ok ? ok({ scan: scanned.value, codex: CODEX_INITIAL_STATE }) : scanned;
}

function codexMetaCwd(row: Row): string | undefined {
  if (row["type"] !== "session_meta") return undefined;
  const cwd = asRow(row["payload"])?.["cwd"];
  return typeof cwd === "string" ? cwd : undefined;
}

function readCodexMetaCwd(file: Candidate, start: number, deps: FsDeps): string | undefined {
  let cwd: string | undefined;
  const read = readRows(file.path, {
    offset: 0, maxBytes: Math.min(start, CODEX_META_READ_MAX_BYTES), firstLineOnly: true, identity: file,
  }, (row) => { cwd = codexMetaCwd(row); }, deps);
  return read.ok ? cwd : undefined;
}

function scanCodex(
  pass: Pass,
  file: Candidate,
  start: number,
  maxBytes: number,
  initial: CodexFileState,
  made = false,
): Result<FileScan, FsError> {
  let state = initial;
  const capture = made ? pass.made : undefined;
  const key = capture === undefined ? "" : fileKeyOf(file.path);
  let cwd: string | undefined;
  let mayReadMeta = start > 0;
  const readCwd = () => {
    if (!mayReadMeta) return undefined;
    mayReadMeta = false;
    return readCodexMetaCwd(file, start, pass.deps);
  };
  const runs = new QuotaRuns(pass.quota);
  const scanned = readRows(file.path, { offset: start, maxBytes, prefilter: CODEX_PREFILTER }, (row) => {
    if (pass.failure !== null) return;
    if (capture !== undefined && !state.metaSeen) cwd = codexMetaCwd(row);
    const step = stepCodexRow(state, row, pass.nowMs);
    state = step.state;
    for (const reason of step.skips) noteSkip(pass.tally, reason);
    for (const sample of step.quota) runs.add(sample);
    const entry = step.entry;
    if (entry === null) return;
    if (pass.backfill !== null) {
      if (entry.at < pass.horizonMs) pass.store.backfillCodex(entry.key, entryOf(entry.at, entry.model, entry.folderKey, entry.tokens));
      return;
    }
    if (entry.at < pass.horizonMs) {
      pass.tally.beforeHorizon += 1;
      return;
    }
    const applied = pass.store.applyCodex(entry.key, entryOf(entry.at, entry.model, entry.folderKey, entry.tokens));
    if (!applied.ok) {
      pass.failure = applied.error;
      return;
    }
    noteApplied(pass.tally, applied.value);
    if (capture !== undefined && entry.folderKey !== UNKNOWN_FOLDER && (applied.value === "added" || applied.value === "moved")) {
      capture.capture({ key, folderKey: entry.folderKey, at: entry.at, ...(cwd === undefined ? {} : { cwd }) }, readCwd);
      cwd = undefined;
    }
    // Only the first count of an event: a copy in another file or a later pass is a repeat.
    if (entry.cacheInvalid && applied.value === "added") pass.tally.codexCacheInvalid += 1;
  }, pass.deps);
  runs.finish();
  return scanned.ok ? ok({ scan: scanned.value, codex: state }) : scanned;
}

function scanKimi(pass: Pass, file: Candidate, start: number, maxBytes: number): Result<FileScan, FsError> {
  const scanned = readRows(file.path, {
    offset: start, maxBytes, strict: true, strictFileCapBytes: KIMI_WIRE_CAP_BYTES, prefilter: KIMI_PREFILTER, identity: file,
  }, (row, raw) => {
    if (pass.failure !== null) return;
    const parsed = parseKimiRow(row, pass.nowMs);
    if (!parsed.ok) {
      noteSkip(pass.tally, parsed.error);
      return;
    }
    const entry = parsed.value;
    const incoming = entryOf(entry.at, entry.model, entry.folderKey, entry.tokens);
    if (pass.backfill !== null) {
      if (entry.at < pass.horizonMs) pass.store.backfillKimi(raw, incoming);
      return;
    }
    if (entry.at < pass.horizonMs) {
      pass.tally.beforeHorizon += 1;
      return;
    }
    const applied = pass.store.applyKimi(raw, incoming);
    if (!applied.ok) pass.failure = applied.error;
    else if (applied.value === "day_full") noteSkip(pass.tally, "kimi_day_full");
    else noteApplied(pass.tally, applied.value);
  }, pass.deps);
  return scanned.ok ? ok({ scan: scanned.value, codex: CODEX_INITIAL_STATE }) : scanned;
}

// True for a turn before the horizon that a pass counted or signed: it was in
// this file at the last read, or the store holds it from another read.
function knowsOldTurn(pass: Pass, file: Candidate, turn: GrokTurn): Result<boolean, StoreError> {
  const saved = pass.store.ledgerGet(fileKeyOf(file.path));
  if (saved?.provider === "grok" && saved.mtimeMs !== null && turn.at <= saved.mtimeMs) return ok(true);
  return pass.store.holdsOldGrok(turn);
}

// One usage.json, always read whole.
function scanGrok(pass: Pass, file: Candidate & { readonly provider: "grok" }): Result<FileScan, FsError> {
  const { size, dev, ino } = file;
  const done = ok({
    scan: {
      offset: size, size, dev, ino,
      lines: 0, delivered: 0, filtered: 0, skippedLong: 0, stopped: false, rows: 0, badJson: 0, notObject: 0,
    },
    codex: CODEX_INITIAL_STATE,
  });
  const lost = (code: string, at: number): void => {
    noteSkip(pass.tally, code);
    noteGrokSign(pass, at);
  };
  const mark = readGrokMark(file.places, pass.deps);
  // The use of a subagent is in the turns of the session that started it.
  if (mark === "subagent") {
    noteSkip(pass.tally, "grok_subagent");
    return done;
  }
  const text = readStrictText(file.path, GROK_USAGE_CAP_BYTES, pass.deps, true);
  if (!text.ok) {
    noteGrokSign(pass, file.mtimeMs);
    return text;
  }
  const parsed = parseGrokUsage(text.value, pass.nowMs);
  if (!parsed.ok) {
    lost("grok_bad_file", file.mtimeMs);
    return done;
  }
  const { turns, skipped, incomplete, at } = parsed.value;
  // Where the time of the use is not known, the sign has the time of the file.
  for (const refused of skipped) lost(refused.code, refused.at ?? file.mtimeMs);
  // One code for each file. The sign keeps the latest of the times.
  if (incomplete.length > 0) noteSkip(pass.tally, "grok_incomplete");
  for (const end of incomplete) noteGrokSign(pass, end ?? file.mtimeMs);
  if (mark === "unknown" && turns.length > 0) lost("grok_no_mark", at ?? file.mtimeMs);
  for (const turn of turns) {
    if (pass.backfill === null && turn.at < pass.horizonMs) {
      pass.tally.beforeHorizon += 1;
      const known = knowsOldTurn(pass, file, turn);
      if (!known.ok) {
        pass.failure = known.error;
        return done;
      }
      if (!known.value) lost("grok_too_old", turn.at);
      continue;
    }
    if (pass.backfill !== null && turn.at >= pass.horizonMs) continue;
    const applied = pass.backfill === null
      ? pass.store.applyGrok(file.session, turn) : pass.store.backfillGrok(file.session, turn);
    if (!applied.ok) {
      pass.failure = applied.error;
      return done;
    }
    for (const outcome of applied.value) {
      if (outcome === "day_full" || outcome === "other_form" || outcome === "name_reused") lost(`grok_${outcome}`, turn.at);
      else noteApplied(pass.tally, outcome);
    }
  }
  return done;
}

// The store takes a time of a row only. The sign is not later than now.
function saveGrokSign(store: Store, at: number | null, nowMs: number): void {
  if (at !== null) store.noteUncounted("grok", Math.min(nowMs, Math.max(EARLIEST_TIME_MS, Math.floor(at))));
}

function scanFile(
  pass: Pass, file: Candidate, start: number, maxBytes: number, codex: CodexFileState, marks: CapturePosition = {},
): Result<FileScan, FsError> {
  if (file.provider === "grok") return scanGrok(pass, file);
  if (file.provider === "claude") return scanClaude(pass, file, start, maxBytes, marks.replayEnd);
  return file.provider === "kimi" ? scanKimi(pass, file, start, maxBytes) : scanCodex(pass, file, start, maxBytes, codex, marks.made);
}

// A file is read again from 0 after a change in identity or a shrink past the
// saved offset. A Claude file also restarts after a parser revision increase.
function startOffset(saved: LedgerEntry | undefined, file: Candidate): number {
  if (saved === undefined || saved.provider !== file.provider) return 0;
  if (file.provider === "claude" && (saved.rev ?? 0) < CLAUDE_PARSER_REV) return 0;
  // A Grok file is replaced as a whole: any change reads all of it again.
  if (file.provider === "grok" && (saved.size !== file.size || saved.mtimeMs !== file.mtimeMs)) return 0;
  const replaced = saved.dev !== file.dev || saved.ino !== file.ino || file.size < saved.offset;
  return replaced ? 0 : saved.offset;
}

interface Position {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly offset: number;
}

function capturePosition(file: Candidate, saved: LedgerEntry | undefined, start: number, make: boolean): CapturePosition {
  const sameFile = saved?.provider === file.provider && saved.dev === file.dev && saved.ino === file.ino;
  if (file.provider === "claude" && sameFile) {
    const oldEnd = make && (saved.rev ?? 0) < CLAUDE_PARSER_REV ? saved.offset : saved.replayEnd ?? 0;
    if (oldEnd <= file.size && start < oldEnd) return { replayEnd: oldEnd };
  }
  if (file.provider === "codex" && ((sameFile && saved.made === true) || (make && start === 0))) return { made: true };
  return {};
}

function ledgerEntryFor(file: Candidate, at: Position, codex: CodexFileState, marks: CapturePosition): LedgerEntry {
  // The file shrank between the stat and the open: read it again from 0 next time.
  const lost = at.offset > at.size;
  const position = {
    dev: at.dev,
    ino: at.ino,
    size: at.size,
    offset: lost ? 0 : at.offset,
    mtimeMs: file.mtimeMs,
  };
  if (file.provider === "claude") {
    const { replayEnd } = marks;
    const replay = !lost && replayEnd !== undefined && at.offset < replayEnd && replayEnd <= at.size ? { replayEnd } : {};
    return { ...position, provider: "claude", rev: CLAUDE_PARSER_REV, codex: null, ...replay };
  }
  if (file.provider === "codex") {
    return { ...position, provider: "codex", codex: snapshotOf(lost ? CODEX_INITIAL_STATE : codex), ...(marks.made ? { made: true } : {}) };
  }
  return { ...position, provider: file.provider, codex: null };
}

// The Codex state to go on with: the saved one, or a fresh one when the file starts at 0.
function codexStateAt(saved: LedgerEntry | undefined, start: number): CodexFileState {
  return saved !== undefined && saved.codex !== null && start > 0 ? restoreState(saved.codex) : CODEX_INITIAL_STATE;
}

function toCollectError(error: StoreError): CollectError {
  return { code: error.code, file: error.file };
}

function isCount(value: number | undefined): boolean {
  return value === undefined || (Number.isInteger(value) && value >= 1);
}

function validInput(input: CollectInput): boolean {
  const { bytes, ms } = input.budget;
  return (
    Number.isInteger(bytes) &&
    bytes >= 1 &&
    Number.isFinite(ms) &&
    ms >= 0 &&
    isCount(input.maxEntriesPerFolder) &&
    isCount(input.maxFilesPerPass) &&
    isCount(input.maxBackfillBytes) &&
    isCount(input.maxBackfillMs) &&
    isCount(input.maxBackfillKeys) &&
    isAbsolute(input.dataDir)
  );
}

// The collect lock of a pass, and the time of the last write into it.
interface LockHold {
  readonly lock: Lock;
  refreshedMs: number;
}

function lockError(error: FsError): CollectError {
  return { code: error.code === "lock_held" ? "lock_held" : "internal_error", file: null };
}

// Check ownership again before each store update that can follow a long pass.
export function refreshCollectLock(lock: Lock, deps: FsDeps): Result<null, CollectError> {
  const refreshed = refreshLock(lock, deps);
  return refreshed.ok ? refreshed : err(lockError(refreshed.error));
}

// Refreshes the lock when its last write is LOCK_REFRESH_MS old, or at once when
// `force` is set. A lock that another pass took over ends the pass: lock_held.
function holdLock(hold: LockHold, deps: FsDeps, nowMs: number, force: boolean): Result<null, CollectError> {
  const age = nowMs - hold.refreshedMs;
  if (!force && age >= 0 && age < LOCK_REFRESH_MS) return ok(null);
  const refreshed = refreshCollectLock(hold.lock, deps);
  if (!refreshed.ok) return refreshed;
  hold.refreshedMs = nowMs;
  return ok(null);
}

const NO_BACKFILL: BackfillReport = { ran: false, files: 0, rows: 0, cut: false };

interface BackfillTimes {
  readonly startMs: number;
  // The horizon of the 15 minute rows: the backfill takes the rows before it.
  readonly horizonMs: number;
  readonly zone: Zone;
}

// The files whose lines can lie before the horizon, the ones that most surely do
// first. A file with a file time before the horizon holds no line after it, so it
// is all old lines. A file with a later time is mostly new lines, which the normal
// scan counts; it is read last, within what is left of the limits. Each group
// stays newest first. A Codex file sits in a folder of the day its session began,
// in local time, and holds no line before that day less a day of zone slack: a
// folder more than one day after the horizon day has no old line, so it is left out.
function backfillOrder(candidates: readonly Candidate[], horizonMs: number): Candidate[] {
  const lastFolder = dayStampOf(horizonMs + DAY_MS);
  const wanted = candidates.filter((file) => file.provider !== "codex" || folderStampOf(file.path) <= lastFolder);
  return [...wanted.filter((file) => file.mtimeMs < horizonMs), ...wanted.filter((file) => file.mtimeMs >= horizonMs)];
}

// YYYYMMDD of the UTC day of an instant, as a number that sorts by date.
function dayStampOf(ms: number): number {
  const day = new Date(ms);
  return day.getUTCFullYear() * 10_000 + (day.getUTCMonth() + 1) * 100 + day.getUTCDate();
}

// The YYYYMMDD of the folders YYYY/MM/DD above a Codex file. Discovery lists only
// files in such folders.
function folderStampOf(path: string): number {
  const [year, month, day] = path.split(sep).slice(-4, -1).map(Number);
  return (year ?? 0) * 10_000 + (month ?? 0) * 100 + (day ?? 0);
}

// The one-time backfill of the day rows. It reads the files of the last
// DAYS_HORIZON_DAYS days from the start, in the order of backfillOrder, and keeps
// the rows before the horizon (see Store.backfillClaude). It stops at the byte
// limit, at the time limit or at the key limit of the store; then `cut` is set.
// The byte and time limits are checked between files, and a file is read in one
// call, up to SCAN_BUDGET_BYTES, so that a pass can run past the time limit by the
// read of one file. The pass writes nothing before its flush, so a failed pass
// runs it again.
function runBackfill(
  input: CollectInput,
  deps: FsDeps,
  { startMs, horizonMs, zone }: BackfillTimes,
  hold: LockHold,
  store: Store,
): Result<BackfillReport, CollectError> {
  const limitMs = input.maxBackfillMs ?? BACKFILL_BUDGET_MS;
  // A day of slack: a local day starts at most 14 hours from UTC midnight.
  const floorMs = Date.parse(`${cutoffDateOf(zone, startMs)}T00:00:00Z`) - DAY_MS;
  const backfill = store.pendingBackfillRoutes;
  const found = discover(input, floorMs, { nowMs: deps.nowMs, deadlineMs: startMs + limitMs }, deps, backfill, null);
  const pass: Pass = {
    store, deps, nowMs: startMs, horizonMs, tally: newTally(), quota: [], backfill, failure: null,
    grokSignAt: found.finder.grokSignAt,
  };
  let cut = SCAN_SOURCES.some((source) => found.finder.incomplete.has(source) || found.roots[source] === "unsafe");
  const byteLimit = input.maxBackfillBytes ?? BACKFILL_BUDGET_BYTES;
  let bytesLeft = byteLimit;
  let files = 0;
  for (const file of backfillOrder(found.candidates, horizonMs)) {
    if (file.size === 0) continue;
    if (bytesLeft < byteLimit) {
      const nowMs = deps.nowMs();
      const held = holdLock(hold, deps, nowMs, false);
      if (!held.ok) return held;
      if (bytesLeft <= 0 || nowMs - startMs >= limitMs) {
        cut = true;
        break;
      }
    }
    const allowed = Math.min(file.size, bytesLeft, SCAN_BUDGET_BYTES);
    // A failed read can already have consumed part of its allowance.
    bytesLeft -= allowed;
    if (allowed < file.size) cut = true;
    const scanned = scanFile(pass, file, 0, allowed, CODEX_INITIAL_STATE);
    if (!scanned.ok) {
      cut = true;
      continue;
    }
    files += 1;
  }
  const done = store.finishBackfill(cut);
  if (!done.ok) return err(toCollectError(done.error));
  // A cut first read is final. It may have left out Grok use from before the horizon.
  const hasGrok = found.roots.grok === "unsafe" || found.finder.incomplete.has("grok")
    || found.candidates.some((file) => file.provider === "grok");
  if (done.value.cut && hasGrok) noteGrokSign(pass, horizonMs - 1);
  // Only now does the route have a mark that can hold the sign.
  saveGrokSign(store, pass.grokSignAt, startMs);
  return ok({ ran: true, files, rows: done.value.rows, cut: done.value.cut });
}

function repoLookupOf(
  options: RepoInput | null, records: readonly MadeRecord[], deadlineMs: number, deps: FsDeps, counts: RepoCounts,
): RepoLookup | null {
  if (options === null) return null;
  const knownByFolder = new Map<string, string>();
  for (const { folders, repo } of records) {
    if (folders.length === 1 && repo !== null) knownByFolder.set(folders[0]!.key, repo);
  }
  const lookup = createRepoLookup({ ...options, knownByFolder, deadlineMs, deps });
  return (cwd, folder) => {
    const { reason, repo } = lookup(cwd, folder);
    counts[reason] += 1;
    return repo;
  };
}

function runPass(
  input: CollectInput,
  deps: FsDeps,
  startMs: number,
  hold: LockHold,
): Result<CollectReport, CollectError> {
  const zone = input.zone ?? localZone();
  const opened = Store.open(input.dataDir, {
    zone, nowMs: startMs, backfillKeys: input.maxBackfillKeys ?? BACKFILL_MAX_KEYS,
  }, deps);
  if (!opened.ok) return err(toCollectError(opened.error));
  const store = opened.value;

  const horizonMs = horizonStartMs(startMs);
  let backfill = NO_BACKFILL;
  if (store.needsBackfill) {
    const done = runBackfill(input, deps, { startMs, horizonMs, zone }, hold, store);
    if (!done.ok) return done;
    backfill = done.value;
  }
  // After the backfill, whose cut is final: the long reads of Devin get the rest of
  // its time.
  let devinScanMs = 0;
  if (input.devin !== undefined) {
    const backfillRestMs = (input.maxBackfillMs ?? BACKFILL_BUDGET_MS) - (deps.nowMs() - startMs);
    const read = runDevinPass(input.devin, {
      store, zone, nowMs: deps.nowMs, startMs, horizonMs, cutoffDate: cutoffDateOf(zone, startMs),
      maxKeys: input.maxBackfillKeys ?? BACKFILL_MAX_KEYS, backfillRestMs: Math.max(0, backfillRestMs),
      scanMs: input.budget.ms, backfillRan: backfill.ran, beforeStart: () => holdLock(hold, deps, deps.nowMs(), false),
    });
    if (!read.ok) return err({ code: read.error.code, file: read.error.file });
    devinScanMs = read.value;
  }
  if (input.devinUnreadAt !== undefined) store.noteUncounted("devin", input.devinUnreadAt);

  // The normal scan starts after the backfill: its budget and the latest time of a
  // row it accepts count from this moment, not from the start of the pass.
  const scanStartMs = deps.nowMs();
  const scanMs = Math.max(0, input.budget.ms - devinScanMs);
  const deadlineMs = scanStartMs + scanMs;
  const found = discover(input, horizonMs, { nowMs: deps.nowMs, deadlineMs }, deps, null, store.uncountedAt("grok"));
  const made = input.made === undefined ? undefined : loadMadeRecords(input.dataDir, deps);
  const repoCounts: RepoCounts = { found: 0, none: 0, refused: 0, skipped: 0 };
  const savedHeld = made?.state === "ready" ? made.heldFrom : undefined;
  const nextHeld = input.made?.mode === "make" && input.made.frozen === null ? savedHeld ?? startMs : undefined;
  const capture = input.made?.mode === "make" && made?.state === "ready"
    ? captureMadeTasks(made.records, scanStartMs, repoLookupOf(input.made.repo, made.records, deadlineMs, deps, repoCounts),
      input.made.frozen, savedHeld ?? nextHeld) : undefined;
  const pass: Pass = {
    store, deps, nowMs: scanStartMs, horizonMs, tally: newTally(), quota: [], backfill: null, failure: null,
    grokSignAt: found.finder.grokSignAt,
    ...(capture === undefined ? {} : { made: capture }),
  };
  let logsUnavailable = MADE_SOURCES.some((source) => found.finder.unavailable.has(source) || found.roots[source] === "unsafe");
  let madeReplayPending = false;
  const seen = new Map(SCAN_SOURCES.map((source) => [source, new Set<string>()]));

  let stoppedBy: CollectReport["stoppedBy"] = "none";
  let bytesLeft = input.budget.bytes;
  let bytesRead = 0;
  let filesRead = 0;
  let unreadable = found.finder.routeUnreadable;
  let totalBytes = 0;
  const backlogBySource: Record<ScanSource, number> = { claude: 0, codex: 0, kimi: 0, grok: 0 };

  for (const file of found.candidates) {
    const fileKey = fileKeyOf(file.path);
    const keys = seen.get(file.provider);
    if (keys === undefined) return err({ code: "internal_error", file: null });
    keys.add(fileKey);
    const saved = store.ledgerGet(fileKey);
    const start = startOffset(saved, file);
    const remaining = file.size - start;
    totalBytes += file.size;

    if (stoppedBy !== "none") {
      backlogBySource[file.provider] += remaining;
      continue;
    }
    const codexStart = codexStateAt(saved, start);
    const marks = capturePosition(file, saved, start, input.made?.mode === "make");
    if (remaining === 0) {
      store.ledgerSet(fileKey, ledgerEntryFor(file, { dev: file.dev, ino: file.ino, size: file.size, offset: start }, codexStart, marks));
      continue;
    }
    if (bytesLeft <= 0) {
      stoppedBy = "bytes";
      backlogBySource[file.provider] += remaining;
      continue;
    }
    if (filesRead > 0) {
      const nowMs = deps.nowMs();
      if (nowMs - scanStartMs >= scanMs) {
        stoppedBy = "time";
        backlogBySource[file.provider] += remaining;
        continue;
      }
      const held = holdLock(hold, deps, nowMs, false);
      if (!held.ok) return held;
    }

    // A Grok file cannot be read in parts.
    const allowed = file.provider === "grok" ? remaining : Math.min(remaining, bytesLeft);
    const scanned = scanFile(pass, file, start, allowed, codexStart, marks);
    if (pass.failure !== null) return err(toCollectError(pass.failure));
    if (!scanned.ok) {
      if (MADE_SOURCES.some((source) => source === file.provider)) logsUnavailable = true;
      unreadable += 1;
      continue;
    }
    filesRead += 1;
    bytesRead += allowed;
    bytesLeft -= allowed;
    backlogBySource[file.provider] += remaining - allowed;
    const { scan } = scanned.value;
    if (scan.offset < (marks.replayEnd ?? 0)) madeReplayPending = true;
    noteScan(pass.tally, scan);
    store.ledgerSet(fileKey, ledgerEntryFor(file, scan, scanned.value.codex, marks));
  }

  // A provider's ledger drops every file that left the root when its whole
  // listing was seen. Otherwise it drops only the files that are older than the
  // horizon, so that a listing which stays incomplete cannot grow the ledger
  // without end.
  for (const provider of SCAN_SOURCES) {
    const keys = seen.get(provider);
    if (keys === undefined) return err({ code: "internal_error", file: null });
    if (found.roots[provider] === "scanned" && !found.finder.incomplete.has(provider)) {
      store.ledgerRetain(provider, keys);
    } else {
      store.ledgerDropOlder(provider, keys, horizonMs);
    }
  }

  const result = capture?.finish();
  const nextRecords = result?.records ?? (input.made?.mode === "clear" && made?.state === "ready" ? [] : undefined);
  const madeText = nextRecords === undefined ? undefined : madeTasksText(nextRecords, nextHeld);
  const changedText = made?.state === "ready" && madeText !== madeTasksText(made.records, savedHeld) ? madeText : undefined;

  saveGrokSign(store, pass.grokSignAt, scanStartMs);

  // Right before the write: the pass must still hold the lock, or it writes nothing.
  const held = holdLock(hold, deps, deps.nowMs(), true);
  if (!held.ok) return held;
  const flushed = store.flush(changedText);
  if (!flushed.ok) return err(toCollectError(flushed.error));

  const backlogBytes = SCAN_SOURCES.reduce((sum, source) => sum + backlogBySource[source], 0);
  const madeBacklogBytes = MADE_SOURCES.reduce((sum, source) => sum + backlogBySource[source], 0);
  const listingIncomplete = MADE_SOURCES.some((source) => found.finder.incomplete.has(source));
  const refused = flushed.value.madeRefused || made?.state === "refused";
  const madeReport: MadeCollectReport | undefined = made === undefined ? undefined : {
    added: flushed.value.madeRefused ? 0 : result?.added ?? 0,
    skipped: (result?.skipped ?? 0) + (flushed.value.madeRefused ? result?.added ?? 0 : 0),
    folderSkipped: result?.folderSkipped ?? 0,
    refused: Number(refused),
    complete: !listingIncomplete && !logsUnavailable && !madeReplayPending && madeBacklogBytes === 0 && !refused,
    backlogBytes: madeBacklogBytes,
    logsUnavailable,
    repo: repoCounts,
  };
  const { tally } = pass;
  return ok({
    ...(madeReport === undefined ? {} : { made: madeReport }),
    sessionListingIncomplete: listingIncomplete,
    // A budget cut in the last file leaves backlog without a next file to stop at.
    stoppedBy: stoppedBy === "none" && backlogBytes > 0 ? "bytes" : stoppedBy,
    roots: found.roots,
    files: found.candidates.length,
    filesRead,
    bytesRead,
    totalBytes,
    backlogBytes,
    rows: {
      ...store.rowCounters,
      counted: tally.counted,
      repeats: tally.repeats,
      replaced: tally.replaced,
      moved: tally.moved,
      beforeHorizon: tally.beforeHorizon,
      skipped: tally.skipped,
      badJson: tally.badJson,
      notObject: tally.notObject,
      skippedLong: tally.skippedLong,
      codexCacheInvalid: tally.codexCacheInvalid,
    },
    skippedLinks: found.finder.skippedLinks,
    unreadable,
    cappedFolders: found.finder.cappedFolders,
    prunedFiles: flushed.value.pruned,
    bucketUnderflow: store.bucketUnderflow,
    filesWritten: flushed.value.written,
    backfill,
    codexQuota: [...pass.quota].sort(sampleOrder),
  });
}

// A held store lock gives lock_held and does not run the operation.
export function withCollectLock<T, E>(
  dataDir: string,
  deps: FsDeps,
  run: (lock: Lock) => Result<T, E>,
): Result<T, CollectError | E> {
  const lock = acquireLock(join(dataDir, LOCK_FILE), deps);
  if (!lock.ok) return err(lockError(lock.error));
  try {
    return run(lock.value);
  } finally {
    releaseLock(lock.value, deps);
  }
}

export function collectLocked(input: CollectInput, deps: FsDeps, lock: Lock, startMs: number): Result<CollectReport, CollectError> {
  if (!validInput(input)) return err({ code: "internal_error", file: null });
  return runPass(input, deps, startMs, { lock, refreshedMs: startMs });
}

export function collect(input: CollectInput, deps: FsDeps = defaultDeps()): Result<CollectReport, CollectError> {
  if (!validInput(input)) return err({ code: "internal_error", file: null });
  const startMs = deps.nowMs();
  return withCollectLock(input.dataDir, deps, (lock) => runPass(input, deps, startMs, { lock, refreshedMs: startMs }));
}
