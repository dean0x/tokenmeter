import {
  EARLIEST_TIME_MS,
  FOLDER_KEY_MAX,
  MADE_LABEL_PREFIX,
  MADE_EXTRA_FOLDERS_MAX,
  MADE_FOLDERS_PER_RECORD,
  MADE_RECORDS_MAX,
  MADE_TASKS_FILE,
  MADE_TASKS_MAX_BYTES,
  SLOT_MS,
  STORE_VERSION,
  TASK_FREEZE_DELAY_MS,
  asRow,
  isLabel,
  sanitizeEpochMs,
  windowId,
} from "./core.ts";
import { type FsDeps, defaultDeps } from "./fsafe.ts";
import { isRepoName } from "./repo.ts";
import { type StoreError, fileKeyOf, horizonStartMs, isCount, openVersioned, readJson } from "./store.ts";
import type { Tags, TaskWindow } from "./tasks.ts";

export { MADE_TASKS_FILE } from "./core.ts";

interface MadeFolder {
  readonly key: string;
  readonly first: number;
  readonly last: number;
}

export interface MadeRecord {
  readonly key: string;
  readonly folders: readonly MadeFolder[];
  readonly start: number;
  readonly last: number;
  readonly repo: string | null;
  readonly frozen: boolean;
}

export type RepoLookup = (cwd: string, folderDigest: string) => string | null;

export interface MadeRow {
  readonly key: string;
  readonly folderKey: string;
  readonly at: number;
  readonly cwd?: string;
  // A request that shortens the conversation. It opens no span at a finished one.
  readonly compact?: boolean;
}

export interface MadeCaptureResult {
  readonly records: readonly MadeRecord[];
  readonly added: number;
  readonly skipped: number;
  readonly folderSkipped: number;
}

export interface MadeCapture {
  capture(row: MadeRow, readCwd?: () => string | undefined): void;
  finish(): MadeCaptureResult;
}

export type MadeRead =
  // heldFrom: the start of the first pass since the task history could not be read.
  | { readonly state: "ready"; readonly records: readonly MadeRecord[]; readonly heldFrom?: number }
  | { readonly state: "refused"; readonly error: StoreError };

export interface MadeWindow {
  readonly record: MadeRecord;
  readonly window: TaskWindow;
}

export interface MadeWindows {
  readonly entries: readonly MadeWindow[];
  readonly skipped: number;
}

const DIGEST = /^[a-f0-9]{64}$/;
const FOLDER_KEY = new RegExp(`^[A-Za-z0-9-]{1,${FOLDER_KEY_MAX}}$`);
const RECORDS_PER_KEY = 64;
const REPO_LABEL_CHARS = 40;
const LABEL_RETRIES = 8;
const GAP = TASK_FREEZE_DELAY_MS;

function parseFolders(value: unknown, start: number, end: number): readonly MadeFolder[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MADE_FOLDERS_PER_RECORD) return null;
  const seen = new Set<string>();
  const folders: MadeFolder[] = [];
  for (const tuple of value as readonly unknown[]) {
    if (!Array.isArray(tuple) || tuple.length !== 3) return null;
    const [key, first, last]: readonly unknown[] = tuple;
    if (typeof key !== "string" || !DIGEST.test(key) || seen.has(key)) return null;
    if (!isCount(first) || !isCount(last) || first < start || last < first || last > end) return null;
    seen.add(key);
    folders.push({ key, first, last });
  }
  return folders;
}

function parseRecord(value: unknown): MadeRecord | null {
  const row = asRow(value);
  if (row === null || Object.keys(row).length !== 6) return null;
  const { key, start, last, repo, frozen } = row;
  if (typeof key !== "string" || !DIGEST.test(key)) return null;
  if (!isCount(start) || start < EARLIEST_TIME_MS || !isCount(last) || last < start || last >= Number.MAX_SAFE_INTEGER) return null;
  if ((repo !== null && !isRepoName(repo)) || typeof frozen !== "boolean") return null;
  const folders = parseFolders(row.folders, start, last);
  return folders === null ? null : { key, folders, start, last, repo, frozen };
}

