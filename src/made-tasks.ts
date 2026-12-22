import {
  EARLIEST_TIME_MS,
  FOLDER_KEY_MAX,
  MADE_LABEL_PREFIX,
  MADE_NEW_PER_PASS,
  MADE_RECORDS_MAX,
  MADE_TASKS_FILE,
  MADE_TASKS_MAX_BYTES,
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

export interface MadeRecord {
  readonly key: string;
  readonly folder: string;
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
}

export interface MadeCaptureResult {
  readonly records: readonly MadeRecord[];
  readonly added: number;
  readonly skipped: number;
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

function parseRecord(value: unknown): MadeRecord | null {
  const row = asRow(value);
  if (row === null || Object.keys(row).length !== 6) return null;
  const { key, folder, start, last, repo, frozen } = row;
  if (typeof key !== "string" || !DIGEST.test(key) || typeof folder !== "string" || !DIGEST.test(folder)) return null;
  if (!isCount(start) || start < EARLIEST_TIME_MS || !isCount(last) || last < start || last >= Number.MAX_SAFE_INTEGER) return null;
  if ((repo !== null && !isRepoName(repo)) || typeof frozen !== "boolean") return null;
  return { key, folder, start, last, repo, frozen };
}

function parseRecords(value: unknown): readonly MadeRecord[] | null {
  if (!Array.isArray(value) || value.length > MADE_RECORDS_MAX) return null;
  const records: MadeRecord[] = [];
  const ids = new Set<string>();
  const groups = new Map<string, { folder: string; size: number }>();
  for (const raw of value as readonly unknown[]) {
    const record = parseRecord(raw);
    if (record === null) return null;
    const id = windowId(record.key, record.start);
    const group = groups.get(record.key);
    const size = (group?.size ?? 0) + 1;
    if (ids.has(id) || size > RECORDS_PER_KEY || (group !== undefined && group.folder !== record.folder)) return null;
    ids.add(id);
    groups.set(record.key, { folder: record.folder, size });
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
  return JSON.stringify({ version: STORE_VERSION, heldFrom, records: records.map(({ key, folder, start, last, repo, frozen }) => (
    { key, folder, start, last, repo, frozen }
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
}

interface Session {
  readonly folder: string;
  repo: string | null;
  readonly active: Span[];
  // Spans that take no row: the frozen ones, and those that an unreadable history may hold.
  readonly settled: MadeRecord[];
}

function sessionOf(folder: string, repo: string | null): Session {
  return { folder, repo, active: [], settled: [] };
}

// Join only drafts on the right. Never move or merge a saved start.
function extend(active: Span[], index: number, span: Span): void {
  let last = span.record.last;
  let count = 1;
  for (let i = index + 1; i < active.length; i += 1) {
    const next = active[i];
    if (next === undefined || next.saved || next.record.start - last > GAP) break;
    last = Math.max(last, next.record.last);
    count += 1;
  }
  active.splice(index, count, { ...span, record: { ...span.record, last } });
}

// The same limit as the freeze: a span past it can be in the history.
function isClosed(record: MadeRecord, nowMs: number): boolean {
  return nowMs - (record.last + 1) > GAP;
}

function isOpen(record: MadeRecord, nowMs: number): boolean {
  return !record.frozen && nowMs - record.last <= GAP;
}

function trimRank(span: Span, nowMs: number): number {
  if (span.record.frozen) return 0;
  if (!isOpen(span.record, nowMs)) return 1;
  return span.saved ? 3 : 2;
}

function trimSpans(spans: readonly Span[], nowMs: number, skipped: number): MadeCaptureResult {
  const excess = Math.max(0, spans.length - MADE_RECORDS_MAX);
  const survivors = excess === 0 ? [...spans] : [...spans].sort((a, b) => {
    const rank = trimRank(a, nowMs);
    const delta = rank - trimRank(b, nowMs);
    if (delta !== 0) return delta;
    // If only open spans remain, keep the saved ones and the earliest drafts.
    return rank >= 2 ? byStart(b.record, a.record) : a.record.last - b.record.last || byStart(a.record, b.record);
  }).slice(excess);
  survivors.sort((a, b) => byStart(a.record, b.record));
  return {
    records: survivors.map(({ record }) => record),
    added: survivors.filter(({ saved }) => !saved).length,
    skipped: skipped + excess,
  };
}

// A null history could not be read. Then a span that closed before heldFrom may
// be frozen already, so a row near it opens a new span. The first pass that
// reads the history again joins the spans that did not freeze.
function savedSessions(
  records: readonly MadeRecord[], nowMs: number, history: ReadonlySet<string> | null, heldFrom?: number,
): Map<string, Session> {
  const horizon = horizonStartMs(nowMs);
  const sessions = new Map<string, Session>();
  const held = history === null ? heldFrom ?? nowMs : null;
  const rejoin = history !== null && heldFrom !== undefined;
  for (const record of reconcileFrozen(records, history ?? new Set()).sort(byStart)) {
    if (record.last < horizon) continue;
    const session = sessions.get(record.key) ?? sessionOf(record.folder, record.repo);
    const prev = rejoin ? session.active.at(-1)?.record : undefined;
    if (record.frozen || (held !== null && isClosed(record, held))) {
      session.settled.push(record);
    } else if (prev !== undefined && record.start - prev.last <= GAP) {
      session.active.splice(-1, 1, { record: { ...prev, last: Math.max(prev.last, record.last) }, saved: true });
    } else {
      session.active.push({ record, saved: true });
    }
    session.repo ??= record.repo;
    sessions.set(record.key, session);
  }
  return sessions;
}

export function captureMadeTasks(
  records: readonly MadeRecord[], nowMs: number, repoLookup: RepoLookup | null = null,
  history: ReadonlySet<string> | null = new Set(), heldFrom?: number,
): MadeCapture {
  const horizon = horizonStartMs(nowMs);
  const sessions = savedSessions(records, nowMs, history, heldFrom);
  let opened = 0;
  let skipped = 0;
  return {
    capture({ key, folderKey, at, cwd }, readCwd) {
      if (!DIGEST.test(key) || !FOLDER_KEY.test(folderKey) || !sanitizeEpochMs(at, nowMs).ok || at < horizon) return;
      const folder = fileKeyOf(folderKey);
      const session = sessions.get(key) ?? sessionOf(folder, null);
      if (session.folder !== folder) return;
      const { active, settled } = session;
      const prevIndex = active.findLastIndex(({ record }) => record.start <= at);
      const prev = active[prevIndex];
      if (prev !== undefined && at - prev.record.last <= GAP) {
        if (at > prev.record.last) extend(active, prevIndex, { ...prev, record: { ...prev.record, last: at } });
        return;
      }
      const index = prevIndex + 1;
      const next = active[index];
      const nearHeld = settled.some((span) => !span.frozen && span.start <= at && at - span.last <= GAP);
      if (next?.saved && !nearHeld) return;
      if (settled.some(({ start }) => start === at)) return;
      if (next !== undefined && !next.saved && next.record.start - at <= GAP) {
        active[index] = { ...next, record: { ...next.record, start: at } };
        return;
      }
      if (opened >= MADE_NEW_PER_PASS || active.length + settled.length >= RECORDS_PER_KEY) {
        skipped += 1;
        return;
      }
      let repo: string | null = null;
      if (repoLookup !== null) {
        const path = cwd ?? (session.repo === null ? readCwd?.() : undefined);
        repo = path === undefined ? session.repo : repoLookup(path, folder);
      }
      const record: MadeRecord = { key, folder, start: at, last: at, repo: isRepoName(repo) ? repo : null, frozen: false };
      session.repo ??= record.repo;
      active.splice(index, 0, { record, saved: false });
      sessions.set(key, session);
      opened += 1;
    },
    finish() {
      const spans: Span[] = [];
      for (const session of sessions.values()) {
        spans.push(...session.active, ...session.settled.map((record) => ({ record, saved: true })));
      }
      return trimSpans(spans, nowMs, skipped);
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

// Frozen entries still split bucket costs. Only unfrozen entries can freeze.
export function madeWindows(
  records: readonly MadeRecord[], folders: ReadonlyMap<string, string>, nowMs: number,
  history: ReadonlySet<string> = new Set(),
): MadeWindows {
  const entries: MadeWindow[] = [];
  const used = new Set<string>();
  let skipped = 0;
  for (const record of [...records].sort(byLabelPriority)) {
    const folder = folders.get(record.folder);
    const label = labelOf(record, used, history);
    if (label === null) {
      if (folder !== undefined) skipped += 1;
      continue;
    }
    used.add(windowId(label, record.start));
    if (folder === undefined) continue;
    const tags: Tags = record.repo === null ? { made: "1" } : { made: "1", repo: record.repo };
    entries.push({ record, window: {
      label, start: record.start, end: isOpen(record, nowMs) ? null : record.last + 1,
      folderKeys: [folder], tags, features: {},
    } });
  }
  return { entries, skipped };
}
