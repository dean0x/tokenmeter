// Devin's own database, as Token Meter sees it: the places, the start of one read
// and the check of the answer. A helper process (devin-read.ts) is the only part
// that opens a database, so this module runs on every Node that Token Meter supports.
//
// The exchange: the request is one JSON text. The answer is one JSON line for each
// reply or refused row, then exactly one line {"end": ...}.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  DEVIN_ANSWER_MAX_BYTES, type Result, TOKEN_MAX, asRow, err, isPlainModel, ok, parseJson, sanitizeTime, sanitizeTokens,
} from "./core.ts";
import { attemptFs, lstatEntry } from "./fsafe.ts";
import type { runDevinHelper } from "./spawn.ts";

export const DEVIN_DB_NAME = "sessions.db";
export const DEVIN_MAX_ROWS = 50_000;
export const DEVIN_MAX_BUDGET_MS = 20_000;
// The time that a start of the helper can take, on top of the time to read.
const START_MS = 5_000;

export interface DevinRequest {
  // Absolute path of one sessions.db.
  readonly path: string;
  // The first row_id to read.
  readonly fromRow: number;
  // The helper reads no new page after this time.
  readonly budgetMs: number;
  // The most rows to read, of all roles.
  readonly maxRows: number;
}

// What the helper can say in its end line. "locked", "malformed", "cannot_open"
// and "changed" are short faults: a later read can do better.
export const DEVIN_HELPER_STATES = [
  "ok", "no_database", "format", "unsafe", "journal", "wal_no_shm",
  "locked", "malformed", "cannot_open", "changed", "error",
] as const;
export type DevinHelperState = (typeof DEVIN_HELPER_STATES)[number];
export type DevinState = DevinHelperState | "node_old" | "timeout" | "output_limit";

export const DEVIN_ROW_FAULTS = [
  "not_text", "too_large", "bad_json", "not_object", "bad_type", "bad_count", "bad_check", "bad_id", "bad_time",
] as const;
export type DevinRowFault = (typeof DEVIN_ROW_FAULTS)[number];