function parseRecords(value: unknown): readonly MadeRecord[] | null {
  if (!Array.isArray(value) || value.length > MADE_RECORDS_MAX) return null;
  const records: MadeRecord[] = [];
  const ids = new Set<string>();
  const groups = new Map<string, number>();
  let extra = 0;
  for (const raw of value as readonly unknown[]) {
    const record = parseRecord(raw);
    if (record === null) return null;
    const id = windowId(record.key, record.start);
    const size = (groups.get(record.key) ?? 0) + 1;
    extra += record.folders.length - 1;
    if (ids.has(id) || size > RECORDS_PER_KEY || extra > MADE_EXTRA_FOLDERS_MAX) return null;
    ids.add(id);
    groups.set(record.key, size);
    records.push(record);
  }
  return records;
}

// Call only after Store.open completes journal recovery.
export function loadMadeRecords(dataDir: string, deps: FsDeps = defaultDeps()): MadeRead {
  const read = readJson(dataDir, MADE_TASKS_FILE, MADE_TASKS_MAX_BYTES, deps);
  if (!read.ok) return { state: "refused", error: read.error };
  if (read.value === undefined) return { state: "ready", records: [] };
  const body = openVersioned(MADE_TASKS_FILE, read.value);
  if (!body.ok) return { state: "refused", error: body.error };
  const { records: saved, heldFrom } = body.value;
  const records = parseRecords(saved);
  const extra = Object.keys(body.value).some((key) => key !== "version" && key !== "records" && key !== "heldFrom");
  if (extra || records === null || (heldFrom !== undefined && (!isCount(heldFrom) || heldFrom < EARLIEST_TIME_MS))) {
    return { state: "refused", error: { code: "store_corrupt", file: MADE_TASKS_FILE } };
  }
  return { state: "ready", records, ...(heldFrom === undefined ? {} : { heldFrom }) };
}

// Project only the fields of the disk record. The store owns the write.
export function madeTasksText(records: readonly MadeRecord[], heldFrom?: number): string {
  return JSON.stringify({ version: STORE_VERSION, heldFrom, records: records.map(({ key, folders, start, last, repo, frozen }) => (
    { key, folders: folders.map((folder) => [folder.key, folder.first, folder.last]), start, last, repo, frozen }
  )) });
}

function byStart(a: MadeRecord, b: MadeRecord): number {
  if (a.start !== b.start) return a.start - b.start;
  if (a.key === b.key) return 0;
  return a.key < b.key ? -1 : 1;
}

interface Span {
  readonly record: MadeRecord;
  readonly saved: boolean;
  readonly folderOrder: readonly FolderSeen[];
  readonly repoOrder: number;
}

interface FolderSeen {
  readonly order: number;
  readonly rows: number;
}

function widen(folder: MadeFolder, first: number, last: number): MadeFolder {
  return { key: folder.key, first: Math.min(folder.first, first), last: Math.max(folder.last, last) };
}

interface Session {
  readonly active: Span[];
  // Spans that take no row: the frozen ones, and those that an unreadable history may hold.
  readonly settled: MadeRecord[];
  // The times of the spans that this pass did not take.
  readonly refused: { first: number; last: number }[];
  readonly knownRepos: Map<string, string>;
}

function sessionOf(): Session {
  return { active: [], settled: [], refused: [], knownRepos: new Map() };
}

// True when the row starts a refused span. Its other rows only widen the span.
function opensRefused({ refused }: Session, at: number): boolean {
  const span = refused.findLast(({ first, last }) => at >= first - GAP && at <= last + GAP);
  if (span === undefined) {
    refused.push({ first: at, last: at });
    return true;
  }
  span.first = Math.min(span.first, at);
  span.last = Math.max(span.last, at);
  return false;
}

class FolderBudget {
  #extra = 0;
  #sequence = 0;
  skipped = 0;

  order(): number {
    return this.#sequence++;
  }

  keep(record: MadeRecord): void {
    this.#extra += record.folders.length - 1;
  }

  add(span: Span, key: string, at: number, repo: () => string | null): Span {
    const { record } = span;
    const index = record.folders.findIndex((folder) => folder.key === key);
    if (index !== -1) {
      const folders = record.folders.map((folder, i) => i === index ? widen(folder, at, at) : folder);
      const folderOrder = span.folderOrder.map((seen, i) => i === index ? { ...seen, rows: seen.rows + 1 } : seen);
      return { ...span, record: { ...record, folders }, folderOrder };
    }
    if (record.folders.length >= MADE_FOLDERS_PER_RECORD || this.#extra >= MADE_EXTRA_FOLDERS_MAX) {
      this.skipped += 1;
      return span;
    }
    this.#extra += 1;
    const order = this.order();
    const found = record.repo ?? repo();
    return { ...span, record: { ...record, folders: [...record.folders, { key, first: at, last: at }], repo: found },
      folderOrder: [...span.folderOrder, { order, rows: 1 }], repoOrder: record.repo === null && found !== null ? order : span.repoOrder };
  }

