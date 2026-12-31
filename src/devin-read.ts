// The helper process that reads one Devin database. It is the only module that
// loads node:sqlite. No chat text, title, raw ID or path leaves it: its output
// holds hashes, checked model names, times, counts and fixed codes.
//
// It never changes a file of the store. It opens the database one time, in the way
// that the side files ask for, and it takes the state of those files by lstat only.

import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Result, asRow, err, isPlainModel, ok, parseJson, sanitizeTime, sanitizeTokens } from "./core.ts";
import {
  DEVIN_DB_NAME, DEVIN_MAX_BUDGET_MS, DEVIN_MAX_ROWS, type DevinCounts, type DevinEnd, type DevinFileMark, type DevinHelperState,
  type DevinRefused, type DevinReply, type DevinRequest, type DevinRowFault,
} from "./devin-store.ts";
import { defaultDeps, isOwnSharedFile, isOwnedFolder, lstatEntry } from "./fsafe.ts";

const PAGE_ROWS = 500;
const ROW_MAX_BYTES = 8 * 1024 * 1024;
const ID_MAX_BYTES = 200;
const PATH_MAX_CHARS = 4096;
const REQUEST_MAX_BYTES = 64 * 1024;
const BUSY_MS = 100;

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

const REQUEST_FIELDS = ["path", "fromRow", "budgetMs", "maxRows"] as const;

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function parseRequest(text: string): Result<DevinRequest, "bad_request"> {
  const json = parseJson(text);
  const body = json.ok ? asRow(json.value) : null;
  if (body === null || Object.keys(body).length !== REQUEST_FIELDS.length) return err("bad_request");
  const { path, fromRow, budgetMs, maxRows } = body;
  // A database of Devin has one name, and Token Meter sends it in its resolved form.
  if (typeof path !== "string" || path.length > PATH_MAX_CHARS || path.includes("\0") || !isAbsolute(path)
    || resolve(path) !== path || basename(path) !== DEVIN_DB_NAME) return err("bad_request");
  if (!inRange(fromRow, 0, Number.MAX_SAFE_INTEGER) || !inRange(budgetMs, 1, DEVIN_MAX_BUDGET_MS)
    || !inRange(maxRows, 1, DEVIN_MAX_ROWS)) return err("bad_request");
  return ok({ path, fromRow, budgetMs, maxRows });
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

const markOf = ({ dev, ino, size, mtimeMs }: Stats): DevinFileMark => ({ dev, ino, size, mtimeMs });

// Null for a file that is not there. A file of the store is a regular file of this
// user, with one name, that no one else can write.
function fileState(path: string, uid: number): Result<Stats | null, "unsafe" | "cannot_open"> {
  const info = lstatEntry(path);
  if (!info.ok) return info.error.code === "not_found" ? ok(null) : err("cannot_open");
  return isOwnSharedFile(info.value, uid) && info.value.nlink === 1 ? ok(info.value) : err("unsafe");
}

interface Files {
  readonly db: Stats;
  readonly wal: Stats | null;
  readonly shm: Stats | null;
  readonly journal: Stats | null;
}

function filesOf(path: string, uid: number): Result<Files, DevinHelperState> {
  const seen = lstatEntry(path);
  if (!seen.ok) return err(seen.error.code === "not_found" ? "no_database" : "cannot_open");
  for (const folder of [dirname(path), dirname(dirname(path))]) {
    const info = lstatEntry(folder);
    if (!info.ok || !isOwnedFolder(info.value, uid)) return err("unsafe");
  }
  const db = fileState(path, uid);
  if (!db.ok) return db;
  if (db.value === null) return err("no_database");
  const wal = fileState(`${path}-wal`, uid);
  if (!wal.ok) return wal;
  const shm = fileState(`${path}-shm`, uid);
  if (!shm.ok) return shm;
  const journal = fileState(`${path}-journal`, uid);
  if (!journal.ok) return journal;
  return ok({ db: db.value, wal: wal.value, shm: shm.value, journal: journal.value });
}

const hasContent = (info: Stats | null): boolean => info !== null && info.size > 0;

// True when a page that was just read can be taken. An immutable read has no lock,
// so the main file must be as it was, with no write next to it. An open database
// with a -wal can grow, but it must stay the same file.
function stillReadable(path: string, uid: number, before: Stats, immutable: boolean): boolean {
  const now = filesOf(path, uid);
  if (!now.ok || hasContent(now.value.journal)) return false;
  const { db, wal } = now.value;
  if (db.dev !== before.dev || db.ino !== before.ino) return false;
  return !immutable || (db.size === before.size && db.mtimeMs === before.mtimeMs && !hasContent(wal));
}

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

// The type, the size and the JSON are tested before json_extract: one broken row
// would stop the whole query. A row that passes gives the types of the two objects
// and the nine fields that are read. A row that fails gives a code.
const PAGE_SQL = `
  SELECT row_id, CASE
    WHEN typeof(chat_message) <> 'text' THEN 'not_text'
    WHEN octet_length(chat_message) > ${ROW_MAX_BYTES} THEN 'too_large'
    WHEN NOT json_valid(chat_message) THEN 'bad_json'
    WHEN json_type(chat_message) <> 'object' THEN 'not_object'
    ELSE json_array(
      json_type(chat_message, '$.metadata'),
      json_type(chat_message, '$.metadata.metrics'),
      json_extract(chat_message, '$.role', '$.metadata.request_id', '$.metadata.generation_model', '$.metadata.created_at',
        '$.metadata.metrics.input_tokens', '$.metadata.metrics.output_tokens', '$.metadata.metrics.cache_read_tokens',
        '$.metadata.metrics.cache_creation_tokens', '$.metadata.metrics.context_input_tokens'))
  END AS fields
  FROM message_nodes WHERE row_id >= ? ORDER BY row_id LIMIT ?`;

const absent = (value: unknown): value is null => value === null;

// Null while the reply has no input and no output count.
function countsOf(
  input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown, context: unknown,
): Result<DevinCounts | null, "bad_count" | "bad_check"> {
  const read = sanitizeTokens(cacheRead ?? 0);
  const write = sanitizeTokens(cacheWrite ?? 0);
  if (!read.ok || !write.ok) return err("bad_count");
  if (absent(input) && absent(output)) return ok(null);
  const fresh = sanitizeTokens(input);
  const out = sanitizeTokens(output);
  if (!fresh.ok || !out.ok) return err("bad_count");
  if (!absent(context) && context !== fresh.value + read.value + write.value) return err("bad_check");
  return ok({ input: fresh.value, cacheRead: read.value, cacheWrite: write.value, output: out.value });
}

type Line = DevinReply | DevinRefused;

const refused = (row: number, fault: DevinRowFault, atMs: number | null = null): DevinRefused => ({ row, fault, atMs });

const isObjectOrAbsent = (type: unknown): boolean => type === null || type === "object" || type === "null";

// Null for a row of another role.
function lineOf(row: number, fields: string, nowMs: number): Line | null {
  if (!fields.startsWith("[")) return refused(row, fields as DevinRowFault);
  const [metadata, metrics, values] = JSON.parse(fields) as [unknown, unknown, readonly unknown[]];
  const [role, id, model, created, input, output, cacheRead, cacheWrite, context] = values;
  if (typeof role !== "string") return refused(row, "bad_type");
  if (role !== "assistant") return null;
  const time = sanitizeTime(created, nowMs);
  const atMs = time.ok ? time.value : null;
  if (!isObjectOrAbsent(metadata) || !isObjectOrAbsent(metrics)) return refused(row, "bad_type", atMs);
  const counts = countsOf(input, output, cacheRead, cacheWrite, context);
  if (!counts.ok) return refused(row, counts.error, atMs);
  if (!absent(id) && (typeof id !== "string" || id === "" || Buffer.byteLength(id) > ID_MAX_BYTES)) return refused(row, "bad_id", atMs);
  if (atMs === null && (!absent(created) || counts.value !== null)) return refused(row, "bad_time");
  const key = typeof id === "string" ? createHash("sha256").update(id).digest("hex") : null;
  return { row, key, model: isPlainModel(model) ? model : "other", atMs, counts: counts.value };
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

// The primary result codes of SQLite. An extended code keeps it in its low byte.
const STATE_OF_CODE: ReadonlyMap<number, DevinHelperState> = new Map([
  [1, "format"],
  [5, "locked"], [6, "locked"], [15, "locked"],
  [8, "cannot_open"], [10, "cannot_open"], [14, "cannot_open"],
  [11, "malformed"], [26, "malformed"],
]);

export function faultState(error: unknown): DevinHelperState {
  const code = asRow(error)?.["errcode"];
  return (typeof code === "number" ? STATE_OF_CODE.get(code & 0xff) : undefined) ?? "error";
}

function hasSchema(db: DatabaseSync): boolean {
  const table = db.prepare("SELECT type FROM sqlite_schema WHERE name = 'message_nodes'").get();
  if (table?.["type"] !== "table") return false;
  const columns = db.prepare("SELECT name, upper(type) AS type, pk FROM pragma_table_info('message_nodes')").all();
  const column = (name: string) => columns.find((entry) => entry["name"] === name);
  const row = column("row_id");
  const message = column("chat_message");
  // Only a single INTEGER key is the row number that the pages go by.
  return row?.["type"] === "INTEGER" && row["pk"] === 1 && columns.filter((entry) => entry["pk"] !== 0).length === 1
    && message?.["type"] === "TEXT";
}

export interface DevinReadDeps {
  readonly Database: typeof DatabaseSync;
  readonly uid: number;
  // The wall clock, for the check of a reply time.
  readonly nowMs: () => number;
  // A clock that never goes back, for the time limit.
  readonly clockMs: () => number;
  // Runs after each page that another page follows.
  readonly afterPage?: () => void;
}

interface Progress {
  state: DevinHelperState;
  lastRow: number | null;
  done: boolean;
  maxRow: number | null;
}

// Reads the pages. Each is its own short read, so a writer waits for no more than one.
function readPages(
  db: DatabaseSync, request: DevinRequest, deps: DevinReadDeps, readable: () => boolean,
  emit: (line: string) => void, progress: Progress,
): void {
  db.exec(`PRAGMA query_only=1; PRAGMA temp_store=memory; PRAGMA trusted_schema=0; PRAGMA busy_timeout=${BUSY_MS}`);
  if (!hasSchema(db)) {
    progress.state = readable() ? "format" : "changed";
    return;
  }
  // -1 for a row number that a number of JavaScript can not hold.
  const max = db.prepare(`SELECT CASE WHEN max(row_id) > ${Number.MAX_SAFE_INTEGER} THEN -1 ELSE max(row_id) END AS max
    FROM message_nodes`).get()?.["max"];
  if (!readable()) {
    progress.state = "changed";
    return;
  }
  if (max === -1) {
    progress.state = "format";
    return;
  }
  progress.maxRow = typeof max === "number" ? max : null;
  const page = db.prepare(PAGE_SQL);
  const startedAt = deps.clockMs();
  let from = request.fromRow;
  let left = request.maxRows;
  const pages = Math.ceil(request.maxRows / PAGE_ROWS);
  for (let index = 0; index < pages; index += 1) {
    if (index > 0) {
      deps.afterPage?.();
      if (deps.clockMs() - startedAt >= request.budgetMs) return;
    }
    const limit = Math.min(PAGE_ROWS, left);
    const rows = page.all(from, limit);
    if (!readable()) {
      progress.state = "changed";
      return;
    }
    for (const row of rows) {
      const line = lineOf(Number(row["row_id"]), String(row["fields"]), deps.nowMs());
      if (line !== null) emit(JSON.stringify(line));
    }
    const last = rows.at(-1);
    if (last !== undefined) progress.lastRow = Number(last["row_id"]);
    if (rows.length < limit) {
      progress.done = true;
      return;
    }
    from = Number(last?.["row_id"]) + 1;
    left -= rows.length;
    if (left <= 0) return;
  }
}

const NOT_READ = { lastRow: null, done: false, maxRow: null, db: null, wal: null } as const;

// Gives each line to `emit` and returns the end of the answer.
export function readDevinDb(request: DevinRequest, deps: DevinReadDeps, emit: (line: string) => void): DevinEnd {
  const { path } = request;
  const files = filesOf(path, deps.uid);
  if (!files.ok) return { state: files.error, ...NOT_READ };
  const { db: before, wal, shm, journal } = files.value;
  const marks = { db: markOf(before), wal: wal === null ? null : markOf(wal) };
  // A journal with content holds a write that did not end. An immutable read would give wrong rows.
  if (hasContent(journal)) return { ...NOT_READ, state: "journal", ...marks };
  // With a -wal, only the -shm lets a read see its rows and write nothing.
  if (hasContent(wal) && shm === null) return { ...NOT_READ, state: "wal_no_shm", ...marks };
  const immutable = !hasContent(wal);
  // Never a plain mode=ro: on a closed database it makes files, on an open one it writes the -shm.
  const url = `${pathToFileURL(path).href}?${immutable ? "immutable=1" : "mode=ro&readonly_shm=1"}`;
  const readable = (): boolean => stillReadable(path, deps.uid, before, immutable);
  const progress: Progress = { state: "ok", lastRow: null, done: false, maxRow: null };
  try {
    const db = new deps.Database(url, { readOnly: true });
    try {
      readPages(db, request, deps, readable, emit, progress);
    } finally {
      db.close();
    }
  } catch (error) {
    // A file that changes under an immutable read can also look broken.
    progress.state = readable() ? faultState(error) : "changed";
    progress.done = false;
  }
  return { ...progress, ...marks };
}

// ---------------------------------------------------------------------------
// The process
// ---------------------------------------------------------------------------

async function readRequestText(): Promise<Result<string, "too_large">> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += (chunk as Buffer).length;
    if (bytes > REQUEST_MAX_BYTES) return err("too_large");
    chunks.push(chunk as Buffer);
  }
  return ok(Buffer.concat(chunks).toString("utf8"));
}

async function answer(emit: (line: string) => void): Promise<DevinEnd> {
  const failed: DevinEnd = { state: "error", ...NOT_READ };
  try {
    const text = await readRequestText();
    const request = text.ok ? parseRequest(text.value) : text;
    if (!request.ok) return failed;
    const { DatabaseSync } = await import("node:sqlite");
    const deps = { Database: DatabaseSync, uid: defaultDeps().uid, nowMs: Date.now, clockMs: () => performance.now() };
    return readDevinDb(request.value, deps, emit);
  } catch {
    // An error text can hold a path: only the fixed code goes out.
    return failed;
  }
}

if (process.argv[1] === import.meta.filename) {
  const emit = (line: string): void => void process.stdout.write(`${line}\n`);
  emit(JSON.stringify({ end: await answer(emit) }));
}