export interface DevinCounts {
  // Without the cache.
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

export interface DevinReply {
  readonly row: number;
  // SHA-256 of the request ID, or null while the reply has no ID.
  readonly key: string | null;
  // A plain model name, or "other".
  readonly model: string;
  // Never null when the reply has counts.
  readonly atMs: number | null;
  // Null while the reply has no counts.
  readonly counts: DevinCounts | null;
}

export interface DevinRefused {
  readonly row: number;
  readonly fault: DevinRowFault;
  readonly atMs: number | null;
}

// A file as it was just before the open.
export interface DevinFileMark {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

// A file system can show a time before 1970. The ledger takes none, so the lowest
// file time is 0.
export const devinFileTime = (mtimeMs: number): number => Math.max(0, mtimeMs);

export const devinFileMark = ({ dev, ino, size, mtimeMs }: DevinFileMark): DevinFileMark =>
  ({ dev, ino, size, mtimeMs: devinFileTime(mtimeMs) });

export interface DevinEnd {
  readonly state: DevinHelperState;
  // The highest row_id of the pages that are in the answer.
  readonly lastRow: number | null;
  // True only when the read reached the last row.
  readonly done: boolean;
  readonly maxRow: number | null;
  readonly db: DevinFileMark | null;
  readonly wal: DevinFileMark | null;
}

export interface DevinRead extends Omit<DevinEnd, "state"> {
  readonly state: DevinState;
  readonly replies: readonly DevinReply[];
  readonly refused: readonly DevinRefused[];
}

export type DevinStart = typeof runDevinHelper;

export interface DevinStoreDeps {
  // Given by the caller, so that this module does not load the process module.
  readonly start: DevinStart;
  readonly nodeVersion: string;
}

// The SQLite module of Node takes a file: URL from 22.15 and from 23.10.
export function devinNodeSupported(version: string): boolean {
  const match = /^(\d{1,4})\.(\d{1,4})\./.exec(version);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major === 22) return minor >= 15;
  if (major === 23) return minor >= 10;
  return major >= 24;
}

const present = (path: string): boolean => {
  const info = lstatEntry(path);
  return info.ok || info.error.code !== "not_found";
};

// The folders that can hold a store of Devin: those of DEVIN_SESSIONS_DIR, then
// the one in the data folder.
function devinRoots(
  env: Readonly<Record<string, string | undefined>>, homeDir: string,
): { own: readonly string[]; usual: readonly string[] } {
  const sessions = env["DEVIN_SESSIONS_DIR"];
  const data = env["XDG_DATA_HOME"];
  const dataHome = data !== undefined && isAbsolute(data) ? data : join(homeDir, ".local", "share");
  const devin = resolve(dataHome, "devin");
  return {
    own: sessions !== undefined && isAbsolute(sessions) ? [join(sessions, "cli"), resolve(sessions)] : [],
    // A data folder that can not be opened says nothing about Devin. So the `devin`
    // folder itself must be seen, or a user with no Devin gets a Devin row.
    usual: lstatEntry(devin).ok ? [join(devin, "cli")] : [],
  };
}

// Each real path one time, by its own path if one of the paths is.
function oncePerRealPath(paths: readonly string[]): readonly string[] {
  const kept = new Map<string, string>();
  for (const path of paths) {
    const real = attemptFs(() => realpathSync.native(path));
    const key = real.ok ? real.value : path;
    if (!kept.has(key) || path === key) kept.set(key, path);
  }
  return [...kept.values()];
}

// The databases that are there: the one of DEVIN_SESSIONS_DIR, then the one in the
// data folder.
export function devinPlaces(env: Readonly<Record<string, string | undefined>>, homeDir: string): readonly string[] {
  const roots = devinRoots(env, homeDir);
  const databaseIn = (folders: readonly string[]) => folders.map((root) => join(root, DEVIN_DB_NAME)).find(present);
  return oncePerRealPath([databaseIn(roots.own), databaseIn(roots.usual)].filter((path) => path !== undefined));
}

// The sessions folders that are there, of each of the three places. A setting can
// name the folder store in a file, so the folders themselves are looked for.
export function devinFolders(env: Readonly<Record<string, string | undefined>>, homeDir: string): readonly string[] {
  const roots = devinRoots(env, homeDir);
  return oncePerRealPath([...roots.own, ...roots.usual].map((root) => join(root, "sessions")).filter(present));
}

// ---------------------------------------------------------------------------
// The checks of one reply, the same for a row of the database and a line of a log
// ---------------------------------------------------------------------------

const ID_MAX_BYTES = 200;

export const devinRefused = (row: number, fault: DevinRowFault, atMs: number | null = null): DevinRefused => ({ row, fault, atMs });

const isAbsent = (value: unknown): value is null => value === null;
const isObjectOrAbsent = (type: unknown): boolean => type === null || type === "object" || type === "null";

// Null while the reply has no input and no output count.
function replyCounts(
  input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown, context: unknown,
): Result<DevinCounts | null, "bad_count" | "bad_check"> {
  const read = sanitizeTokens(cacheRead ?? 0);
  const write = sanitizeTokens(cacheWrite ?? 0);
  if (!read.ok || !write.ok) return err("bad_count");
  if (isAbsent(input) && isAbsent(output)) return ok(null);
  const fresh = sanitizeTokens(input);
  const out = sanitizeTokens(output);
  if (!fresh.ok || !out.ok) return err("bad_count");
  if (!isAbsent(context) && context !== fresh.value + read.value + write.value) return err("bad_check");
  return ok({ input: fresh.value, cacheRead: read.value, cacheWrite: write.value, output: out.value });
}

// Null for a reply of another role. `metadata` and `metrics` are the JSON types of
// those two objects, null when absent. `values` holds the role, the request ID, the
// model, the time and the five counts, each null when absent.
export function devinReplyOf(
  row: number, metadata: unknown, metrics: unknown, values: readonly unknown[], nowMs: number,
): DevinReply | DevinRefused | null {
  const [role, id, model, created, input, output, cacheRead, cacheWrite, context] = values;
  if (typeof role !== "string") return devinRefused(row, "bad_type");
  if (role !== "assistant") return null;
  const time = sanitizeTime(created, nowMs);
  const atMs = time.ok ? time.value : null;
  if (!isObjectOrAbsent(metadata) || !isObjectOrAbsent(metrics)) return devinRefused(row, "bad_type", atMs);
  const counts = replyCounts(input, output, cacheRead, cacheWrite, context);
  if (!counts.ok) return devinRefused(row, counts.error, atMs);
  if (!isAbsent(id) && (typeof id !== "string" || id === "" || Buffer.byteLength(id) > ID_MAX_BYTES)) {
    return devinRefused(row, "bad_id", atMs);
  }
  if (atMs === null && (!isAbsent(created) || counts.value !== null)) return devinRefused(row, "bad_time");
  const key = typeof id === "string" ? createHash("sha256").update(id).digest("hex") : null;
  return { row, key, model: isPlainModel(model) ? model : "other", atMs, counts: counts.value };
}

// ---------------------------------------------------------------------------
// The answer is checked as input that is not trusted: only known fields pass.
// ---------------------------------------------------------------------------

type Fields = Readonly<Record<string, unknown>>;

const KEY_PATTERN = /^[0-9a-f]{64}$/;

function exactly(value: unknown, names: readonly string[]): Fields | null {
  const row = asRow(value);
  return row !== null && Object.keys(row).length === names.length && names.every((name) => Object.hasOwn(row, name)) ? row : null;
}

const isWhole = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
const isWholeOrNull = (value: unknown): value is number | null => value === null || isWhole(value);
const isFinite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function countsOf(value: unknown): DevinCounts | null | undefined {
  if (value === null) return null;
  const row = exactly(value, ["input", "cacheRead", "cacheWrite", "output"]);
  if (row === null) return undefined;
  const { input, cacheRead, cacheWrite, output } = row;
  return isWhole(input, TOKEN_MAX) && isWhole(cacheRead, TOKEN_MAX) && isWhole(cacheWrite, TOKEN_MAX) && isWhole(output, TOKEN_MAX)
    ? { input, cacheRead, cacheWrite, output }
    : undefined;
}

function replyOf(value: unknown): DevinReply | null {
  const line = exactly(value, ["row", "key", "model", "atMs", "counts"]);
  if (line === null) return null;
  const { row, key, model, atMs } = line;
  const counts = countsOf(line["counts"]);
  if (!isWhole(row) || !isWholeOrNull(atMs) || !isPlainModel(model) || counts === undefined) return null;
  if (key !== null && !(typeof key === "string" && KEY_PATTERN.test(key))) return null;
  if (counts !== null && atMs === null) return null;
  return { row, key, model, atMs, counts };
}

function refusedOf(value: unknown): DevinRefused | null {
  const line = exactly(value, ["row", "fault", "atMs"]);
  if (line === null) return null;
  const { row, atMs } = line;
  const fault = DEVIN_ROW_FAULTS.find((code) => code === line["fault"]);
  return fault !== undefined && isWhole(row) && isWholeOrNull(atMs) ? { row, fault, atMs } : null;
}

export function parseFileMark(value: unknown): DevinFileMark | null | undefined {
  if (value === null) return null;
  const mark = exactly(value, ["dev", "ino", "size", "mtimeMs"]);
  if (mark === null) return undefined;
  const { dev, ino, size, mtimeMs } = mark;
  // Some file systems have inode numbers over the range of a safe integer.
  return isFinite(dev) && isFinite(ino) && isWhole(size) && isFinite(mtimeMs) ? { dev, ino, size, mtimeMs } : undefined;
}

function endOf(value: unknown): DevinEnd | null {
  const end = exactly(exactly(value, ["end"])?.["end"], ["state", "lastRow", "done", "maxRow", "db", "wal"]);
  if (end === null) return null;
  const { lastRow, done, maxRow } = end;
  const state = DEVIN_HELPER_STATES.find((code) => code === end["state"]);
  const db = parseFileMark(end["db"]);
  const wal = parseFileMark(end["wal"]);
  if (state === undefined || db === undefined || wal === undefined) return null;
  return isWholeOrNull(lastRow) && isWholeOrNull(maxRow) && typeof done === "boolean"
    ? { state, lastRow, done, maxRow, db, wal }
    : null;
}

const noRows = (state: DevinState): DevinRead =>
  ({ state, lastRow: null, done: false, maxRow: null, db: null, wal: null, replies: [], refused: [] });

// Null for any line that is not exactly right. An answer with no end line was cut,
// and then nothing says how it was read: no line of it counts.
function parseAnswer(text: string, request: DevinRequest): DevinRead | null {
  if (!text.endsWith("\n")) return null;
  const lines = text.slice(0, -1).split("\n");
  if (lines.length > request.maxRows + 1) return null;
  const parsed = lines.map((line) => parseJson(line));
  const last = parsed.pop();
  const end = last?.ok ? endOf(last.value) : null;
  if (end === null) return null;
  const replies: DevinReply[] = [];
  const refused: DevinRefused[] = [];
  let next = request.fromRow;
  for (const line of parsed) {
    if (!line.ok) return null;
    const reply = replyOf(line.value);
    const fault = reply === null ? refusedOf(line.value) : null;
    const row = (reply ?? fault)?.row;
    if (row === undefined || row < next || end.lastRow === null || row > end.lastRow) return null;
    next = row + 1;
    if (reply !== null) replies.push(reply);
    else if (fault !== null) refused.push(fault);
  }
  return { ...end, replies, refused };
}

// One read of one database. Every failure is a state with no row or with the rows
// of the pages that the helper read before it.
export function readDevin(request: DevinRequest, deps: DevinStoreDeps): DevinRead {
  if (!devinNodeSupported(deps.nodeVersion)) return noRows("node_old");
  const answer = deps.start(JSON.stringify(request), { timeoutMs: request.budgetMs + START_MS, maxBytes: DEVIN_ANSWER_MAX_BYTES });
  if (!answer.ok) return noRows(answer.error);
  return parseAnswer(answer.value, request) ?? noRows("error");
}
