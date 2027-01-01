// The store (plan 3.8): the files in the data folder and the working set of one
// collect pass.
//
//   store.json                 { version }
//   ledger.json                { version, files: { sha256(path): offset record } }
//   flush-journal.json         { version, renames }, only while a flush is cut short
//   dedupe-YYYY-MM-DD.json     { version, entries } Claude-format rows, by UTC message day
//   codex-dedupe-YYYY-MM-DD.json  Codex, by the day of the first-seen event
//   cursor-dedupe-YYYY-MM-DD.json  Cursor use of an earlier build, only pruned by age
//   devin-dedupe-YYYY-MM-DD.json  Devin prompts of an earlier build, by their UTC day
//   devindb-dedupe-YYYY-MM-01.json  requests of Devin's own database, by the UTC month
//                              of their first copy; YYYY is the year of that month plus 1000
//   buckets-YYYY-MM.json       { version, rows: { "slot|provider|model|folder": 5 buckets } }
//   days.json                  { version, backfilled, cutThrough, days }, the totals of each local day (days.ts)
//
// A dedupe entry is [slot, model, folderKey, input, cw5m, cw1h, cacheRead, output].
// A slot is the 15 minute UTC slot number (epoch ms / SLOT_MS). The slot of an
// entry always lies inside the day of the file that holds it.
//
// Every read goes through safeRead with a byte cap. A missing file is empty.
// An oversize bucket file gives store_too_large. Other read and shape errors
// give store_corrupt. A newer version gives store_newer. The
// Store changes memory only, except that open() completes a flush that a stop
// cut short and removes old temp files; open() is called under the collect lock.
// Nothing else reaches the disk before flush(), and flush is called only after
// a pass has ended without an error. flush() replaces all its files in one
// commit (commit.ts).
//
// The working set (maps, dirty sets) is private to one Store and mutated in
// place for speed. The values that leave it are fresh or read-only.

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type CommitCode,
  type CommitError,
  type PendingFile,
  MAX_COMMIT_FILES,
  applyJournal,
  commitFiles,
  readJournal,
} from "./commit.ts";
import {
  DAYS_HORIZON_DAYS,
  DAYS_MAX_MODELS,
  DEVIN_ROUTE_ID_PREFIX,
  ESTIMATE_SUFFIX,
  FOLDER_KEY_MAX,
  HORIZON_DAYS,
  LOCK_STALE_MS,
  MADE_TASKS_FILE,
  MADE_TASKS_MAX_BYTES,
  MODEL_TOKEN,
  type Provider,
  type Result,
  ROUTE_MAX_MODELS_PER_MONTH,
  ROUTE_TOKEN,
  SLOT_MS,
  STORE_VERSION,
  TOKEN_BUCKETS,
  type TokenRecord,
  err,
  familyOf,
  isProxyKey,
  isTranscriptId as isSubscriptionRoute,
  ok,
  routeOfClaudeKey,
} from "./core.ts";
import {
  DAYS_FILE, type DayMark, DayRows, type DayTotals, READ_ROUTES, WRITTEN_ROUTES,
  cutoffDateOf, isDateName, localDateOf,
} from "./days.ts";
import { type FsDeps, defaultDeps, listDir, removeFile, removeOldTemps, safeRead } from "./fsafe.ts";
import type { Zone } from "./periods.ts";
import { type CodexRecord, type GrokTurn, UNKNOWN_FOLDER } from "./sources.ts";

// ---------------------------------------------------------------------------
// Names, caps and time
// ---------------------------------------------------------------------------

export { type Provider, isSubscriptionRoute };

const KIB = 1024;
const MIB = 1024 * KIB;

export const DAY_MS = 86_400_000;
export const SLOTS_PER_DAY = DAY_MS / SLOT_MS;
export const STORE_FILE = "store.json";
export const LEDGER_FILE = "ledger.json";
const KIMI_DAY_MAX_KEYS = 100_000;
const DEVIN_DAY_MAX_KEYS = 100_000;
const LOCAL_ROUTES = ["kimi"] as const;
export type LocalRoute = (typeof LOCAL_ROUTES)[number];
// The routes whose dedupe days hold a bounded number of keys. The Devin days are
// read only to get the prompts of a lost days file back.
type CappedRoute = LocalRoute | "devin";
const DAY_MAX_KEYS: Readonly<Record<CappedRoute, number>> = { kimi: KIMI_DAY_MAX_KEYS, devin: DEVIN_DAY_MAX_KEYS };

function isCappedRoute(route: string): route is CappedRoute {
  return Object.hasOwn(DAY_MAX_KEYS, route);
}

function isLocalRoute(route: string): route is LocalRoute {
  return LOCAL_ROUTES.some((local) => local === route);
}
// A Grok turn can grow in place, so its route keeps names beside its entries.
const GROK = "grok";
// The ledger name of the logs of Devin's folder store. It is no route.
export const DEVIN_LOG = "devinlog";
// The requests of Devin's own database. The name is not the Devin dedupe name:
// 0.19.0 counts each entry of those as a prompt. They stay as long as the day rows,
// so that a copy of an old request is known.
const DEVIN_DB = "devindb";
const DEVIN_NAME_YEARS_AHEAD = 1000;
const DEVIN_MONTH_MAX_KEYS = 200_000;
// The entries and aliases of one Grok dedupe day, together. The file stays far under its cap.
const GROK_DAY_MAX_NAMES = 200_000;

// A file over its cap is refused, not cut.
export const FILE_CAPS = {
  store: 4 * KIB,
  ledger: 32 * MIB,
  // A full 31-day month for one route and one 200-character folder key is
  // 36,063,190 bytes at the model cap (about 367 bytes per row in TP-25).
  buckets: 40 * MIB,
  dedupe: 64 * MIB,
  windows: 4 * MIB,
  tasks: 16 * MIB,
  // 20,000 lines of at most 2,516 bytes fit within 48 MiB.
  tasksArchive: 48 * MIB,
  made: MADE_TASKS_MAX_BYTES,
  status: MIB,
  // Room for 800 days with 40 models and four routes per day.
  days: 8 * MIB,
} as const;

// The data folder holds a handful of files. More than this is not our folder.
const MAX_DATA_DIR_NAMES = 1000;
const BUCKET_COLUMNS = 5;
const ENTRY_LENGTH = 3 + BUCKET_COLUMNS;
const FIRST_BUCKET_INDEX = 3;
const SLOT_INDEX = 0;
const MODEL_INDEX = 1;
const FOLDER_INDEX = 2;
const OUTPUT_INDEX = 7;

const DEDUPE_NAME = new RegExp(`^(?:(${ROUTE_TOKEN})-)?dedupe-(\\d{4}-\\d{2}-\\d{2})\\.json$`);
const BUCKETS_NAME = /^buckets-\d{4}-(?:0[1-9]|1[0-2])\.json$/;
const DAY_NAME = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_NAME = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const LEDGER_KEY = /^[0-9a-f]{64}$/;
const CODEX_KEY = /^[0-9a-f]{32}$/;
const CLAUDE_KEY = /^[A-Za-z0-9_.:-]{1,128}\|[A-Za-z0-9_.:-]{1,128}$/;
const DEDUPE_KEY_PATTERNS: Readonly<Record<Provider | CappedRoute | typeof GROK, RegExp>> = {
  claude: CLAUDE_KEY, codex: CODEX_KEY, kimi: LEDGER_KEY, devin: LEDGER_KEY, grok: LEDGER_KEY,
};
const ROUTE_NAME = new RegExp(`^${ROUTE_TOKEN}$`);
const MODEL_NAME = new RegExp(`^${MODEL_TOKEN}$`);
const FOLDER_TOKEN = `[A-Za-z0-9-]{1,${FOLDER_KEY_MAX}}`;
const FOLDER_NAME = new RegExp(`^${FOLDER_TOKEN}$`);
const SLOT_TOKEN = "\\d{1,9}";
const SLOT_NAME = new RegExp(`^${SLOT_TOKEN}$`);
const BUCKET_KEY = new RegExp(`^(${SLOT_TOKEN})\\|(${ROUTE_TOKEN})\\|(${MODEL_TOKEN})\\|(${FOLDER_TOKEN})$`);
const DAY_MODEL_KEY = new RegExp(`^(${ROUTE_TOKEN})\\|${MODEL_TOKEN}$`);
// A days file holds the horizon, with room for a few days that a change of zone adds.
const MAX_DAY_ROWS = 2 * DAYS_HORIZON_DAYS;

export function slotOf(ms: number): number {
  return Math.floor(ms / SLOT_MS);
}

export function dayOfSlot(slot: number): number {
  return Math.floor(slot / SLOTS_PER_DAY);
}