  join(left: Span, right: Span): Span {
    const a = left.record;
    const b = right.record;
    const ordered = [left, right].flatMap(({ record, folderOrder }) =>
      record.folders.map((folder, index) => ({ folder, ...folderOrder[index]! }))).sort((x, y) => x.order - y.order);
    this.#extra -= a.folders.length + b.folders.length - 2;
    const limit = Math.min(MADE_FOLDERS_PER_RECORD, 1 + MADE_EXTRA_FOLDERS_MAX - this.#extra);
    const folders: MadeFolder[] = [];
    const folderOrder: FolderSeen[] = [];
    for (const { folder, order, rows } of ordered) {
      const index = folders.findIndex(({ key }) => key === folder.key);
      const seen = folderOrder[index];
      if (seen !== undefined) {
        folders[index] = widen(folders[index]!, folder.first, folder.last);
        folderOrder[index] = { ...seen, rows: seen.rows + rows };
      } else if (folders.length === limit) this.skipped += rows;
      else {
        folders.push(folder);
        folderOrder.push({ order, rows });
      }
    }
    this.#extra += folders.length - 1;
    const first = left.repoOrder <= right.repoOrder ? left : right;
    return { ...left, record: { ...a, last: Math.max(a.last, b.last), folders, repo: first.record.repo },
      folderOrder, repoOrder: first.repoOrder };
  }
}

// Join only drafts on the right. Never move or merge a saved start.
function extend(
  active: Span[], index: number, span: Span, budget: FolderBudget, folder: string, at: number, repo: () => string | null,
): void {
  let merged = span;
  let count = 1;
  for (let i = index + 1; i < active.length; i += 1) {
    const next = active[i];
    if (next === undefined || next.saved || next.record.start - merged.record.last > GAP) break;
    merged = budget.join(merged, next);
    count += 1;
  }
  active.splice(index, count, budget.add(merged, folder, at, repo));
}

// The same limit as the freeze: a span past it can be in the history.
function isClosed(record: MadeRecord, nowMs: number): boolean {
  return nowMs - (record.last + 1) > GAP;
}

function isOpen(record: MadeRecord, nowMs: number): boolean {
  return !record.frozen && nowMs - record.last <= GAP;
}

// Folder digests do not show which known keys are shorter prefixes.
function neededFrozen(records: readonly MadeRecord[]): ReadonlySet<MadeRecord> {
  const needed = new Set<MadeRecord>();
  const open = records.filter(({ frozen }) => !frozen).sort(byStart);
  const frozen = records.filter((record) => record.frozen).sort((a, b) => a.last - b.last);
  let i = 0;
  let through = -1;
  for (const record of frozen) {
    const end = Math.floor(record.last / SLOT_MS);
    for (; i < open.length; i += 1) {
      const span = open[i]!;
      if (Math.floor(span.start / SLOT_MS) > end) break;
      through = Math.max(through, Math.floor(span.last / SLOT_MS));
    }
    if (through >= Math.floor(record.start / SLOT_MS)) needed.add(record);
  }
  return needed;
}

function trimRank(span: Span, nowMs: number, needed: ReadonlySet<MadeRecord>): number {
  if (span.record.frozen) return needed.has(span.record) ? 4 : 0;
  if (!isOpen(span.record, nowMs)) return 1;
  return span.saved ? 3 : 2;
}

function trimSpans(spans: readonly Span[], nowMs: number, skipped: number, folderSkipped: number): MadeCaptureResult {
  const excess = Math.max(0, spans.length - MADE_RECORDS_MAX);
  const needed = excess === 0 ? new Set<MadeRecord>() : neededFrozen(spans.map(({ record }) => record));
  const survivors = excess === 0 ? [...spans] : [...spans].sort((a, b) => {
    const rank = trimRank(a, nowMs, needed);
    const delta = rank - trimRank(b, nowMs, needed);
    if (delta !== 0) return delta;
    // Keep saved open spans and the earliest drafts.
    return rank === 2 || rank === 3 ? byStart(b.record, a.record)
      : a.record.last - b.record.last || byStart(a.record, b.record);
  }).slice(excess);
  survivors.sort((a, b) => byStart(a.record, b.record));
  return {
    records: survivors.map(({ record }) => record),
    added: survivors.filter(({ saved }) => !saved).length,
    skipped: skipped + excess,
    folderSkipped,
  };
}

// A null history could not be read. Then a span that closed before heldFrom may
// be frozen already, so a row near it opens a new span. The first pass that
// reads the history again joins the spans that did not freeze.
function savedSessions(
  records: readonly MadeRecord[], nowMs: number, history: ReadonlySet<string> | null, budget: FolderBudget, heldFrom?: number,
): { sessions: Map<string, Session>; expired: number } {
  const horizon = horizonStartMs(nowMs);
  const date = new Date(horizon);
  const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const ordered = reconcileFrozen(records, history ?? new Set()).sort(byStart);
  const kept = ordered.filter((record) => record.frozen || record.last >= monthStart);
  const needed = neededFrozen(kept);
  const live = kept.filter((record) => !record.frozen || record.last >= horizon || needed.has(record));
  const sessions = new Map<string, Session>();
  const held = history === null ? heldFrom ?? nowMs : null;
  const rejoin = history !== null && heldFrom !== undefined;
  for (const record of live) budget.keep(record);
  for (const record of live) {
    const session = sessions.get(record.key) ?? sessionOf();
    const prev = rejoin ? session.active.at(-1) : undefined;
    if (record.folders.length === 1 && record.repo !== null) session.knownRepos.set(record.folders[0]!.key, record.repo);
    if (record.frozen || (held !== null && isClosed(record, held))) {
      session.settled.push(record);
    } else {
      const folderOrder = record.folders.map(() => ({ order: budget.order(), rows: 0 }));
      const span = { record, saved: true, folderOrder, repoOrder: record.repo === null ? Infinity : folderOrder[0]!.order };
      if (prev !== undefined && record.start - prev.record.last <= GAP) {
        session.active.splice(-1, 1, budget.join(prev, span));
      } else {
        session.active.push(span);
      }
    }
    sessions.set(record.key, session);
  }
  return { sessions, expired: ordered.length - kept.length };
}

function rowRepo(
  lookup: RepoLookup | null, session: Session, folder: string, cwd?: string, readCwd?: () => string | undefined,
): string | null {
  if (lookup === null) return null;
  const known = session.knownRepos.get(folder);
  const path = cwd ?? (known === undefined ? readCwd?.() : undefined);
  const repo = path === undefined ? known : lookup(path, folder);
  if (!isRepoName(repo)) return null;
  session.knownRepos.set(folder, repo);
  return repo;
}

export function captureMadeTasks(
  records: readonly MadeRecord[], nowMs: number, repoLookup: RepoLookup | null = null,
  history: ReadonlySet<string> | null = new Set(), heldFrom?: number,
): MadeCapture {
  const horizon = horizonStartMs(nowMs);
  const budget = new FolderBudget();
  const { sessions, expired } = savedSessions(records, nowMs, history, budget, heldFrom);
  let opened = 0;
  let skipped = expired;
  const refuse = (key: string, session: Session, at: number): void => {
    sessions.set(key, session);
    if (opensRefused(session, at)) skipped += 1;
  };
  return {
    capture({ key, folderKey, at, cwd, compact = false }, readCwd) {
      if (!DIGEST.test(key) || !FOLDER_KEY.test(folderKey) || !sanitizeEpochMs(at, nowMs).ok ||
          at < horizon || at >= Number.MAX_SAFE_INTEGER) return;
      const folder = fileKeyOf(folderKey);
      const session = sessions.get(key) ?? sessionOf();
      const { active, settled } = session;
      const findRepo = () => rowRepo(repoLookup, session, folder, cwd, readCwd);
      const prevIndex = active.findLastIndex(({ record }) => record.start <= at);
      const prev = active[prevIndex];
      if (prev !== undefined && at - prev.record.last <= GAP) {
        if (at > prev.record.last) {
          extend(active, prevIndex, { ...prev, record: { ...prev.record, last: at } }, budget, folder, at, findRepo);
        } else {
          active[prevIndex] = budget.add(prev, folder, at, findRepo);
        }
        return;
      }
      if (compact && settled.some((span) => span.start <= at && at - span.last <= GAP)) return;
      const index = prevIndex + 1;
      const next = active[index];
      const nearHeld = settled.some((span) => !span.frozen && span.start <= at && at - span.last <= GAP);
      // A saved start cannot move back, so a row close before it has no span to go to.
      if (next?.saved && !nearHeld && next.record.start - at <= GAP) {
        refuse(key, session, at);
        return;
      }
      if (settled.some(({ start }) => start === at)) return;
      if (next !== undefined && !next.saved && next.record.start - at <= GAP) {
        active[index] = budget.add({ ...next, record: { ...next.record, start: at } }, folder, at, findRepo);
        return;
      }
      if (opened >= MADE_RECORDS_MAX || active.length + settled.length >= RECORDS_PER_KEY) {
        refuse(key, session, at);
        return;
      }
      const repo = findRepo();
      const order = budget.order();
      const record: MadeRecord = { key, folders: [{ key: folder, first: at, last: at }], start: at, last: at, repo, frozen: false };
      active.splice(index, 0, { record, saved: false, folderOrder: [{ order, rows: 1 }], repoOrder: repo === null ? Infinity : order });
      sessions.set(key, session);
      opened += 1;
    },
    finish() {
      const spans: Span[] = [];
      for (const session of sessions.values()) {
        spans.push(...session.active, ...session.settled.map((record) => ({
          record, saved: true, folderOrder: [], repoOrder: Infinity,
        })));
      }
      return trimSpans(spans, nowMs, skipped, budget.skipped);
    },
  };
}

function byLabelPriority(a: MadeRecord, b: MadeRecord): number {
  return a.start - b.start || Number(b.frozen) - Number(a.frozen) || a.last - b.last || byStart(a, b);
}

// Use the saved cohort before any row can change its order. A history ID
// alone cannot identify its owner if a prior holder has left this cohort.
function reconcileFrozen(records: readonly MadeRecord[], history: ReadonlySet<string>): MadeRecord[] {
  if (history.size === 0) return [...records];
  const used = new Set<string>();
  const empty = new Set<string>();
  return [...records].sort(byLabelPriority).map((record) => {
    const label = labelOf(record, used, empty);
    if (label === null) return record;
    const id = windowId(label, record.start);
    used.add(id);
    // A saved history ID stays frozen even if the system clock moves back.
    if (record.frozen || !history.has(id)) return record;
    return { ...record, frozen: true };
  });
}

function labelOf(record: MadeRecord, used: ReadonlySet<string>, history: ReadonlySet<string>): string | null {
  const repo = record.repo === null ? "" : `${record.repo.slice(0, REPO_LABEL_CHARS)}:`;
  const base = `${MADE_LABEL_PREFIX}${repo}${record.start.toString(36)}`;
  for (let retry = 0; retry <= LABEL_RETRIES; retry += 1) {
    const label = retry === 0 ? base : `${base}:${retry.toString(36)}`;
    const id = windowId(label, record.start);
    if (isLabel(label) && !used.has(id) && (record.frozen || !history.has(id))) return label;
  }
  return null;
}

// The windows of the saved spans for a reader that needs only their names and times:
// each folder digest stands for its folder key. The pass that finishes a task saves it
// to the history only, so the frozen marks come from the history first.
export function sessionWindows(
  records: readonly MadeRecord[], nowMs: number, history: ReadonlySet<string>,
): readonly TaskWindow[] {
  const digests = new Map(records.flatMap(({ folders }) => folders.map(({ key }): [string, string] => [key, key])));
  return madeWindows(reconcileFrozen(records, history), digests, nowMs, history).entries.map(({ window }) => window);
}

// Frozen entries still split bucket costs. Only unfrozen entries can freeze.
export function madeWindows(
  records: readonly MadeRecord[], folders: ReadonlyMap<string, string>, nowMs: number,
  history: ReadonlySet<string> = new Set(),
): MadeWindows {
  const entries: MadeWindow[] = [];
  const used = new Set<string>();
  let skipped = 0;
  for (const record of [...records].sort(byLabelPriority)) {
    const end = isOpen(record, nowMs) ? null : record.last + 1;
    const folderTimes = new Map<string, { start: number; end: number | null }>();
    for (const folder of record.folders) {
      const key = folders.get(folder.key);
      if (key !== undefined) folderTimes.set(key, {
        start: folder.first, end: end === null && folder.last === record.last ? null : folder.last + 1,
      });
    }
    const label = labelOf(record, used, history);
    if (label === null) {
      if (folderTimes.size > 0) skipped += 1;
      continue;
    }
    used.add(windowId(label, record.start));
    if (folderTimes.size === 0) continue;
    const tags: Tags = record.repo === null ? { made: "1" } : { made: "1", repo: record.repo };
    entries.push({ record, window: {
      label, start: record.start, end, folderKeys: [...folderTimes.keys()], folderTimes, tags, features: {},
    } });
  }
  return { entries, skipped };
}