// Day number (days since the epoch) to "YYYY-MM-DD" in UTC.
export function dayName(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

// "YYYY-MM" in UTC of the slot start.
export function monthName(slot: number): string {
  return new Date(slot * SLOT_MS).toISOString().slice(0, 7);
}

// Month start minus 7 days, UTC. Older rows and older dedupe days are dropped.
export function horizonStartMs(nowMs: number): number {
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - HORIZON_DAYS * DAY_MS;
}

// The horizon starts at midnight UTC, so it is a whole day number.
function horizonDayOf(nowMs: number): number {
  return Math.floor(horizonStartMs(nowMs) / DAY_MS);
}

// Dedupe days stay until the horizon of the month before has passed them too. If the
// clock is wrong for one pass and shows the next month, the rows still count once.
function dedupeFloorDayOf(nowMs: number): number {
  return horizonDayOf(horizonStartMs(nowMs));
}

function dayFromName(name: string): number | null {
  const match = DAY_NAME.exec(name);
  if (match === null) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const day = Math.floor(ms / DAY_MS);
  return dayName(day) === name ? day : null;
}

export function dedupeFileName(route: string, day: number): string {
  return `${route === "claude" ? "" : `${route}-`}dedupe-${dayName(day)}.json`;
}

// The file of one month of Devin requests has that year plus 1000 in its name. 0.19.0
// and older remove each dedupe file with a date before their floor, and after the
// update back a copy of a removed request counts again. A date that far ahead is never
// before the floor, and their check of a journal accepts the name. `month` is the day
// number of the first day of the month.
function devinFileName(month: number): string {
  const real = new Date(month * DAY_MS);
  return dedupeFileName(DEVIN_DB, Date.UTC(real.getUTCFullYear() + DEVIN_NAME_YEARS_AHEAD, real.getUTCMonth(), 1) / DAY_MS);
}

// The month of such a file, or null for a name that devinFileName does not make.
function devinFileMonth(name: string): number | null {
  const day = dayFromName(DEDUPE_NAME.exec(name)?.[2] ?? "");
  if (day === null) return null;
  const ahead = new Date(day * DAY_MS);
  const month = Date.UTC(ahead.getUTCFullYear() - DEVIN_NAME_YEARS_AHEAD, ahead.getUTCMonth(), 1) / DAY_MS;
  // No request is from before 1970.
  return month >= 0 && devinFileName(month) === name ? month : null;
}

export function bucketsFileName(month: string): string {
  return `buckets-${month}.json`;
}

// The names that a flush writes. A journal names nothing else.
export function isStoreFileName(name: string): boolean {
  if (name === STORE_FILE || name === LEDGER_FILE || name === DAYS_FILE || name === MADE_TASKS_FILE || BUCKETS_NAME.test(name)) return true;
  const match = DEDUPE_NAME.exec(name);
  return match !== null && dayFromName(match[2] ?? "") !== null;
}

type BucketKey = `${number}|${string}|${string}|${string}`;

// The empty string is not a bucket key. It denotes a refused part.
export function bucketKey(slot: number, route: string, model: string, folderKey: string): BucketKey | "" {
  if (!SLOT_NAME.test(String(slot)) || !ROUTE_NAME.test(route) || !MODEL_NAME.test(model) || !FOLDER_NAME.test(folderKey)) {
    return "";
  }
  return `${slot}|${route}|${model}|${folderKey}`;
}

export interface BucketKeyParts {
  readonly slot: number;
  readonly route: string;
  readonly model: string;
  readonly folderKey: string;
}

export function parseBucketKey(key: string): BucketKeyParts | null {
  const match = BUCKET_KEY.exec(key);
  if (match === null) return null;
  const [, slot, route, model, folderKey] = match;
  if (slot === undefined || route === undefined || model === undefined || folderKey === undefined) return null;
  return { slot: Number(slot), route, model, folderKey };
}

// The ledger key of a source file: sha256 of its absolute path, in hex.
export function fileKeyOf(path: string): string {
  return createHash("sha256").update(path, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DedupeEntry = readonly [
  slot: number,
  model: string,
  folderKey: string,
  input: number,
  cacheWrite5m: number,
  cacheWrite1h: number,
  cacheRead: number,
  output: number,
];

// What a Codex file scan needs to go on from a saved offset.
export interface CodexSnapshot {
  readonly metaSeen: boolean;
  readonly folderKey: string;
  readonly model: string;
  readonly previous: string | null;
  // A usage record whose event was not in the file yet. Most files have none.
  readonly pending?: CodexRecord;
}

interface LedgerPosition {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly offset: number;
  // The file time at the last read. Null in a ledger that was saved before the
  // time was kept. It lets a pass drop the entry of a file that left the horizon.
  readonly mtimeMs: number | null;
}

type LocalLedgerEntry = LedgerPosition & {
  readonly provider: LocalRoute | typeof GROK;
  readonly codex: null;
  readonly rev?: never;
  readonly replayEnd?: never;
  readonly made?: never;
};

// The replies of a log that wait and have no time: the pass that saw them first,
// and where the last line of them starts.
export interface DevinWait {
  readonly since: number;
  readonly row: number;
}

// The position in a log of Devin's folder store. An earlier release does not know
// this name, so it keeps the entry as it is.
type DevinLedgerEntry = LedgerPosition & {
  readonly provider: typeof DEVIN_LOG;
  readonly codex: null;
  readonly rev?: never;
  readonly replayEnd?: never;
  readonly made?: never;
  readonly wait?: DevinWait;
  // True when the next pass reads the log again, also with no change.
  readonly again?: true;
};

export type LedgerEntry = LocalLedgerEntry | DevinLedgerEntry | (LedgerPosition & (
  | { readonly provider: "claude"; readonly rev: number; readonly codex: null; readonly replayEnd?: number; readonly made?: never }
  | { readonly provider: "codex"; readonly rev?: never; readonly codex: CodexSnapshot; readonly replayEnd?: never; readonly made?: true }
));

export type StoreErrorCode = "store_corrupt" | "store_newer" | "store_too_large" | "internal_error";

// `file` is a store file name made by this module, or "." for the folder. Never input text.
export interface StoreError {
  readonly code: StoreErrorCode;
  readonly file: string;
}

export type Applied = "added" | "repeat" | "replaced" | "moved" | "replaced_moved" | "bad_key";
type ClaudeCapture = (outcome: Applied, stored: DedupeEntry, claimed: boolean) => boolean;

export interface StoreRowCounters {
  readonly bad_key: number;
  readonly model_folds: number;
  readonly other_models: number;
}

export interface FlushStats {
  readonly written: number;
  readonly pruned: number;
  readonly madeRefused: boolean;
}

export function failure(code: StoreErrorCode, file: string): Result<never, StoreError> {
  return err({ code, file });
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type Json = Readonly<Record<string, unknown>>;

function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isIdNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isText(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

// Absent gives undefined. Other read and JSON errors fail closed.
export function readJson(
  dataDir: string, name: string, cap: number, deps: FsDeps, capError: "store_corrupt" | "store_too_large" = "store_corrupt",
): Result<unknown, StoreError> {
  const read = safeRead(join(dataDir, name), cap, deps);
  if (!read.ok) {
    if (read.error.code === "not_found") return ok(undefined);
    return failure(read.error.code === "too_large" ? capError : "store_corrupt", name);
  }
  try {
    return ok(JSON.parse(read.value));
  } catch {
    return failure("store_corrupt", name);
  }
}

function needsStoreWrite(dataDir: string, deps: FsDeps): Result<boolean, StoreError> {
  const meta = readJson(dataDir, STORE_FILE, FILE_CAPS.store, deps);
  if (!meta.ok) return meta;
  if (meta.value === undefined) return ok(true);
  const checked = openVersioned(STORE_FILE, meta.value);
  return checked.ok ? ok(checked.value["version"] !== STORE_VERSION) : checked;
}

// The version comes first, so a newer file with a new shape is "newer", not "damaged".
export function openVersioned(name: string, parsed: unknown): Result<Json, StoreError> {
  const body = asObject(parsed);
  if (body === null) return failure("store_corrupt", name);
  const version = body["version"];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return failure("store_corrupt", name);
  }
  if (version > STORE_VERSION) return failure("store_newer", name);
  return ok(body);
}

function parseEntry(value: unknown, day: number): DedupeEntry | null {
  if (!Array.isArray(value) || value.length !== ENTRY_LENGTH) return null;
  const [slot, model, folder, ...columns] = value as unknown[];
  if (!isCount(slot) || dayOfSlot(slot) !== day) return null;
  if (!isText(model, MODEL_NAME) || !isText(folder, FOLDER_NAME)) return null;
  return columns.every(isCount) ? (value as unknown as DedupeEntry) : null;
}

function parseDedupeDay(
  name: string,
  provider: Provider | CappedRoute | typeof GROK,
  day: number,
  parsed: unknown,
  made?: Set<string>,
): Result<Map<string, DedupeEntry>, StoreError> {
  const body = openVersioned(name, parsed);
  if (!body.ok) return body;
  const entries = asObject(body.value["entries"]);
  if (entries === null) return failure("store_corrupt", name);
  const keyPattern = DEDUPE_KEY_PATTERNS[provider];
  const keys = Object.keys(entries);
  if (isCappedRoute(provider) && keys.length > DAY_MAX_KEYS[provider]) return failure("store_corrupt", name);
  const marks = provider === "claude" ? body.value["made"] : undefined;
  const bytes = Math.ceil(keys.length / 8);
  if (marks !== undefined && (typeof marks !== "string" || marks.length !== bytes * 2 || !/^[0-9a-f]*$/.test(marks))) {
    return failure("store_corrupt", name);
  }
  const bits = marks === undefined || made === undefined ? undefined : Buffer.from(marks, "hex");
  const out = new Map<string, DedupeEntry>();
  for (const [index, key] of keys.entries()) {
    const entry = keyPattern.test(key) ? parseEntry(entries[key], day) : null;
    if (entry === null) return failure("store_corrupt", name);
    out.set(key, entry);
    if (((bits?.[index >> 3] ?? 0) & (1 << (index & 7))) !== 0) made?.add(key);
  }
  return ok(out);
}

function loadDedupeDay(
  dataDir: string,
  provider: Provider | CappedRoute,
  day: number,
  deps: FsDeps,
  made?: Set<string>,
): Result<Map<string, DedupeEntry>, StoreError> {
  const name = dedupeFileName(provider, day);
  const read = readJson(dataDir, name, FILE_CAPS.dedupe, deps);
  if (!read.ok) return read;
  return read.value === undefined ? ok(new Map()) : parseDedupeDay(name, provider, day, read.value, made);
}

// The requests of one month. `entries` are in the 15 minute rows and the day rows,
// and `older`, from before the horizon of the 15 minute rows, in the day rows only.
// `leftOut` has keys with no counts, of requests that were not counted because they
// can be counted already.
interface DevinMonth {
  readonly entries: Map<string, DedupeEntry>;
  readonly older: Map<string, DedupeEntry>;
  readonly leftOut: Set<string>;
}

function emptyDevinMonth(): DevinMonth {
  return { entries: new Map(), older: new Map(), leftOut: new Set() };
}

const devinKeysIn = (month: DevinMonth): number => month.entries.size + month.older.size + month.leftOut.size;

// `month` is the day number of the first day of the month.
interface DevinHome {
  readonly month: number;
  readonly rows: boolean;
}

function parseDevinMonth(name: string, month: number, parsed: unknown): Result<DevinMonth, StoreError> {
  const body = openVersioned(name, parsed);
  if (!body.ok) return body;
  const parts: Map<string, DedupeEntry>[] = [];
  for (const field of ["entries", "older"]) {
    const saved = asObject(body.value[field]);
    if (saved === null) return failure("store_corrupt", name);
    const part = new Map<string, DedupeEntry>();
    for (const [key, value] of Object.entries(saved)) {
      const slot = Array.isArray(value) && isCount(value[0]) ? value[0] : null;
      const entry = slot === null || !LEDGER_KEY.test(key) || devinMonthOf(slot) !== month
        ? null : parseEntry(value, dayOfSlot(slot));
      if (entry === null) return failure("store_corrupt", name);
      part.set(key, entry);
    }
    parts.push(part);
  }
  // A file with no such list is from before the list.
  const list = body.value["left_out"] === undefined ? [] : body.value["left_out"];
  if (!Array.isArray(list) || !list.every((key): key is string => typeof key === "string" && LEDGER_KEY.test(key))) {
    return failure("store_corrupt", name);
  }
  const [entries = new Map<string, DedupeEntry>(), older = new Map<string, DedupeEntry>()] = parts;
  const read: DevinMonth = { entries, older, leftOut: new Set(list) };
  return devinKeysIn(read) > DEVIN_MONTH_MAX_KEYS ? failure("store_corrupt", name) : ok(read);
}

function devinMonthOf(slot: number): number {
  return Date.parse(`${monthName(slot)}-01T00:00:00Z`) / DAY_MS;
}

// The Grok turns of one UTC day. An entry sits under the first key of its turn
// and model. An alias is a later name of it, and gives that key at once.
interface GrokDay {
  readonly entries: Map<string, DedupeEntry>;
  readonly aliases: Map<string, string>;
}

function emptyGrokDay(): GrokDay {
  return { entries: new Map(), aliases: new Map() };
}

function parseGrokDay(name: string, day: number, parsed: unknown): Result<GrokDay, StoreError> {
  const entries = parseDedupeDay(name, GROK, day, parsed);
  if (!entries.ok) return entries;
  const given = asObject(asObject(parsed)?.["aliases"]);
  if (given === null) return failure("store_corrupt", name);
  const aliases = new Map<string, string>();
  for (const [alias, key] of Object.entries(given)) {
    if (!LEDGER_KEY.test(alias) || typeof key !== "string" || !entries.value.has(key)) return failure("store_corrupt", name);
    aliases.set(alias, key);
  }
  if (entries.value.size + aliases.size > GROK_DAY_MAX_NAMES) return failure("store_corrupt", name);
  return ok({ entries: entries.value, aliases });
}

interface GrokHome {
  readonly day: number;
  readonly key: string;
}

function sameHome(a: GrokHome, b: GrokHome): boolean {
  return a.day === b.day && a.key === b.key;
}

// Grok days, with the day and entry of each of their names.
class GrokIndex {
  readonly days = new Map<number, GrokDay>();
  readonly dirty = new Set<number>();
  // The model names of the rows.
  readonly models = new Set<string>();
  readonly #homes = new Map<string, GrokHome>();
  #entries = 0;

  get entries(): number {
    return this.#entries;
  }

  load(day: number, held: GrokDay): void {
    this.days.set(day, held);
    for (const [key, entry] of held.entries) {
      this.#homes.set(key, { day, key });
      this.models.add(entry[MODEL_INDEX]);
    }
    for (const [alias, key] of held.aliases) this.#homes.set(alias, { day, key });
    this.#entries += held.entries.size;
  }

  find(name: string): GrokHome | undefined {
    return this.#homes.get(name);
  }

  at(day: number): GrokDay {
    const held = this.days.get(day);
    if (held !== undefined) return held;
    const made = emptyGrokDay();
    this.days.set(day, made);
    return made;
  }

  entryAt({ day, key }: GrokHome): DedupeEntry | undefined {
    return this.days.get(day)?.entries.get(key);
  }

  heldBy(name: string): DedupeEntry | undefined {
    const home = this.#homes.get(name);
    return home === undefined ? undefined : this.entryAt(home);
  }

  // The first time of the row, the only time that it has.
  slotAt(home: GrokHome): number {
    return this.entryAt(home)?.[SLOT_INDEX] ?? 0;
  }

  put(home: GrokHome, entry: DedupeEntry): void {
    const held = this.at(home.day);
    if (!held.entries.has(home.key)) this.#entries += 1;
    held.entries.set(home.key, entry);
    this.models.add(entry[MODEL_INDEX]);
    this.#homes.set(home.key, home);
    this.dirty.add(home.day);
  }

  // A name that leads to an entry already stays as it is.
  name(name: string, home: GrokHome): void {
    if (this.#homes.has(name)) return;
    this.at(home.day).aliases.set(name, home.key);
    this.#homes.set(name, home);
    this.dirty.add(home.day);
  }

  // Leads an alias to `home`, unless the row that it leads to now is later. A
  // flush writes the old day and the new day in one commit.
  lead(alias: string, home: GrokHome): void {
    const old = this.#homes.get(alias);
    if (old !== undefined) {
      if (sameHome(old, home) || this.slotAt(home) < this.slotAt(old)) return;
      this.drop(alias);
    }
    this.name(alias, home);
  }

  drop(alias: string): void {
    const old = this.#homes.get(alias);
    if (old === undefined) return;
    this.at(old.day).aliases.delete(alias);
    this.#homes.delete(alias);
    this.dirty.add(old.day);
  }

  // True when the day of `home` can take `count` more names.
  hasRoom(day: number, count: number): boolean {
    const held = this.days.get(day);
    return (held?.entries.size ?? 0) + (held?.aliases.size ?? 0) + count <= GROK_DAY_MAX_NAMES;
  }
}

function grokName(...parts: readonly string[]): string {
  return rowDigest(Buffer.from(JSON.stringify(parts)));
}

// Each counted turn has this name for its end and its form.
function grokFormEnd(split: boolean, at: number): string {
  return grokName("form-end", split ? "split" : "whole", String(at));
}

// The key of one model of a turn, by its end.
function grokEndKey(at: number, model: string): string {
  return grokName("end", String(at), model);
}

function grokEntry(at: number, model: string, tokens: TokenRecord): DedupeEntry {
  return [slotOf(at), model, UNKNOWN_FOLDER, tokens.input, tokens.cacheWrite5m, tokens.cacheWrite1h, tokens.cacheRead, tokens.output];
}

function totalOf(entry: DedupeEntry): number {
  return columnsOf(entry).reduce((sum, count) => sum + count, 0);
}

// Where a counted Grok row goes.
interface GrokSink {
  // Loads the day, before a new entry goes into it.
  readonly open: (day: number) => Result<null, StoreError>;
  // The entry as it is counted, or null when the row is not taken.
  readonly add: (entry: DedupeEntry) => Result<DedupeEntry | null, StoreError>;
  readonly swap: (held: DedupeEntry, next: DedupeEntry) => Result<null, StoreError>;
}

// "other_form" is a later state of a turn that was counted in the other form: it
// is not counted. "name_reused" comes once for a turn that is not known to have
// grown from the rows of its turn name.
export type GrokOutcome = Applied | "day_full" | "other_form" | "name_reused";

// One model of the new state, and what the index holds for it.
interface GrokRow {
  readonly key: string;
  readonly turnName: string;
  // The row with the same end and model, and the row of the turn name.
  readonly exact: GrokHome | undefined;
  readonly named: GrokHome | undefined;
  readonly held: DedupeEntry | undefined;
  readonly incoming: DedupeEntry;
}

// A model that the turn name of a split turn still holds, and the new state does not have.
interface GoneModel {
  readonly turnName: string;
  readonly held: DedupeEntry;
}

// "growth" counts against the rows of the turn name, "other" counts under the
// end of the turn, and "unsure" counts nothing.
type GrokVerdict = "growth" | "unsure" | "other";

function grokModelTurnName(session: string, ref: string, model: string): string {
  return grokName("turn", session, ref, model);
}

function hasSmallerColumn(entry: DedupeEntry, than: DedupeEntry): boolean {
  const limits = columnsOf(than);
  return columnsOf(entry).some((count, column) => count < (limits[column] ?? 0));
}

// A model with no named row is new, and a turn can grow by a model.
function canHaveGrown({ held, incoming }: GrokRow): boolean {
  return held === undefined || (incoming[SLOT_INDEX] >= held[SLOT_INDEX] && !hasSmallerColumn(incoming, held));
}

function canBeOlder({ held, incoming }: GrokRow): boolean {
  return held !== undefined && incoming[SLOT_INDEX] <= held[SLOT_INDEX] && !hasSmallerColumn(held, incoming);
}

// The whole turn: a state after the last held row, with a token column that is
// smaller in the sum of all models.
function isLaterAndSmaller(held: readonly DedupeEntry[], incoming: readonly DedupeEntry[]): boolean {
  const last = (entries: readonly DedupeEntry[]): number => Math.max(...entries.map((entry) => entry[SLOT_INDEX]));
  const sum = (entries: readonly DedupeEntry[], column: number): number =>
    entries.reduce((total, entry) => total + tokenAt(entry, column), 0);
  return last(incoming) > last(held) && TOKEN_BUCKETS.some((_, column) => sum(incoming, column) < sum(held, column));
}

// One answer for all models of a turn. A row with the same end and model needs none.
function judgeByName(rows: readonly GrokRow[], gone: readonly GoneModel[]): GrokVerdict {
  const open = rows.filter(({ exact }) => exact === undefined);
  if (open.length === 0) return "growth";
  if (gone.length > 0) {
    const held = [...rows, ...gone].flatMap((row) => row.held === undefined ? [] : [row.held]);
    return isLaterAndSmaller(held, rows.map(({ incoming }) => incoming)) ? "other" : "unsure";
  }
  if (open.every(canHaveGrown)) return "growth";
  return open.every(canBeOlder) ? "unsure" : "other";
}

function lookUpRows(index: GrokIndex, session: string, turn: GrokTurn, wholeName: string): GrokRow[] {
  return turn.uses.map(({ model, tokens }) => {
    const key = grokEndKey(turn.at, model);
    // A turn with no split has one row, so its turn name holds no model.
    const turnName = turn.split ? grokModelTurnName(session, turn.ref, model) : wholeName;
    return {
      key, turnName, exact: index.find(key), named: index.find(turnName), held: index.heldBy(turnName),
      incoming: grokEntry(turn.at, model, tokens),
    };
  });
}

// Not looked up when each row has its end, and its turn name leads there: the
// count is then exact.
function goneModels(index: GrokIndex, session: string, turn: GrokTurn, rows: readonly GrokRow[]): GoneModel[] {
  if (!turn.split || rows.every(({ exact, named }) => exact !== undefined && named !== undefined && sameHome(exact, named))) {
    return [];
  }
  const present = new Set(turn.uses.map(({ model }) => model));
  return [...index.models].flatMap((model) => {
    if (present.has(model)) return [];
    const turnName = grokModelTurnName(session, turn.ref, model);
    const held = index.heldBy(turnName);
    return held === undefined ? [] : [{ turnName, held }];
  });
}

// Adds `incoming` as a new row at `fresh`, or replaces a smaller count of the row
// at `found`. No home means that the row was not taken.
function countRow(
  index: GrokIndex, found: GrokHome | undefined, fresh: GrokHome, incoming: DedupeEntry, sink: GrokSink,
): Result<{ readonly outcome: GrokOutcome; readonly home?: GrokHome }, StoreError> {
  const held = found === undefined ? undefined : index.entryAt(found);
  if (found === undefined || held === undefined) {
    const added = sink.add(incoming);
    if (!added.ok) return added;
    if (added.value === null) return ok({ outcome: "bad_key" });
    index.put(fresh, added.value);
    return ok({ outcome: "added", home: fresh });
  }
  if (totalOf(incoming) <= totalOf(held)) return ok({ outcome: "repeat", home: found });
  const next: DedupeEntry = [held[0], held[1], held[2], incoming[3], incoming[4], incoming[5], incoming[6], incoming[7]];
  const swapped = sink.swap(held, next);
  if (!swapped.ok) return swapped;
  index.put(found, next);
  return ok({ outcome: "replaced", home: found });
}

// Counts the rows as the verdict says, and leads their names to them. `homes` are
// the rows that the turn now has.
function writeRows(
  index: GrokIndex, rows: readonly GrokRow[], verdict: GrokVerdict, formNames: readonly string[], sink: GrokSink,
): Result<{ readonly outcomes: GrokOutcome[]; readonly homes: GrokHome[] }, StoreError> {
  const outcomes: GrokOutcome[] = [];
  const homes: GrokHome[] = [];
  for (const { key, turnName, exact, named, incoming } of rows) {
    if (exact === undefined && verdict === "unsure") {
      outcomes.push("repeat");
      continue;
    }
    const found = exact ?? (verdict === "growth" ? named : undefined);
    const day = found?.day ?? dayOfSlot(incoming[SLOT_INDEX]);
    const opened = sink.open(day);
    if (!opened.ok) return opened;
    // A name that leads to another day can move to this one.
    const names = [...new Set([key, turnName, ...formNames])].filter((name) => index.find(name)?.day !== day);
    if (!index.hasRoom(day, names.length)) {
      outcomes.push("day_full");
      continue;
    }
    const counted = countRow(index, found, { day, key }, incoming, sink);
    if (!counted.ok) return counted;
    const { outcome, home } = counted.value;
    outcomes.push(outcome);
    if (home === undefined) continue;
    for (const name of names) index.name(name, home);
    index.lead(turnName, home);
    homes.push(home);
  }
  return ok({ outcomes, homes });
}

// One turn of the session folder `session`: one row for each of its models, or
// one row for a turn with no split by model. The full rule:
// - A counted row with the same end and model is the turn.
// - Else the turn name leads to the row with the latest end. A turn with no split
//   has one turn name for any model, and its row keeps its first model name.
// - A state that can have grown from the named rows keeps them. An older copy
//   counts nothing. Each other state is another turn: it gets its own rows and
//   the names.
// - In a split turn, growth never removes a model. With a model gone, a later
//   state with a smaller column in the sum of the turn is another turn. Each
//   other state counts nothing, because its form is not known.
// - When the names move to a later turn, a gone model no longer leads to the old one.
// The larger count of a turn replaces the smaller one, at the time of the first.
// A turn that one copy splits by model and another does not counts in the form
// that was read first, and the other copy then leads there with its later states
// too.
function mergeGrokTurn(
  index: GrokIndex, session: string, turn: GrokTurn, sink: GrokSink,
): Result<GrokOutcome[], StoreError> {
  const formNames = (split: boolean): [string, string] =>
    [grokFormEnd(split, turn.at), grokName("form-turn", split ? "split" : "whole", session, turn.ref)];
  const otherNames = formNames(!turn.split);
  const [byEnd, byTurn] = otherNames.map((name) => index.find(name));
  const counted = byEnd ?? byTurn;
  if (counted !== undefined) {
    if (index.hasRoom(counted.day, otherNames.length)) for (const name of otherNames) index.name(name, counted);
    return ok(turn.uses.map(() => byEnd === undefined ? "other_form" : "repeat"));
  }
  const ownNames = formNames(turn.split);
  const [, formTurn] = ownNames;
  // All rows are looked up before one of them moves a name.
  const rows = lookUpRows(index, session, turn, formTurn);
  const gone = goneModels(index, session, turn, rows);
  const verdict = judgeByName(rows, gone);
  const written = writeRows(index, rows, verdict, ownNames, sink);
  if (!written.ok) return written;
  const { outcomes, homes } = written.value;
  // The other form is found by this name, so it leads to the latest row too.
  const [latest] = homes.sort((a, b) => index.slotAt(b) - index.slotAt(a));
  if (latest !== undefined) {
    index.lead(formTurn, latest);
    if (verdict !== "unsure") {
      for (const { turnName, held } of gone) if (held[SLOT_INDEX] < index.slotAt(latest)) index.drop(turnName);
    }
  }
  if (verdict !== "growth") outcomes.push("name_reused");
  return ok(outcomes);
}

function parseBuckets(name: string, parsed: unknown): Result<Map<string, number[]>, StoreError> {
  const body = openVersioned(name, parsed);
  if (!body.ok) return body;
  const rows = asObject(body.value["rows"]);
  if (rows === null) return failure("store_corrupt", name);
  const out = new Map<string, number[]>();
  for (const key of Object.keys(rows)) {
    const row = rows[key];
    if (!BUCKET_KEY.test(key) || !isColumns(row)) return failure("store_corrupt", name);
    out.set(key, row);
  }
  return ok(out);
}

function loadBucketRows(dataDir: string, month: string, deps: FsDeps): Result<Map<string, number[]>, StoreError> {
  if (!MONTH_NAME.test(month)) return failure("internal_error", ".");
  const name = bucketsFileName(month);
  const read = readJson(dataDir, name, FILE_CAPS.buckets, deps, "store_too_large");
  if (!read.ok) return read;
  return read.value === undefined ? ok(new Map()) : parseBuckets(name, read.value);
}

function isColumns(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === BUCKET_COLUMNS && value.every(isCount);
}

function parseDayRow(value: unknown, routeRows: boolean): DayTotals | null {
  const body = asObject(value);
  const models = asObject(body?.["models"]);
  if (body === null || models === null) return null;
  const routes = routeRows ? asObject(body["routes"]) : { claude: body["claude"], codex: body["codex"] };
  if (routes === null) return null;
  const totals = new Map<string, number[]>();
  for (const [route, columns] of Object.entries(routes)) {
    if (!ROUTE_NAME.test(route) || !isColumns(columns)) return null;
    totals.set(route, columns);
  }
  const keys = Object.keys(models);
  if (keys.length > DAYS_MAX_MODELS) return null;
  const rows = new Map<string, number[]>();
  for (const key of keys) {
    const route = DAY_MODEL_KEY.exec(key)?.[1];
    const columns = models[key];
    if (route === undefined || (!routeRows && !isSubscriptionRoute(route)) || !isColumns(columns)) return null;
    rows.set(key, columns);
  }
  return { routes: totals, models: rows };
}

function parseMarks(value: unknown): Map<string, DayMark> | null {
  const body = asObject(value);
  if (body === null) return null;
  const marks = new Map<string, DayMark>();
  for (const [route, value] of Object.entries(body)) {
    const mark = asObject(value);
    const cutThrough = mark?.["cutThrough"];
    if (!ROUTE_NAME.test(route) || mark === null) return null;
    if (cutThrough !== null && (typeof cutThrough !== "string" || !isDateName(cutThrough))) return null;
    marks.set(route, { ...mark, cutThrough });
  }
  return marks;
}

function parseDays(name: string, parsed: unknown): Result<DayRows, StoreError> {
  const body = openVersioned(name, parsed);
  if (!body.ok) return body;
  const routeRows = body.value["version"] === 2;
  let out: DayRows;
  if (routeRows) {
    const marks = parseMarks(body.value["marks"]);
    if (marks === null) return failure("store_corrupt", name);
    out = new DayRows(marks);
  } else {
    const { backfilled, cutThrough } = body.value;
    if (typeof backfilled !== "boolean") return failure("store_corrupt", name);
    if (cutThrough !== null && (typeof cutThrough !== "string" || !isDateName(cutThrough) || !backfilled)) {
      return failure("store_corrupt", name);
    }
    out = new DayRows(backfilled, cutThrough);
  }
  const days = asObject(body.value["days"]);
  if (days === null) return failure("store_corrupt", name);
  const dates = Object.keys(days);
  if (dates.length > MAX_DAY_ROWS) return failure("store_corrupt", name);
  for (const date of dates) {
    const row = isDateName(date) ? parseDayRow(days[date], routeRows) : null;
    if (row === null) return failure("store_corrupt", name);
    out.load(date, row);
  }
  return ok(out);
}

function readDayRows(dataDir: string, deps: FsDeps): Result<DayRows | null, StoreError> {
  const read = readJson(dataDir, DAYS_FILE, FILE_CAPS.days, deps);
  if (!read.ok) return read;
  return read.value === undefined ? ok(null) : parseDays(DAYS_FILE, read.value);
}

// A folder with no days file has no rows or marks.
export function loadDayRows(dataDir: string, deps: FsDeps = defaultDeps()): Result<DayRows, StoreError> {
  const rows = readDayRows(dataDir, deps);
  return rows.ok ? ok(rows.value ?? new DayRows()) : rows;
}

function parsePending(value: unknown): CodexRecord | null {
  const body = asObject(value);
  const counts = asObject(body?.["tokens"]);
  if (body === null || counts === null) return null;
  const { key, at, model, cacheInvalid } = body;
  if (!isText(key, CODEX_KEY) || !isCount(at) || !isText(model, MODEL_NAME) || typeof cacheInvalid !== "boolean") return null;
  const [input, cacheWrite5m, cacheWrite1h, cacheRead, output] = TOKEN_BUCKETS.map((name) => counts[name]);
  if (!isCount(input) || !isCount(cacheWrite5m) || !isCount(cacheWrite1h) || !isCount(cacheRead) || !isCount(output)) return null;
  return { key, at, model, tokens: { input, cacheWrite5m, cacheWrite1h, cacheRead, output }, cacheInvalid };
}

function parseSnapshot(value: unknown): CodexSnapshot | null {
  const body = asObject(value);
  if (body === null) return null;
  const { metaSeen, folderKey, model, previous } = body;
  if (typeof metaSeen !== "boolean" || !isText(folderKey, FOLDER_NAME) || !isText(model, MODEL_NAME)) return null;
  if (previous !== null && !isText(previous, CODEX_KEY)) return null;
  if (body["pending"] === undefined) return { metaSeen, folderKey, model, previous };
  const pending = parsePending(body["pending"]);
  return pending === null ? null : { metaSeen, folderKey, model, previous, pending };
}

type StoredLedgerEntry = LedgerEntry | { readonly unread: Json };

function parseDevinLogEntry(body: Readonly<Record<string, unknown>>, position: LedgerPosition): DevinLedgerEntry | null {
  const { wait, again } = body;
  if (again !== undefined && again !== true) return null;
  const held = wait === undefined ? null : asObject(wait);
  const since = held?.["since"];
  const row = held?.["row"];
  if (wait !== undefined && !(isCount(since) && isCount(row))) return null;
  return {
    provider: DEVIN_LOG, ...position, codex: null,
    ...(isCount(since) && isCount(row) ? { wait: { since, row } } : {}),
    ...(again === true ? { again } : {}),
  };
}

function parseLedgerEntry(value: unknown): StoredLedgerEntry | null {
  const body = asObject(value);
  if (body === null) return null;
  const { provider, dev, ino, size, offset, codex } = body;
  const mtimeMs = body["mtimeMs"] ?? null;
  const rev = body["rev"] ?? 0;
  if (!isText(provider, ROUTE_NAME)) return null;
  if (!isIdNumber(dev) || !isIdNumber(ino) || !isCount(size) || !isCount(offset) || offset > size) return null;
  if (mtimeMs !== null && !isIdNumber(mtimeMs)) return null;
  if (!isCount(rev)) return null;
  const position = { dev, ino, size, offset, mtimeMs };
  if (isLocalRoute(provider) || provider === GROK) return codex === null ? { provider, ...position, codex: null } : null;
  if (provider === DEVIN_LOG) return codex === null ? parseDevinLogEntry(body, position) : null;
  if (!isSubscriptionRoute(provider)) {
    return codex === null || parseSnapshot(codex) !== null ? { unread: body } : null;
  }
  const { replayEnd, made } = body;
  if (provider === "claude") {
    if (codex !== null || made !== undefined) return null;
    if (replayEnd === undefined) return { provider, ...position, rev, codex: null };
    if (!isCount(replayEnd) || replayEnd <= offset || replayEnd > size) return null;
    return { provider, ...position, rev, codex: null, replayEnd };
  }
  const snapshot = parseSnapshot(codex);
  if (snapshot === null || replayEnd !== undefined || (made !== undefined && made !== true)) return null;
  return { provider, ...position, codex: snapshot, ...(made === true ? { made } : {}) };
}

function parseLedger(parsed: unknown): Result<Map<string, StoredLedgerEntry>, StoreError> {
  const body = openVersioned(LEDGER_FILE, parsed);
  if (!body.ok) return body;
  const files = asObject(body.value["files"]);
  if (files === null) return failure("store_corrupt", LEDGER_FILE);
  const out = new Map<string, StoredLedgerEntry>();
  for (const key of Object.keys(files)) {
    const entry = LEDGER_KEY.test(key) ? parseLedgerEntry(files[key]) : null;
    if (entry === null) return failure("store_corrupt", LEDGER_FILE);
    out.set(key, entry);
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Readers for other commands
// ---------------------------------------------------------------------------

// The rows of one month: "slot|provider|model|folder" to the five buckets.
// A month with no file is empty.
export function loadBucketMonth(
  dataDir: string,
  month: string,
  deps: FsDeps = defaultDeps(),
): Result<ReadonlyMap<string, readonly number[]>, StoreError> {
  return loadBucketRows(dataDir, month, deps);
}

interface DayFile {
  readonly provider: Provider | typeof GROK;
  readonly day: number;
}

// The dedupe day files in the data folder, from the horizon on. Older ones are
// returned separately, for pruning, and so are the Grok days that are still kept.
interface DayFiles {
  readonly inHorizon: readonly DayFile[];
  readonly grokPast: readonly number[];
  readonly expired: readonly string[];
  readonly holdsDevin: boolean;
  // The first day of each month with requests of Devin's own database.
  readonly devinMonths: readonly number[];
}

function listDayFiles(dataDir: string, nowMs: number): Result<DayFiles, StoreError> {
  const horizonDay = horizonDayOf(nowMs);
  const floorDay = dedupeFloorDayOf(nowMs);
  const listing = listDir(dataDir, MAX_DATA_DIR_NAMES);
  if (!listing.ok) return failure("internal_error", ".");
  if (listing.value.capped) return failure("store_corrupt", ".");
  const inHorizon: DayFile[] = [];
  const expired: string[] = [];
  const grokPast: number[] = [];
  const devinMonths: number[] = [];
  // A month before this one has no day that a day row can still have.
  const devinFloorDay = Math.floor(nowMs / DAY_MS) - DAYS_HORIZON_DAYS - 31;
  let holdsDevin = false;
  for (const name of [...listing.value.names].sort()) {
    const match = DEDUPE_NAME.exec(name);
    const day = match === null ? null : dayFromName(match[2] ?? "");
    if (match === null || day === null) continue;
    if (match[1] === "devin") holdsDevin = true;
    if (match[1] === DEVIN_DB) {
      const month = devinFileMonth(name);
      if (month === null) continue;
      if (month < devinFloorDay) expired.push(name);
      else devinMonths.push(month);
    } else if (day < floorDay) {
      expired.push(name);
    } else if (day >= horizonDay) {
      const provider = match[1] ?? "claude";
      if (isSubscriptionRoute(provider) || provider === GROK) inHorizon.push({ provider, day });
    } else if (match[1] === GROK) {
      grokPast.push(day);
    }
  }
  return ok({ inHorizon, grokPast, expired, holdsDevin, devinMonths });
}

// Doctor only: the count of the Grok usage files that the ledger holds.
export function grokFileCount(dataDir: string, deps: FsDeps = defaultDeps()): Result<number, StoreError> {
  const saved = readJson(dataDir, LEDGER_FILE, FILE_CAPS.ledger, deps);
  if (!saved.ok) return saved;
  if (saved.value === undefined) return ok(0);
  const ledger = parseLedger(saved.value);
  if (!ledger.ok) return ledger;
  return ok([...ledger.value.values()].filter((entry) => !("unread" in entry) && entry.provider === GROK).length);
}

// Doctor only: how many native Claude keys sit in more than one day file. A
// restamped fork across days counts twice; the real-data check expects 0.
export function crossDayClaudeKeys(
  dataDir: string,
  nowMs: number,
  deps: FsDeps = defaultDeps(),
): Result<number, StoreError> {
  const files = listDayFiles(dataDir, nowMs);
  if (!files.ok) return files;
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const file of files.value.inHorizon) {
    if (file.provider !== "claude") continue;
    const loaded = loadDedupeDay(dataDir, "claude", file.day, deps);
    if (!loaded.ok) return loaded;
    for (const key of loaded.value.keys()) {
      if (isProxyKey(key)) continue;
      if (seen.has(key)) {
        repeated.add(key);
      } else {
        seen.add(key);
      }
    }
  }
  return ok(repeated.size);
}

// ---------------------------------------------------------------------------
// The working set of one pass
// ---------------------------------------------------------------------------

function tokenAt(entry: DedupeEntry, column: number): number {
  const value = entry[FIRST_BUCKET_INDEX + column];
  return typeof value === "number" ? value : 0;
}

function columnsOf(entry: DedupeEntry): number[] {
  return TOKEN_BUCKETS.map((_, column) => tokenAt(entry, column));
}

// What the backfill knows about the bucket files: the first slot they hold and
// the local days that have a row in them.
interface BackfillGuard {
  firstSlot: number;
  readonly dates: Set<string>;
}

export interface BackfillStats {
  // Entries added to the day rows.
  readonly rows: number;
  // True when a limit ended the backfill before it had read everything.
  readonly cut: boolean;
}

function rowDigest(raw: Uint8Array): string {
  return createHash("sha256").update(raw).digest("hex");
}

type LocalOutcome = "added" | "skipped" | "day_full" | "no_room";

function sameLedgerEntry(a: LedgerEntry, b: LedgerEntry): boolean {
  if (a.provider !== b.provider || a.dev !== b.dev || a.ino !== b.ino) return false;
  if (a.size !== b.size || a.offset !== b.offset || a.mtimeMs !== b.mtimeMs || a.rev !== b.rev) return false;
  if (a.replayEnd !== b.replayEnd || a.made !== b.made) return false;
  if (a.provider === DEVIN_LOG && b.provider === DEVIN_LOG
    && (a.again !== b.again || a.wait?.since !== b.wait?.since || a.wait?.row !== b.wait?.row)) return false;
  if (a.codex === null || b.codex === null) return a.codex === b.codex;
  return (
    a.codex.metaSeen === b.codex.metaSeen &&
    a.codex.folderKey === b.codex.folderKey &&
    a.codex.model === b.codex.model &&
    a.codex.previous === b.codex.previous &&
    a.codex.pending?.key === b.codex.pending?.key
  );
}

function hasTokens(entry: DedupeEntry): boolean {
  return columnsOf(entry).some((count) => count > 0);
}

interface BucketMonth {
  readonly name: string;
  readonly rows: Map<string, number[]>;
  readonly models: Map<string, Set<string>>;
}

function admitModel(month: BucketMonth, route: string, model: string): void {
  if (model === "other") return;
  const models = month.models.get(route);
  if (models === undefined) month.models.set(route, new Set([model]));
  else models.add(model);
}

// Where applyClaude finds a key: the dedupe day of the row (`own`), and the day
// that holds the counted entry (`heldDay`, `held`). With no entry, both are the
// own day.
interface ClaudeLookup {
  readonly own: Map<string, DedupeEntry>;
  readonly heldDay: number;
  readonly held: Map<string, DedupeEntry>;
  readonly existing: DedupeEntry | undefined;
}

// What open needs besides the folder: the zone of the local days, the time of the
// pass, and the most message keys that the backfill holds in memory.
export interface StoreSetup {
  readonly zone: Zone;
  readonly nowMs: number;
  readonly backfillKeys: number;
}

export class Store {
  readonly #dataDir: string;
  readonly #deps: FsDeps;
  readonly #ledger: Map<string, StoredLedgerEntry>;
  readonly #codexDays: readonly number[];
  readonly #grokDays: readonly number[];
  // The kept Grok days before the horizon, and the names of those that are read.
  // No row goes into them.
  readonly #grokPast: ReadonlySet<number>;
  readonly #grokPastNames = new Map<number, ReadonlyMap<string, string>>();
  readonly #grok = new GrokIndex();
  // The Grok turns before the horizon that the backfill collects.
  readonly #oldGrok = new GrokIndex();
  #grokLoaded = false;
  // The requests of Devin's own database, read when the first one is asked for.
  readonly #devinMonthFiles: readonly number[];
  readonly #devinMonths = new Map<number, DevinMonth>();
  readonly #devinHomes = new Map<string, DevinHome>();
  // The keys with no counts, of all months.
  readonly #devinLeftOut = new Set<string>();
  readonly #devinDirty = new Set<number>();
  #devinLoaded = false;
  readonly #expired: readonly string[];
  readonly #needsStoreFile: boolean;
  readonly #claude = new Map<number, Map<string, DedupeEntry>>();
  readonly #claudeDirty = new Set<number>();
  readonly #claudeMade = new Map<number, Set<string>>();
  readonly #codex = new Map<string, DedupeEntry>();
  readonly #codexDirty = new Set<number>();
  readonly #local: Readonly<Record<LocalRoute, Map<number, Map<string, DedupeEntry>>>> = { kimi: new Map() };
  readonly #localDirty: Readonly<Record<LocalRoute, Set<number>>> = { kimi: new Set() };
  readonly #months = new Map<string, BucketMonth>();
  readonly #rowCounters = { bad_key: 0, model_folds: 0, other_models: 0 };
  readonly #monthOfDay = new Map<number, string>();
  readonly #monthsDirty = new Set<string>();
  readonly #days: DayRows;
  readonly #zone: Zone;
  readonly #cutoffDate: string;
  // The rows before the horizon that the backfill collects, until finishBackfill
  // adds them to the day rows. Claude by "UTC day|key", Codex by key.
  readonly #oldClaude = new Map<string, DedupeEntry>();
  readonly #oldCodex = new Map<string, DedupeEntry>();
  readonly #oldLocal: Readonly<Record<LocalRoute, Map<number, Set<string>>>> = { kimi: new Map() };
  #oldLocalCount = 0;
  readonly #keyLimit: number;
  readonly #nowMs: number;
  // The first instant and the month of the 15 minute rows. A bucket month before
  // it is not read by collect.
  readonly #horizonMs: number;
  readonly #horizonMonth: string;
  // The first dedupe day of the horizon. The days before it are pruned.
  readonly #horizonDay: number;
  readonly #lastDay: number;
  readonly #guards = new Map<string, BackfillGuard>();
  #backfillCut = false;
  #promptsAdded = false;
  // Codex events with no key that the backfill added at once.
  #keyless = 0;
  #codexLoaded = false;
  #ledgerDirty = false;
  #underflow = 0;

  private constructor(
    dataDir: string,
    deps: FsDeps,
    ledger: Map<string, StoredLedgerEntry>,
    files: DayFiles,
    needsStoreFile: boolean,
    days: DayRows,
    setup: StoreSetup,
  ) {
    this.#dataDir = dataDir;
    this.#deps = deps;
    this.#ledger = ledger;
    this.#codexDays = files.inHorizon.filter((f) => f.provider === "codex").map((f) => f.day);
    this.#grokDays = files.inHorizon.filter((f) => f.provider === GROK).map((f) => f.day);
    this.#grokPast = new Set(files.grokPast);
    this.#devinMonthFiles = files.devinMonths;
    this.#expired = files.expired;
    this.#needsStoreFile = needsStoreFile;
    this.#days = days;
    this.#zone = setup.zone;
    this.#cutoffDate = cutoffDateOf(setup.zone, setup.nowMs);
    this.#keyLimit = setup.backfillKeys;
    this.#nowMs = setup.nowMs;
    this.#horizonMs = horizonStartMs(setup.nowMs);
    this.#horizonMonth = monthName(slotOf(this.#horizonMs));
    this.#horizonDay = horizonDayOf(setup.nowMs);
    this.#lastDay = dayOfSlot(slotOf(setup.nowMs));
  }

  // Completes a flush that a stop cut short, removes the temp files of killed
  // writes, reads store.json and the ledger, and lists the dedupe days. Dedupe
  // days and bucket months are read later, when a row needs them. The caller
  // holds the collect lock: no flush runs while the journal and the temp files
  // are handled. A newer or damaged store.json stops it before any change.
  // The zone of `setup` sets the local days. Open reads bucket months for the
  // pending routes. It adds those buckets to the totals only if days.json is absent.
  static open(dataDir: string, setup: StoreSetup, deps: FsDeps = defaultDeps()): Result<Store, StoreError> {
    const { nowMs } = setup;
    const meta = needsStoreWrite(dataDir, deps);
    if (!meta.ok) return meta;
    const committed = completeStoppedFlush(dataDir, deps);
    if (!committed.ok) return committed;
    const writeMeta = committed.value.includes(STORE_FILE) ? needsStoreWrite(dataDir, deps) : meta;
    if (!writeMeta.ok) return writeMeta;
    const swept = removeOldTemps(dataDir, nowMs, LOCK_STALE_MS, MAX_DATA_DIR_NAMES);
    if (!swept.ok) return failure("internal_error", ".");
    const saved = readJson(dataDir, LEDGER_FILE, FILE_CAPS.ledger, deps);
    if (!saved.ok) return saved;
    const ledger = saved.value === undefined ? ok(new Map<string, StoredLedgerEntry>()) : parseLedger(saved.value);
    if (!ledger.ok) return ledger;
    const files = listDayFiles(dataDir, nowMs);
    if (!files.ok) return files;
    const days = readDayRows(dataDir, deps);
    if (!days.ok) return days;
    const store = new Store(dataDir, deps, ledger.value, files.value, writeMeta.value, days.value ?? new DayRows(), setup);
    if (store.needsBackfill) {
      const folded = store.#foldBucketFiles(days.value === null);
      if (!folded.ok) return folded;
    }
    // Each flush with Devin use writes the mark. Use with no mark says that days.json was lost.
    const holdsDevin = files.value.holdsDevin || store.#days.dates().some((date) => store.#days.get(date)?.routes.has("devin"));
    if (holdsDevin && !store.#days.hasMark("devin")) {
      const restored = store.#restoreDevin();
      if (!restored.ok) return restored;
    }
    // Each flush with a request of Devin's database writes the native part of the
    // mark. Requests with no such part say that days.json was lost.
    if (files.value.devinMonths.length > 0 && store.devinNative() === undefined) {
      const restored = store.#restoreDevinRequests();
      if (!restored.ok) return restored;
    }
    return ok(store);
  }

  get bucketUnderflow(): number {
    return this.#underflow;
  }

  get rowCounters(): StoreRowCounters {
    return { ...this.#rowCounters };
  }

  // --- the backfill of the day rows ---

  get needsBackfill(): boolean {
    return this.pendingBackfillRoutes.length > 0;
  }

  get pendingBackfillRoutes(): readonly (typeof READ_ROUTES)[number][] {
    return READ_ROUTES.filter((route) => !this.#days.hasMark(route));
  }

  // Old bucket months stay on disk. The backfill checks each pending route
  // against its own bucket rows. A bad file before the horizon cuts the backfill.
  #foldBucketFiles(rebuild: boolean): Result<null, StoreError> {
    const listing = listDir(this.#dataDir, MAX_DATA_DIR_NAMES);
    if (!listing.ok) return failure("internal_error", ".");
    if (listing.value.capped) return failure("store_corrupt", ".");
    for (const route of this.pendingBackfillRoutes) {
      this.#guards.set(route, { firstSlot: Number.POSITIVE_INFINITY, dates: new Set() });
    }
    for (const file of [...listing.value.names].sort()) {
      if (!BUCKETS_NAME.test(file)) continue;
      const month = file.slice("buckets-".length, -".json".length);
      const loaded = loadBucketRows(this.#dataDir, month, this.#deps);
      if (!loaded.ok) {
        if (month >= this.#horizonMonth) return loaded;
        this.#backfillCut = true;
        continue;
      }
      for (const [key, columns] of loaded.value) {
        const parts = parseBucketKey(key);
        if (parts === null) continue;
        const guard = this.#guards.get(parts.route);
        if (!rebuild && guard === undefined) continue;
        const date = localDateOf(this.#zone, parts.slot * SLOT_MS);
        if (rebuild) this.#days.add(date, parts.route, parts.model, columns, 1);
        if (guard === undefined) continue;
        guard.dates.add(date);
        guard.firstSlot = Math.min(guard.firstSlot, parts.slot);
      }
    }
    return ok(null);
  }

  // The day of a row before the horizon, or null when the backfill does not
  // take it: the day is past the day horizon, or the buckets hold it.
  #backfillDate(route: string, slot: number, wholeDay = false): string | null {
    const guard = this.#guards.get(route);
    if (guard === undefined) return null;
    const date = localDateOf(this.#zone, slot * SLOT_MS);
    if (date < this.#cutoffDate) return null;
    return !guard.dates.has(date) || (!wholeDay && slot < guard.firstSlot) ? date : null;
  }

  #hasKeyRoom(): boolean {
    if (this.#oldClaude.size + this.#oldCodex.size + this.#oldLocalCount + this.#oldGrok.entries < this.#keyLimit) return true;
    this.#backfillCut = true;
    return false;
  }

  // As in applyClaude, decideDuplicate merges two rows of a reply. Only proxy
  // keys can match an adjacent UTC day. Look only at rows eligible for backfill.
  backfillClaude(key: string, incoming: DedupeEntry): void {
    const route = routeOfClaudeKey(key);
    const proxy = isProxyKey(key);
    // Proxy replies cannot fill part of a date that already has rows for their route.
    if (this.#backfillDate(route, incoming[SLOT_INDEX], proxy) === null) return;
    const day = dayOfSlot(incoming[SLOT_INDEX]);
    const ownKey = `${day}|${key}`;
    let heldKey = ownKey;
    let existing = this.#oldClaude.get(ownKey);
    if (existing === undefined && proxy) {
      for (const near of [day - 1, day + 1]) {
        const nearKey = `${near}|${key}`;
        const entry = this.#oldClaude.get(nearKey);
        if (entry === undefined) continue;
        heldKey = nearKey;
        existing = entry;
        break;
      }
    }
    if (existing === undefined) {
      if (this.#hasKeyRoom()) this.#oldClaude.set(ownKey, incoming);
      return;
    }
    const { outcome, entry } = decideDuplicate(existing, incoming);
    if (outcome === "repeat") return;
    const move = outcome !== "replaced";
    if (move && heldKey !== ownKey) this.#oldClaude.delete(heldKey);
    this.#oldClaude.set(move ? ownKey : heldKey, entry);
  }

  // Codex, as applyCodex does: one count for each key, at its earliest slot. An
  // event with no key is only added.
  backfillCodex(key: string | null, incoming: DedupeEntry): void {
    const date = this.#backfillDate("codex", incoming[SLOT_INDEX]);
    if (date === null) return;
    if (key === null) {
      this.#days.add(date, "codex", incoming[MODEL_INDEX], columnsOf(incoming), 1);
      this.#keyless += 1;
      return;
    }
    const existing = this.#oldCodex.get(key);
    if (existing === undefined) {
      if (this.#hasKeyRoom()) this.#oldCodex.set(key, incoming);
      return;
    }
    if (incoming[SLOT_INDEX] < existing[SLOT_INDEX]) this.#oldCodex.set(key, mergeEntries(existing, incoming, false, true));
  }

  // As applyGrok does, for a turn before the horizon: it goes to day totals only.
  backfillGrok(session: string, turn: GrokTurn): Result<readonly GrokOutcome[], StoreError> {
    return mergeGrokTurn(this.#oldGrok, session, turn, {
      open: () => ok(null),
      add: (entry) => {
        const taken = this.#backfillDate(GROK, entry[SLOT_INDEX]) !== null && this.#validBucket(GROK, entry) && this.#hasKeyRoom();
        return ok(taken ? entry : null);
      },
      swap: () => ok(null),
    });
  }

  // Historical local rows go to day totals only; the UTC day bounds dedupe.
  backfillKimi(raw: Uint8Array, incoming: DedupeEntry): void {
    this.#backfillLocal("kimi", rowDigest(raw), incoming);
  }

  #backfillLocal(route: LocalRoute, key: string, incoming: DedupeEntry): LocalOutcome {
    const slot = incoming[SLOT_INDEX];
    const day = dayOfSlot(slot);
    if (day >= this.#horizonDay) return "skipped";
    const date = this.#backfillDate(route, slot);
    if (date === null || !this.#validBucket(route, incoming)) return "skipped";
    const claimed = this.#claimOldKey(route, day, key);
    if (claimed === "added") this.#days.add(date, route, incoming[MODEL_INDEX], columnsOf(incoming), 1);
    return claimed;
  }

  // Takes the key of a row before the horizon. Only "added" lets the row count.
  #claimOldKey(route: LocalRoute, day: number, key: string): LocalOutcome {
    const days = this.#oldLocal[route];
    const keys = days.get(day);
    if (keys?.has(key)) return "skipped";
    if ((keys?.size ?? 0) >= DAY_MAX_KEYS[route]) {
      this.#backfillCut = true;
      return "day_full";
    }
    if (!this.#hasKeyRoom()) return "no_room";
    if (keys === undefined) days.set(day, new Set([key]));
    else keys.add(key);
    this.#oldLocalCount += 1;
    return "added";
  }

  #addPrompt(entry: DedupeEntry): void {
    const name = entry[MODEL_INDEX];
    const estimate = name.endsWith(ESTIMATE_SUFFIX);
    this.#promptsAdded = true;
    this.#days.addPrompt(localDateOf(this.#zone, entry[SLOT_INDEX] * SLOT_MS),
      estimate ? name.slice(0, -ESTIMATE_SUFFIX.length) : name, !estimate && hasTokens(entry));
  }

  // A days file with no Devin mark lost the prompts. The dedupe days give back each
  // prompt from the horizon on, and the bucket rows give back the tokens. The sign
  // covers the time before. The mark says that no Devin log from before the horizon
  // was read, so an earlier build reads its own logs for that time.
  #restoreDevin(): Result<null, StoreError> {
    for (let day = this.#horizonDay; day <= this.#lastDay; day += 1) {
      const entries = loadDedupeDay(this.#dataDir, "devin", day, this.#deps);
      if (!entries.ok) return entries;
      for (const entry of entries.value.values()) this.#addPrompt(entry);
    }
    this.#days.markBackfilled("devin", null, this.#horizonMs);
    this.noteUncounted("devin", this.#horizonMs - 1);
    return ok(null);
  }

  // The buckets give back the requests in the 15 minute rows. The older ones are
  // only here. The mark has no list of dates any more: the next read builds it again.
  #restoreDevinRequests(): Result<null, StoreError> {
    const loaded = this.#loadDevinRequests();
    if (!loaded.ok) return loaded;
    this.#days.markBackfilled("devin", null, this.#horizonMs);
    for (const { older } of this.#devinMonths.values()) {
      for (const entry of older.values()) this.#addDayOnly(entry, 1);
    }
    this.saveDevinNative({ rebuild: true });
    this.noteUncounted("devin", this.#deps.nowMs());
    return ok(null);
  }

  // Adds the collected rows to the day rows and marks the backfill as done. It
  // runs once: the next open finds the mark. `cut` says that the scan ended
  // before it had read everything; the mark then keeps the last day that the
  // rows before the horizon may not cover. A Codex key that the dedupe days of the
  // horizon hold is counted there already, also when the old copy has another time.
  finishBackfill(cut: boolean): Result<BackfillStats, StoreError> {
    const loaded = this.#oldCodex.size > 0 ? this.#loadCodexDays() : ok(null);
    if (!loaded.ok) return loaded;
    let rows = this.#keyless + this.#oldLocalCount;
    const fold = (route: (typeof READ_ROUTES)[number], entry: DedupeEntry): void => {
      const date = localDateOf(this.#zone, entry[SLOT_INDEX] * SLOT_MS);
      this.#days.add(date, route, entry[MODEL_INDEX], columnsOf(entry), 1);
      rows += 1;
    };
    for (const [key, entry] of this.#oldClaude) fold(routeOfClaudeKey(key), entry);
    for (const [key, entry] of this.#oldCodex) {
      if (!this.#codex.has(key)) fold("codex", entry);
    }
    for (const { entries } of this.#oldGrok.days.values()) {
      for (const entry of entries.values()) fold(GROK, entry);
    }
    this.#oldGrok.days.clear();
    this.#oldClaude.clear();
    this.#oldCodex.clear();
    for (const route of LOCAL_ROUTES) this.#oldLocal[route].clear();
    this.#oldLocalCount = 0;
    // A commit saves a Grok row, in a day file or a bucket month, together with the
    // Grok mark. A row with no mark says that the day sums were lost, and a removed
    // session gives no use back.
    const grokRows = this.#grokDays.length + this.#grokPast.size + (this.#guards.get(GROK)?.dates.size ?? 0);
    const grokLost = !this.#days.hasMark(GROK) && grokRows > 0;
    this.#guards.clear();
    const ended = cut || this.#backfillCut;
    const cutThrough = ended ? localDateOf(this.#zone, this.#horizonMs) : null;
    // With no old Grok turn taken, one that shows up later was not counted.
    const grokBefore = this.#oldGrok.entries > 0 ? this.#horizonMs : null;
    for (const route of READ_ROUTES) this.#days.markBackfilled(route, cutThrough, null, route === GROK ? grokBefore : null);
    if (grokLost) this.noteUncounted(GROK, this.#horizonMs - 1);
    return ok({ rows, cut: ended });
  }

  // Use up to `at` can be missing from the sums of the route. The next flush saves
  // the sign. A route with no backfill mark yet keeps none.
  noteUncounted(route: "devin" | typeof GROK, at: number): void {
    this.#days.noteUncounted(route, at, this.#deps.nowMs());
  }

  // The time of the saved sign of a route, or null.
  uncountedAt(route: typeof GROK): number | null {
    return this.#days.timesOf(route, this.#deps.nowMs()).uncountedAt;
  }

  // --- the requests of Devin's own database ---

  // The native part of the Devin mark, as saved. Its owner checks it.
  devinNative(): unknown {
    return this.#days.field("devin", "native");
  }

  // Makes the Devin mark first: a sign or a count needs it.
  saveDevinNative(value: unknown): void {
    this.#days.markBackfilled("devin", null);
    this.#days.setField("devin", "native", value);
  }

  // True when an earlier build lost the days file and made the Devin mark again.
  devinMarkRebuilt(): boolean {
    return this.#days.field("devin", "logs_unread_before") !== undefined;
  }

  cutDevin(date: string): void {
    this.#days.raiseCutThrough("devin", date);
  }

  hasDevinTokens(date: string): boolean {
    return this.#days.get(date)?.routes.has("devin") === true;
  }

  // What says which dates hold Devin use of an earlier build. `dates` have Devin
  // tokens that no request here gave, or a reply of a Devin run in the Claude log.
  // `proxy` has the models of the proxy rows of each date, or "*" when the row
  // does not name all of its use.
  devinOldUse(): Result<{ readonly dates: readonly string[]; readonly proxy: ReadonlyMap<string, readonly string[]> }, StoreError> {
    const loaded = this.#loadDevinRequests();
    if (!loaded.ok) return loaded;
    const native = new Map<string, number[]>();
    for (const month of this.#devinMonths.values()) {
      for (const entry of [...month.entries.values(), ...month.older.values()]) {
        const date = localDateOf(this.#zone, entry[SLOT_INDEX] * SLOT_MS);
        const sum = native.get(date);
        native.set(date, columnsOf(entry).map((count, column) => count + (sum?.[column] ?? 0)));
      }
    }
    const dates = new Set<string>();
    const proxy = new Map<string, readonly string[]>();
    for (const date of this.#days.dates()) {
      const day = this.#days.get(date);
      if (day?.routes.get("devin")?.some((count, column) => count > (native.get(date)?.[column] ?? 0))) dates.add(date);
      const total = day?.routes.get("proxy");
      if (day === undefined || total === undefined) continue;
      const names = new Set<string>();
      const named = total.map(() => 0);
      for (const [key, columns] of day.models) {
        if (!key.startsWith("proxy|")) continue;
        const model = key.slice("proxy|".length);
        names.add(model === "other" ? "*" : familyOf("proxy", model));
        columns.forEach((count, column) => { named[column] = (named[column] ?? 0) + count; });
      }
      if (total.some((count, column) => count > (named[column] ?? 0))) names.add("*");
      proxy.set(date, [...names].sort());
    }
    for (let day = dedupeFloorDayOf(this.#nowMs); day <= this.#lastDay; day += 1) {
      const replies = this.#dedupeDay("claude", day);
      if (!replies.ok) return replies;
      for (const [key, entry] of replies.value) {
        if (key.startsWith(DEVIN_ROUTE_ID_PREFIX)) dates.add(localDateOf(this.#zone, entry[SLOT_INDEX] * SLOT_MS));
      }
    }
    return ok({ dates: [...dates].sort(), proxy });
  }

  holdsDevinRequest(key: string): Result<boolean, StoreError> {
    const loaded = this.#loadDevinRequests();
    return loaded.ok ? ok(this.#devinHomes.has(key) || this.#devinLeftOut.has(key)) : loaded;
  }

  // Keeps only the key of a request that is not counted, in the month of `slot`. A
  // copy with another time is then not counted either.
  leaveOutDevinRequest(key: string, slot: number): Result<"kept" | "full", StoreError> {
    const known = this.holdsDevinRequest(key);
    if (!known.ok) return known;
    if (known.value) return ok("kept");
    const month = devinMonthOf(slot);
    const held = this.#devinMonths.get(month) ?? emptyDevinMonth();
    if (devinKeysIn(held) >= DEVIN_MONTH_MAX_KEYS) return ok("full");
    held.leftOut.add(key);
    this.#devinMonths.set(month, held);
    this.#devinLeftOut.add(key);
    this.#devinDirty.add(month);
    return ok("kept");
  }

  // One request of Devin, by a key of 64 hex digits, one time over all days. A
  // copy with a larger sum of the counts replaces it on the day of the first copy.
  // `rows` puts a new one in the 15 minute rows also, else in its day row only.
  applyDevinNative(key: string, incoming: DedupeEntry, rows: boolean): Result<Applied | "full", StoreError> {
    const loaded = this.#loadDevinRequests();
    if (!loaded.ok) return loaded;
    const home = this.#devinHomes.get(key);
    if (home !== undefined) return this.#replaceDevinRequest(key, home, incoming);
    if (this.#devinLeftOut.has(key)) return ok("repeat");
    if (!this.#validBucket("devin", incoming)) return ok("bad_key");
    const month = devinMonthOf(incoming[SLOT_INDEX]);
    const held = this.#devinMonths.get(month) ?? emptyDevinMonth();
    if (devinKeysIn(held) >= DEVIN_MONTH_MAX_KEYS) return ok("full");
    let fitted = incoming;
    if (rows) {
      const folded = this.#foldEntry("devin", incoming);
      if (!folded.ok) return folded;
      fitted = folded.value;
      const added = this.#addTokens("devin", fitted, 1);
      if (!added.ok) return added;
    } else {
      this.#addDayOnly(fitted, 1);
    }
    (rows ? held.entries : held.older).set(key, fitted);
    this.#devinMonths.set(month, held);
    this.#devinHomes.set(key, { month, rows });
    this.#devinDirty.add(month);
    return this.#applied("added", incoming, fitted);
  }

  #replaceDevinRequest(key: string, home: DevinHome, incoming: DedupeEntry): Result<Applied, StoreError> {
    const month = this.#devinMonths.get(home.month);
    const part = home.rows ? month?.entries : month?.older;
    const held = part?.get(key);
    if (part === undefined || held === undefined) return failure("internal_error", devinFileName(home.month));
    if (totalOf(incoming) <= totalOf(held)) return ok("repeat");
    // The counts and the model of the larger copy, at the place of the first.
    let next = mergeEntries(held, incoming, true, false);
    if (home.rows) {
      const folded = this.#foldEntry("devin", next);
      if (!folded.ok) return folded;
      next = folded.value;
      const swapped = this.#swapTokens("devin", held, next);
      if (!swapped.ok) return swapped;
    } else {
      this.#addDayOnly(held, -1);
      this.#addDayOnly(next, 1);
    }
    part.set(key, next);
    this.#devinDirty.add(home.month);
    return this.#applied("replaced", incoming, next);
  }

  // A row from before the horizon of the 15 minute rows has a day row only. A day
  // past the day horizon has none.
  #addDayOnly(entry: DedupeEntry, sign: 1 | -1): void {
    const date = localDateOf(this.#zone, entry[SLOT_INDEX] * SLOT_MS);
    if (date >= this.#cutoffDate) this.#days.add(date, "devin", entry[MODEL_INDEX], columnsOf(entry), sign);
  }

  #loadDevinRequests(): Result<null, StoreError> {
    if (this.#devinLoaded) return ok(null);
    for (const month of this.#devinMonthFiles) {
      const name = devinFileName(month);
      const read = readJson(this.#dataDir, name, FILE_CAPS.dedupe, this.#deps);
      if (!read.ok) return read;
      if (read.value === undefined) continue;
      const parsed = parseDevinMonth(name, month, read.value);
      if (!parsed.ok) return parsed;
      this.#devinMonths.set(month, parsed.value);
      for (const [rows, part] of [[true, parsed.value.entries], [false, parsed.value.older]] as const) {
        for (const key of part.keys()) this.#devinHomes.set(key, { month, rows });
      }
      for (const key of parsed.value.leftOut) this.#devinLeftOut.add(key);
    }
    this.#devinLoaded = true;
    return ok(null);
  }

  // --- ledger ---

  ledgerGet(fileKey: string): LedgerEntry | undefined {
    const entry = this.#ledger.get(fileKey);
    return entry !== undefined && !("unread" in entry) ? entry : undefined;
  }

  ledgerSet(fileKey: string, entry: LedgerEntry): void {
    const before = this.#ledger.get(fileKey);
    if (before !== undefined && ("unread" in before || sameLedgerEntry(before, entry))) return;
    this.#ledger.set(fileKey, entry);
    this.#ledgerDirty = true;
  }

  // Drops the entries of one provider that are not in `keep`. Returns how many.
  // Call it only when `keep` holds every file that the scan could have listed.
  ledgerRetain(provider: LedgerEntry["provider"], keep: ReadonlySet<string>): number {
    return this.#ledgerDrop(provider, keep, () => true);
  }

  // Drops the entries of one provider that are not in `keep` and whose file had
  // a file time before `horizonMs` at its last read: such a file is outside the
  // scan, whatever the listing missed. An entry with no saved time stays.
  ledgerDropOlder(provider: LedgerEntry["provider"], keep: ReadonlySet<string>, horizonMs: number): number {
    return this.#ledgerDrop(provider, keep, (entry) => entry.mtimeMs !== null && entry.mtimeMs < horizonMs);
  }

  #ledgerDrop(provider: LedgerEntry["provider"], keep: ReadonlySet<string>, doomed: (entry: LedgerEntry) => boolean): number {
    let dropped = 0;
    for (const [key, entry] of [...this.#ledger]) {
      if (!("unread" in entry) && entry.provider === provider && !keep.has(key) && doomed(entry)) {
        this.#ledger.delete(key);
        dropped += 1;
      }
    }
    if (dropped > 0) this.#ledgerDirty = true;
    return dropped;
  }

  // --- dedupe and buckets ---

  // Local use events are immutable. Keep only their first record on the UTC day.
  applyKimi(raw: Uint8Array, incoming: DedupeEntry): Result<Applied | "day_full", StoreError> {
    return this.#applyLocal("kimi", rowDigest(raw), incoming);
  }

  #applyLocal(route: LocalRoute, key: string, incoming: DedupeEntry): Result<Applied | "day_full", StoreError> {
    if (!this.#validBucket(route, incoming)) return ok("bad_key");
    const day = dayOfSlot(incoming[SLOT_INDEX]);
    const entries = this.#dedupeDay(route, day);
    if (!entries.ok) return entries;
    if (entries.value.has(key)) return ok("repeat");
    if (entries.value.size >= DAY_MAX_KEYS[route]) return ok("day_full");
    const fitted = this.#foldEntry(route, incoming);
    if (!fitted.ok) return fitted;
    const added = this.#addTokens(route, fitted.value, 1);
    if (!added.ok) return added;
    entries.value.set(key, fitted.value);
    this.#localDirty[route].add(day);
    return this.#applied("added", incoming, fitted.value);
  }

  // One Grok turn: see mergeGrokTurn. A name can be in any day, so all days of
  // the horizon are loaded first.
  applyGrok(session: string, turn: GrokTurn): Result<readonly GrokOutcome[], StoreError> {
    if (!this.#grokLoaded) {
      for (const day of this.#grokDays) {
        const loaded = this.#openGrokDay(day);
        if (!loaded.ok) return loaded;
      }
      this.#grokLoaded = true;
    }
    const fresh = this.#withoutPastUses(turn);
    if (!fresh.ok) return fresh;
    const known = turn.uses.slice(fresh.value.uses.length).map((): GrokOutcome => "repeat");
    const merged = mergeGrokTurn(this.#grok, session, fresh.value, {
      open: (day) => this.#openGrokDay(day),
      add: (entry) => {
        const prepared = this.#prepareEntry(GROK, entry);
        if (!prepared.ok || prepared.value === null) return prepared;
        const added = this.#addTokens(GROK, prepared.value, 1);
        if (!added.ok) return added;
        this.#applied("added", entry, prepared.value);
        return prepared;
      },
      swap: (held, next) => this.#swapTokens(GROK, held, next),
    });
    return merged.ok ? ok([...known, ...merged.value]) : merged;
  }

  // A turn that grew past midnight is named in the day of its first end. When only
  // that day has left the horizon, the uses that it names must not count again.
  #withoutPastUses(turn: GrokTurn): Result<GrokTurn, StoreError> {
    const day = dayOfSlot(slotOf(turn.at));
    if (day !== this.#horizonDay) return ok(turn);
    const past = this.#pastGrokNames(day - 1);
    if (!past.ok) return past;
    const names = past.value;
    const otherForm = names.has(grokFormEnd(!turn.split, turn.at));
    return ok({ ...turn, uses: otherForm ? [] : turn.uses.filter(({ model }) => !names.has(grokEndKey(turn.at, model))) });
  }

  // The later names of the turns of a kept day before the horizon.
  #pastGrokNames(day: number): Result<ReadonlyMap<string, string>, StoreError> {
    const held = this.#grokPastNames.get(day);
    if (held !== undefined) return ok(held);
    if (!this.#grokPast.has(day)) return ok(new Map());
    const name = dedupeFileName(GROK, day);
    const read = readJson(this.#dataDir, name, FILE_CAPS.dedupe, this.#deps);
    if (!read.ok) return read;
    const parsed = read.value === undefined ? ok(emptyGrokDay()) : parseGrokDay(name, day, read.value);
    if (!parsed.ok) return parsed;
    this.#grokPastNames.set(day, parsed.value.aliases);
    return ok(parsed.value.aliases);
  }

  // True for a turn before the horizon that was counted: the backfill took it, or
  // a kept day file names its end.
  holdsOldGrok(turn: GrokTurn): Result<boolean, StoreError> {
    const taken = this.#days.takenBeforeOf(GROK, this.#deps.nowMs());
    if (taken !== null && turn.at < taken) return ok(true);
    const names = [grokFormEnd(true, turn.at), grokFormEnd(false, turn.at)];
    const day = dayOfSlot(slotOf(turn.at));
    // A turn that grew past midnight is named in the day of its first end.
    for (const near of [day, day - 1]) {
      const past = this.#pastGrokNames(near);
      if (!past.ok) return past;
      if (names.some((entry) => past.value.has(entry))) return ok(true);
    }
    return ok(false);
  }

  #openGrokDay(day: number): Result<null, StoreError> {
    if (this.#grok.days.has(day)) return ok(null);
    const name = dedupeFileName(GROK, day);
    const read = readJson(this.#dataDir, name, FILE_CAPS.dedupe, this.#deps);
    if (!read.ok) return read;
    if (read.value === undefined) return ok(null);
    const parsed = parseGrokDay(name, day, read.value);
    if (!parsed.ok) return parsed;
    this.#grok.load(day, parsed.value);
    return ok(null);
  }

  // Claude-format rows: one entry per key and UTC day, merged by
  // decideDuplicate. The key sets the route.
  // One proxy reply writes several rows, also on both sides of 00:00 UTC, so a
  // proxy key also matches its entry in the UTC day before or after: the reply
  // counts once. An earlier slot on the row's own day takes the entry there.
  applyClaude(
    key: string, incoming: DedupeEntry, capture?: ClaudeCapture,
  ): Result<Applied, StoreError> {
    const route = routeOfClaudeKey(key);
    const prepared = this.#prepareEntry(route, incoming);
    if (!prepared.ok) return prepared;
    if (prepared.value === null) return ok("bad_key");
    const day = dayOfSlot(incoming[SLOT_INDEX]);
    const found = this.#findClaude(key, day, isProxyKey(key));
    if (!found.ok) return found;
    const { own, heldDay, held, existing } = found.value;
    if (existing === undefined) {
      const added = this.#addTokens(route, prepared.value, 1);
      if (!added.ok) return added;
      own.set(key, prepared.value);
      this.#claudeDirty.add(day);
      this.#captureClaude(key, day, "added", prepared.value, capture);
      return this.#applied("added", incoming, prepared.value);
    }
    const { outcome, entry: merged } = decideDuplicate(existing, incoming);
    if (outcome === "repeat") {
      this.#captureClaude(key, heldDay, "repeat", existing, capture);
      return this.#applied("repeat", incoming, prepared.value);
    }
    const fitted = this.#foldEntry(route, merged);
    if (!fitted.ok) return fitted;
    const swapped = this.#swapTokens(route, existing, fitted.value);
    if (!swapped.ok) return swapped;
    // The merged slot is the slot of the incoming row or of the held entry.
    const mergedDay = dayOfSlot(merged[SLOT_INDEX]);
    if (mergedDay === heldDay) {
      held.set(key, fitted.value);
    } else {
      held.delete(key);
      own.set(key, fitted.value);
      this.#claudeDirty.add(heldDay);
    }
    this.#claudeDirty.add(mergedDay);
    if (outcome !== "replaced") this.#claudeMade.get(heldDay)?.delete(key);
    this.#captureClaude(key, mergedDay, outcome, fitted.value, capture);
    return this.#applied(outcome, merged, fitted.value);
  }

  #captureClaude(
    key: string, day: number, outcome: Applied, stored: DedupeEntry,
    capture: ClaudeCapture | undefined,
  ): void {
    if (capture === undefined) return;
    const made = this.#claudeMade.get(day) ?? new Set<string>();
    if (!capture(outcome, stored, made.has(key))) return;
    made.add(key);
    this.#claudeMade.set(day, made);
    this.#claudeDirty.add(day);
  }

  // The entry of a Claude-format key for a row of UTC day `day`. A native key is
  // looked up only in that day. With `nearDays`, the day before and the day
  // after are looked up too, in that order, but only inside the horizon: a day
  // before it is pruned and never read. With no entry, `held` is the own day.
  #findClaude(key: string, day: number, nearDays: boolean): Result<ClaudeLookup, StoreError> {
    const own = this.#dedupeDay("claude", day);
    if (!own.ok) return own;
    const existing = own.value.get(key);
    if (existing !== undefined || !nearDays) return ok({ own: own.value, heldDay: day, held: own.value, existing });
    for (const near of [day - 1, day + 1]) {
      if (near < this.#horizonDay) continue;
      const held = this.#dedupeDay("claude", near);
      if (!held.ok) return held;
      const entry = held.value.get(key);
      if (entry !== undefined) return ok({ own: own.value, heldDay: near, held: held.value, existing: entry });
    }
    return ok({ own: own.value, heldDay: day, held: own.value, existing: undefined });
  }

  // Codex: a key is looked up in every day inside the horizon. An event with
  // no key (no total usage) is only added. A key found with a later slot moves
  // to the earlier slot and its folder key; the counted values stay.
  applyCodex(key: string | null, incoming: DedupeEntry): Result<Applied, StoreError> {
    const prepared = this.#prepareEntry("codex", incoming);
    if (!prepared.ok) return prepared;
    if (prepared.value === null) return ok("bad_key");
    if (key === null) {
      const added = this.#addTokens("codex", prepared.value, 1);
      return added.ok ? this.#applied("added", incoming, prepared.value) : added;
    }
    const loaded = this.#loadCodexDays();
    if (!loaded.ok) return loaded;
    const existing = this.#codex.get(key);
    if (existing === undefined) {
      const added = this.#addTokens("codex", prepared.value, 1);
      if (!added.ok) return added;
      this.#codex.set(key, prepared.value);
      this.#codexDirty.add(dayOfSlot(incoming[SLOT_INDEX]));
      return this.#applied("added", incoming, prepared.value);
    }
    if (incoming[SLOT_INDEX] >= existing[SLOT_INDEX]) return this.#applied("repeat", incoming, prepared.value);
    const merged = mergeEntries(existing, incoming, false, true);
    const fitted = this.#foldEntry("codex", merged);
    if (!fitted.ok) return fitted;
    const swapped = this.#swapTokens("codex", existing, fitted.value);
    if (!swapped.ok) return swapped;
    this.#codex.set(key, fitted.value);
    this.#codexDirty.add(dayOfSlot(existing[SLOT_INDEX]));
    this.#codexDirty.add(dayOfSlot(merged[SLOT_INDEX]));
    return this.#applied("moved", merged, fitted.value);
  }

  #validBucket(route: string, entry: DedupeEntry): boolean {
    if (bucketKey(entry[SLOT_INDEX], route, entry[MODEL_INDEX], entry[FOLDER_INDEX]) !== "") return true;
    this.#rowCounters.bad_key += 1;
    return false;
  }

  #prepareEntry(route: string, entry: DedupeEntry): Result<DedupeEntry | null, StoreError> {
    if (!this.#validBucket(route, entry)) return ok(null);
    return this.#foldEntry(route, entry);
  }

  // Fit the model to the month that holds the row, also after a dedupe move.
  #foldEntry(route: string, entry: DedupeEntry): Result<DedupeEntry, StoreError> {
    const model = entry[MODEL_INDEX];
    if (model === "other") return ok(entry);
    const month = this.#month(entry[SLOT_INDEX]);
    if (!month.ok) return month;
    const models = month.value.models.get(route);
    if (models === undefined || models.size < ROUTE_MAX_MODELS_PER_MONTH || models.has(model)) return ok(entry);
    const folded: [...DedupeEntry] = [...entry];
    folded[MODEL_INDEX] = "other";
    return ok(folded);
  }

  #applied(applied: Applied, original: DedupeEntry, fitted: DedupeEntry): Result<Applied, StoreError> {
    if (fitted[MODEL_INDEX] === "other") this.#rowCounters.other_models += 1;
    if (fitted[MODEL_INDEX] !== original[MODEL_INDEX]) this.#rowCounters.model_folds += 1;
    return ok(applied);
  }

  #dedupeDay(route: "claude" | LocalRoute, day: number): Result<Map<string, DedupeEntry>, StoreError> {
    const days = route === "claude" ? this.#claude : this.#local[route];
    const cached = days.get(day);
    if (cached !== undefined) return ok(cached);
    const made = route === "claude" ? new Set<string>() : undefined;
    const loaded = loadDedupeDay(this.#dataDir, route, day, this.#deps, made);
    if (!loaded.ok) return loaded;
    if (made !== undefined && made.size > 0) this.#claudeMade.set(day, made);
    days.set(day, loaded.value);
    return loaded;
  }

  #loadCodexDays(): Result<null, StoreError> {
    if (this.#codexLoaded) return ok(null);
    for (const day of this.#codexDays) {
      const loaded = loadDedupeDay(this.#dataDir, "codex", day, this.#deps);
      if (!loaded.ok) return loaded;
      for (const [key, entry] of loaded.value) this.#codex.set(key, entry);
    }
    this.#codexLoaded = true;
    return ok(null);
  }

  #month(slot: number): Result<BucketMonth, StoreError> {
    const day = dayOfSlot(slot);
    let name = this.#monthOfDay.get(day);
    if (name === undefined) {
      name = monthName(slot);
      this.#monthOfDay.set(day, name);
    }
    const cached = this.#months.get(name);
    if (cached !== undefined) return ok(cached);
    const loaded = loadBucketRows(this.#dataDir, name, this.#deps);
    if (!loaded.ok) return loaded;
    const month: BucketMonth = { name, rows: loaded.value, models: new Map() };
    for (const key of month.rows.keys()) {
      const parts = parseBucketKey(key);
      if (parts !== null) admitModel(month, parts.route, parts.model);
    }
    this.#months.set(name, month);
    return ok(month);
  }

  // Adds (+1) or removes (-1) the five buckets of an entry. A bucket that would
  // go below 0 stops at 0 and is counted: it means the files disagree.
  #addTokens(provider: (typeof WRITTEN_ROUTES)[number], entry: DedupeEntry, sign: 1 | -1): Result<null, StoreError> {
    const month = this.#month(entry[SLOT_INDEX]);
    if (!month.ok) return month;
    const key = bucketKey(entry[SLOT_INDEX], provider, entry[MODEL_INDEX], entry[FOLDER_INDEX]);
    if (key === "") return failure("internal_error", ".");
    let row = month.value.rows.get(key);
    if (row === undefined) {
      if (sign < 0) {
        this.#underflow += 1;
        return ok(null);
      }
      row = new Array<number>(BUCKET_COLUMNS).fill(0);
      month.value.rows.set(key, row);
    }
    let empty = true;
    for (let column = 0; column < BUCKET_COLUMNS; column += 1) {
      const next = (row[column] ?? 0) + sign * tokenAt(entry, column);
      if (next < 0) this.#underflow += 1;
      row[column] = Math.max(0, next);
      if (row[column] !== 0) empty = false;
    }
    if (empty) month.value.rows.delete(key);
    else if (sign > 0) admitModel(month.value, provider, entry[MODEL_INDEX]);
    this.#monthsDirty.add(month.value.name);
    // The day row follows the bucket row, by the day that holds the slot start.
    const date = localDateOf(this.#zone, entry[SLOT_INDEX] * SLOT_MS);
    this.#days.add(date, provider, entry[MODEL_INDEX], columnsOf(entry), sign);
    return ok(null);
  }

  #swapTokens(provider: (typeof WRITTEN_ROUTES)[number], from: DedupeEntry, to: DedupeEntry): Result<null, StoreError> {
    const removed = this.#addTokens(provider, from, -1);
    return removed.ok ? this.#addTokens(provider, to, 1) : removed;
  }

  // --- write ---

  // Replaces what changed (dedupe days, bucket months, the ledger, store.json)
  // in one commit: the files reach their new state together or not at all. A
  // stop before the commit leaves the old files. A stop after it is completed by
  // the next open, so a counted key never sits in a dedupe day without its
  // tokens in the buckets. A body over the read cap of its file would make the
  // next read give store_corrupt, so it stops the flush before anything is
  // written. Then removes expired days.
  flush(madeText?: string): Result<FlushStats, StoreError> {
    if (this.#promptsAdded && !this.#days.hasMark("devin")) return failure("internal_error", DAYS_FILE);
    if (this.#devinDirty.size > 0 && this.devinNative() === undefined) return failure("internal_error", DAYS_FILE);
    const pending: PendingFile[] = [];
    const add: AddPending = (name, cap, value) => {
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text, "utf8") > cap) return failure("store_too_large", name);
      pending.push({ name, text });
      return ok(null);
    };

    const addedClaude = this.#flushDedupeDays(add, "claude", this.#claudeDirty, this.#claude);
    if (!addedClaude.ok) return addedClaude;
    for (const route of LOCAL_ROUTES) {
      const added = this.#flushDedupeDays(add, route, this.#localDirty[route], this.#local[route]);
      if (!added.ok) return added;
    }
    const addedCodex = this.#flushCodex(add);
    if (!addedCodex.ok) return addedCodex;
    const addedGrok = this.#flushGrok(add);
    if (!addedGrok.ok) return addedGrok;
    for (const month of [...this.#devinDirty].sort((a, b) => a - b)) {
      const held = this.#devinMonths.get(month);
      const added = add(devinFileName(month), FILE_CAPS.dedupe, {
        version: STORE_VERSION, entries: Object.fromEntries(held?.entries ?? []), older: Object.fromEntries(held?.older ?? []),
        left_out: [...(held?.leftOut ?? [])],
      });
      if (!added.ok) return added;
    }
    for (const name of [...this.#monthsDirty].sort()) {
      const month = this.#months.get(name);
      if (month === undefined) return failure("internal_error", ".");
      const added = add(bucketsFileName(name), FILE_CAPS.buckets, { version: STORE_VERSION, rows: Object.fromEntries(month.rows) });
      if (!added.ok) return added;
    }
    this.#days.prune(this.#cutoffDate);
    if (this.#days.dirty) {
      const added = add(DAYS_FILE, FILE_CAPS.days, this.#days.toJson(WRITTEN_ROUTES));
      if (!added.ok) return added;
    }
    let madeRefused = false;
    if (this.#ledgerDirty) {
      const files = Object.fromEntries([...this.#ledger].map(([key, entry]) => [key, "unread" in entry ? entry.unread : entry]));
      const added = add(LEDGER_FILE, FILE_CAPS.ledger, { version: STORE_VERSION, files });
      if (!added.ok) {
        // Optional capture marks must not displace token offsets at the cap.
        for (const [key, entry] of this.#ledger) {
          if ("unread" in entry || (entry.made === undefined && entry.replayEnd === undefined)) continue;
          const { made, replayEnd, ...position } = entry;
          files[key] = position;
          madeRefused = true;
        }
        if (!madeRefused || !add(LEDGER_FILE, FILE_CAPS.ledger, { version: STORE_VERSION, files }).ok) return added;
      }
    }
    if (this.#needsStoreFile) {
      const added = add(STORE_FILE, FILE_CAPS.store, { version: STORE_VERSION });
      if (!added.ok) return added;
    }

    madeRefused ||= madeText !== undefined &&
      (pending.length >= MAX_COMMIT_FILES || Buffer.byteLength(madeText, "utf8") > FILE_CAPS.made);
    if (madeText !== undefined && !madeRefused) pending.push({ name: MADE_TASKS_FILE, text: madeText });
    const committed = commitFiles(this.#dataDir, pending, this.#deps);
    if (!committed.ok) return fromCommit(committed.error);
    for (const name of this.#expired) {
      if (!removeFile(join(this.#dataDir, name)).ok) return failure("internal_error", name);
    }
    return ok({ written: pending.length, pruned: this.#expired.length, madeRefused });
  }

  #flushDedupeDays(
    add: AddPending,
    route: Provider | LocalRoute,
    dirty: ReadonlySet<number>,
    days: ReadonlyMap<number, ReadonlyMap<string, DedupeEntry>>,
  ): Result<null, StoreError> {
    for (const day of [...dirty].sort((a, b) => a - b)) {
      const entries = days.get(day) ?? new Map<string, DedupeEntry>();
      const name = dedupeFileName(route, day);
      const body = { version: STORE_VERSION, entries: Object.fromEntries(entries) };
      const made = route === "claude" ? this.#claudeMade.get(day) : undefined;
      if (made !== undefined && made.size > 0) {
        // One bit per key, in the order of the serialized entries.
        const bits = Buffer.alloc(Math.ceil(entries.size / 8));
        let index = 0;
        for (const key of entries.keys()) {
          if (made.has(key)) bits[index >> 3] = (bits[index >> 3] ?? 0) | (1 << (index & 7));
          index += 1;
        }
        const marked = add(name, FILE_CAPS.dedupe, { ...body, made: bits.toString("hex") });
        if (marked.ok) continue;
        // The token body keeps its full read cap.
      }
      const added = add(name, FILE_CAPS.dedupe, body);
      if (!added.ok) return added;
    }
    return ok(null);
  }

  #flushGrok(add: AddPending): Result<null, StoreError> {
    for (const day of [...this.#grok.dirty].sort((a, b) => a - b)) {
      const { entries, aliases } = this.#grok.at(day);
      const body = { version: STORE_VERSION, entries: Object.fromEntries(entries), aliases: Object.fromEntries(aliases) };
      const added = add(dedupeFileName(GROK, day), FILE_CAPS.dedupe, body);
      if (!added.ok) return added;
    }
    return ok(null);
  }

  #flushCodex(add: AddPending): Result<null, StoreError> {
    if (this.#codexDirty.size === 0) return ok(null);
    const groups = new Map<number, Map<string, DedupeEntry>>();
    for (const day of this.#codexDirty) groups.set(day, new Map());
    for (const [key, entry] of this.#codex) groups.get(dayOfSlot(entry[SLOT_INDEX]))?.set(key, entry);
    return this.#flushDedupeDays(add, "codex", this.#codexDirty, groups);
  }
}

// Queues one file body for the commit, after the check against its read cap.
type AddPending = (name: string, cap: number, value: unknown) => Result<null, StoreError>;

const COMMIT_CODES = {
  corrupt: "store_corrupt",
  newer: "store_newer",
  io: "internal_error",
} as const satisfies Record<CommitCode, StoreErrorCode>;

function fromCommit(error: CommitError): Result<never, StoreError> {
  return failure(COMMIT_CODES[error.code], error.file);
}

// Completes the commit of a flush that a stop cut short. Returns the names of
// the files that the journal listed, or none when no flush was cut short.
function completeStoppedFlush(dataDir: string, deps: FsDeps): Result<readonly string[], StoreError> {
  const journal = readJournal(dataDir, isStoreFileName, deps);
  if (!journal.ok) return fromCommit(journal.error);
  if (journal.value === null) return ok([]);
  const done = applyJournal(dataDir, journal.value);
  return done.ok ? ok(journal.value.renames.map((rename) => rename.target)) : fromCommit(done.error);
}

export interface DuplicateDecision {
  readonly outcome: Extract<Applied, "repeat" | "replaced" | "moved" | "replaced_moved">;
  readonly entry: DedupeEntry;
}

// Two rows of one Claude reply count once: the largest output wins, and the
// earliest slot (with its folder key) wins. A "repeat" changes nothing.
export function decideDuplicate(existing: DedupeEntry, incoming: DedupeEntry): DuplicateDecision {
  const replace = incoming[OUTPUT_INDEX] > existing[OUTPUT_INDEX];
  const move = incoming[SLOT_INDEX] < existing[SLOT_INDEX];
  if (!replace && !move) return { outcome: "repeat", entry: existing };
  const outcome = move ? (replace ? "replaced_moved" : "moved") : "replaced";
  return { outcome, entry: mergeEntries(existing, incoming, replace, move) };
}

// The counted values come from the row with the larger output (`replace`), and
// the slot and folder key from the earlier row (`move`).
function mergeEntries(existing: DedupeEntry, incoming: DedupeEntry, replace: boolean, move: boolean): DedupeEntry {
  const place = move ? incoming : existing;
  const values = replace ? incoming : existing;
  return [
    place[SLOT_INDEX],
    values[MODEL_INDEX],
    place[FOLDER_INDEX],
    values[3],
    values[4],
    values[5],
    values[6],
    values[7],
  ];
}
