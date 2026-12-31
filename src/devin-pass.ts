// One pass over Devin's folder stores and databases: which lines and rows are
// read, which replies count, and what the mark in days.json keeps for the next
// pass. A request counts one time over all of them. Where it is not sure that a
// count is new, it is left out and the sign says that the sums can be too low.

import { DEVIN_LINE_CAP_BYTES, EARLIEST_TIME_MS, type Result, SLOT_MS, asRow, familyOf, ok } from "./core.ts";
import { type DayRows, isDateName, localDateOf } from "./days.ts";
import { type DevinLog, listDevinLogs, readDevinLog } from "./devin-folder.ts";
import {
  DEVIN_MAX_BUDGET_MS, type DevinCounts, type DevinFileMark, type DevinRead, type DevinReply, type DevinStart,
  devinFileMark, devinNodeSupported, parseFileMark, readDevin,
} from "./devin-store.ts";
import { type FsDeps, lstatEntry } from "./fsafe.ts";
import type { Zone } from "./periods.ts";
import { UNKNOWN_FOLDER } from "./sources.ts";
import { DAY_MS, DEVIN_LOG, type DedupeEntry, type Store, type StoreError, fileKeyOf, slotOf } from "./store.ts";

// The time of one pass for the folder stores and the databases together: while
// use from before the horizon is not taken, and after that.
export const DEVIN_OPEN_MS = 20_000;
export const DEVIN_PASS_MS = 5_000;
const START_ROWS = 20_000;
const MAX_STARTS = 100;
// With less time than this in a pass, a start could not read: no log is read and
// no process starts.
const MIN_PASS_MS = 1_000;
// The first log of a pass gets at least this long, so that each pass goes on.
const MIN_LOG_MS = 100;
// A reply waits this long for its ID and counts.
const WAIT_MS = DAY_MS;
// A database can give a short fault for this long before it counts as unreadable.
const FAULT_MS = DAY_MS;
// After this many passes that ended before the last row, the old rows that were
// read are taken.
const CUT_READS = 3;
const MAX_STORES = 16;
const MAX_DATES = 1000;

export interface DevinInput {
  // The databases that are there now.
  readonly places: readonly string[];
  // The sessions folders of the folder stores that are there now.
  readonly folders: readonly string[];
  // Null when there is no database: then nothing is started.
  readonly start: DevinStart | null;
  readonly nodeVersion: string;
  // The longest line of a log. Defaults to DEVIN_LINE_CAP_BYTES.
  readonly lineCap?: number;
}

// ---------------------------------------------------------------------------
// The mark
// ---------------------------------------------------------------------------

const STATES = ["ok", "node_old", "format", "unsafe", "backlog", "unreadable"] as const;
export type DevinStoreState = (typeof STATES)[number];

export interface DevinStoreMark {
  // The files as they were before the last read.
  readonly db: DevinFileMark | null;
  readonly wal: DevinFileMark | null;
  // The first row of the next read.
  readonly next: number;
  // The highest row of the database at the last read.
  readonly max: number | null;
  // For the present only: each pass writes it again.
  readonly state: DevinStoreState;
  // True when the last read reached the end with no fault and no waiting reply.
  readonly clean: boolean;
  // True when its rows from before the horizon are taken.
  readonly old: boolean;
  // Passes that ended before the last row.
  readonly cuts: number;
  readonly faultSince: number | null;
  // Waiting replies with no time: the pass that saw them first, and the last row of them.
  readonly wait: { readonly since: number; readonly row: number } | null;
}

// What an earlier build left of Devin. It is saved one time.
export interface DevinOldUse {
  // The dates with Devin use of an earlier build. No request counts on them.
  readonly skipped: readonly string[];
  // The models of the proxy rows of each date: an earlier build saved Devin
  // replies as proxy use. "*" stands for use that the row does not name.
  readonly proxy: Readonly<Record<string, readonly string[]>>;
  // The day on which a lost days file was found. Its rows are left out with the sign.
  readonly lost: string | null;
  // The horizon of the 15 minute rows at the first pass: a row from then on can be
  // counted already, also when it is from before the horizon of a later pass.
  readonly since: number;
  // The time of the first pass. A reply from then on that a date of an earlier
  // build leaves out is counted nowhere.
  readonly first: number;
}

export interface DevinNativeMark extends DevinOldUse {
  // True after the first time that rows from before the horizon were added.
  readonly done: boolean;
  // By the hash of the path of the database, or of the sessions folder.
  readonly stores: Readonly<Record<string, DevinStoreMark>>;
}

interface SavedMark {
  readonly done: boolean;
  // Null when the dates of an earlier build are not there in a form that can be read.
  readonly oldUse: DevinOldUse | null;
  readonly stores: Readonly<Record<string, DevinStoreMark>>;
}

const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isDate = (value: unknown): value is string => typeof value === "string" && isDateName(value);
const isName = (value: unknown): value is string => value === "*" || (typeof value === "string" && value !== "" && value.length <= 200);

function parseStore(value: unknown): DevinStoreMark | null {
  const row = asRow(value);
  if (row === null) return null;
  const db = parseFileMark(row["db"]);
  const wal = parseFileMark(row["wal"]);
  const state = STATES.find((code) => code === row["state"]);
  const { next, max, clean, old, cuts, faultSince, wait } = row;
  const held = wait === null ? null : asRow(wait);
  if (db === undefined || wal === undefined || state === undefined || !isWhole(next) || !(max === null || isWhole(max))
    || typeof clean !== "boolean" || typeof old !== "boolean" || !isWhole(cuts) || !(faultSince === null || isWhole(faultSince))) return null;
  if (wait !== null && !(held !== null && isWhole(held["since"]) && isWhole(held["row"]))) return null;
  // The order of the fields is that of markAfter: a mark with no change is not written.
  return {
    db, wal, next, max, faultSince,
    wait: held === null ? null : { since: held["since"] as number, row: held["row"] as number },
    state, clean, old, cuts,
  };
}

function parseOldUse(value: Readonly<Record<string, unknown>>): DevinOldUse | null {
  const { skipped, lost, since, first } = value;
  const proxy = asRow(value["proxy"]);
  if (!Array.isArray(skipped) || skipped.length > MAX_DATES || !skipped.every(isDate) || proxy === null) return null;
  const entries = Object.entries(proxy);
  const named = (names: unknown): boolean => Array.isArray(names) && names.length <= MAX_DATES && names.every(isName);
  if (entries.length > MAX_DATES || !entries.every(([date, names]) => isDate(date) && named(names))) return null;
  if (!(lost === null || isDate(lost)) || !isWhole(since) || !isWhole(first)) return null;
  return { skipped: skipped as string[], proxy: proxy as Record<string, string[]>, lost, since, first };
}

// The saved mark is input that is not trusted. A store with a wrong form reads
// as never read. When `done` cannot be read, it is taken as done: old rows then go
// only to dates with no Devin use, so nothing counts two times.
function parseMark(value: unknown): SavedMark {
  if (value === undefined) return { done: false, oldUse: null, stores: {} };
  const row = asRow(value) ?? {};
  const stores: Record<string, DevinStoreMark> = {};
  for (const [key, saved] of Object.entries(asRow(row["stores"]) ?? {}).slice(0, MAX_STORES)) {
    const store = /^[0-9a-f]{64}$/.test(key) ? parseStore(saved) : null;
    if (store !== null) stores[key] = store;
  }
  return { done: typeof row["done"] === "boolean" ? row["done"] : true, oldUse: parseOldUse(row), stores };
}

// The state of each store as the last pass left it, by the key of its path. A
// saved part that cannot be read gives none.
export function devinStatesOf(rows: DayRows): ReadonlyMap<string, DevinStoreState> {
  const { stores } = parseMark(rows.field("devin", "native"));
  return new Map(Object.entries(stores).map(([key, { state }]) => [key, state]));
}

// When the stores have more than one reason, the first of these stands for all.
const REASONS = ["format", "unsafe", "unreadable", "node_old", "backlog"] as const satisfies readonly DevinStoreState[];
export type DevinReason = (typeof REASONS)[number];

export function devinReasonOf(states: ReadonlyMap<string, DevinStoreState>): DevinReason | null {
  const found = new Set(states.values());
  return REASONS.find((reason) => found.has(reason)) ?? null;
}

// ---------------------------------------------------------------------------
// One reply
// ---------------------------------------------------------------------------

export interface DevinIntakeDeps {
  readonly store: Store;
  readonly zone: Zone;
  readonly nowMs: () => number;
  // The first instant of the 15 minute rows.
  readonly horizonMs: number;
  // The first date that a day row can have.
  readonly cutoffDate: string;
  // The most rows from before the horizon that one pass holds in memory.
  readonly maxKeys: number;
}

// "covered": the count of an earlier build stands for it. "lost" and "unsure":
// it may or may not be counted already.
type Skip = "covered" | "lost" | "unsure" | null;

// Takes the replies of all stores of one pass into the store. Rows from before
// the horizon are held, so that the larger copy of each request wins, and are
// added by `commitOld`.
export class DevinIntake {
  readonly #deps: DevinIntakeDeps;
  readonly #skipped: Set<string>;
  readonly #proxy: DevinOldUse["proxy"];
  readonly #lost: string | null;
  readonly #since: number;
  readonly #first: number;
  readonly #old = new Map<string, DedupeEntry>();
  // True when a row from before the horizon found no room.
  limitHit = false;

  constructor(deps: DevinIntakeDeps, oldUse: DevinOldUse) {
    this.#deps = deps;
    this.#skipped = new Set(oldUse.skipped);
    this.#proxy = oldUse.proxy;
    this.#lost = oldUse.lost;
    this.#since = oldUse.since;
    this.#first = oldUse.first;
  }

  // The dates to save: those of the start, and those that a proxy row added.
  get skipped(): readonly string[] {
    return [...this.#skipped].filter((date) => date >= this.#deps.cutoffDate).sort();
  }

  #dateOf(atMs: number): string {
    return localDateOf(this.#deps.zone, atMs);
  }

  inDays(atMs: number): boolean {
    return this.#dateOf(atMs) >= this.#deps.cutoffDate;
  }

  // A proxy row with the model of a reply makes its whole date a skipped one.
  skipOf(atMs: number, model: string): Skip {
    const date = this.#dateOf(atMs);
    if (date === this.#lost) return "lost";
    if (this.#skipped.has(date)) return "covered";
    const names = Object.hasOwn(this.#proxy, date) ? this.#proxy[date] : undefined;
    if (names?.includes(familyOf("devin", model))) {
      this.#skipped.add(date);
      return "covered";
    }
    return names?.includes("*") ? "unsure" : null;
  }

  // Use up to `at` can be missing from the sums. A file time has a fraction, and a
  // clock that went back can show a time before `at`: a saved sign has neither. A
  // file time from before the first time that a sign can have does not say when the
  // use was, so the sign has the time of the pass.
  sign(at: number): void {
    const now = this.#deps.nowMs();
    this.#deps.store.noteUncounted("devin", Math.floor(at < EARLIEST_TIME_MS ? now : Math.min(at, now)));
  }

  // A reply of a date of an earlier build takes no count. The earlier build counted
  // the use from before the first pass. Later use has the sign.
  leftOutAsCovered(atMs: number): void {
    if (atMs >= this.#first) this.sign(atMs);
  }

  // A row or line that gives no count, at its time or else the time of its file.
  refuse(atMs: number | null, fileMs: number): void {
    if (atMs !== null && !this.inDays(atMs)) return;
    if (atMs !== null && atMs < this.#first) {
      const date = this.#dateOf(atMs);
      if (date !== this.#lost && this.#skipped.has(date)) return;
    }
    this.sign(atMs ?? fileMs);
  }

  // A reply with its key and counts. `oldOpen`: the use of its database or folder
  // store from before the horizon is not taken yet.
  count(key: string, model: string, atMs: number, counts: DevinCounts, oldOpen: boolean): Result<null, StoreError> {
    if (!this.inDays(atMs)) return ok(null);
    const { input, cacheRead, cacheWrite, output } = counts;
    const entry: DedupeEntry = [slotOf(atMs), model, UNKNOWN_FOLDER, input, cacheWrite, 0, cacheRead, output];
    const held = this.#deps.store.holdsDevinRequest(key);
    if (!held.ok) return held;
    if (!held.value) {
      const skip = this.skipOf(atMs, model);
      if (skip !== null) {
        if (skip === "covered") this.leftOutAsCovered(atMs);
        else this.sign(atMs);
        // `commitOld` decides about a key whose old row waits.
        return this.#old.has(key) ? ok(null) : this.#leaveOut(key, atMs);
      }
      if (atMs < this.#deps.horizonMs) {
        // After the old rows are taken, a new one from before the horizon is one that
        // no pass read in time.
        if (oldOpen) this.#hold(key, entry);
        else this.sign(atMs);
        return ok(null);
      }
    }
    return this.#apply(key, entry, atMs, true);
  }

  #apply(key: string, entry: DedupeEntry, atMs: number, rows: boolean): Result<null, StoreError> {
    const applied = this.#deps.store.applyDevinNative(key, entry, rows);
    if (!applied.ok) return applied;
    if (applied.value === "full" || applied.value === "bad_key") this.sign(atMs);
    return ok(null);
  }

  // A reply that is not counted because it can be counted already. A resumed session
  // holds a copy of it with a new time, and the saved key keeps that copy out.
  #leaveOut(key: string, atMs: number): Result<null, StoreError> {
    const kept = this.#deps.store.leaveOutDevinRequest(key, slotOf(atMs));
    if (!kept.ok) return kept;
    if (kept.value === "full") this.sign(atMs);
    return ok(null);
  }

  // Two copies: the counts of the larger one, at the earlier time.
  #hold(key: string, entry: DedupeEntry): void {
    const held = this.#old.get(key);
    if (held === undefined) {
      if (this.#old.size >= this.#deps.maxKeys) this.limitHit = true;
      else this.#old.set(key, entry);
      return;
    }
    const total = ([, , , ...columns]: DedupeEntry): number => columns.reduce((sum, count) => sum + count, 0);
    const [, model, folder, ...columns] = total(entry) > total(held) ? entry : held;
    this.#old.set(key, [Math.min(held[0], entry[0]), model, folder, ...columns]);
  }

  // Adds the held rows to the day rows. A row whose key is not known can be
  // counted already in two cases: it is of a `late` store, which was not there
  // for the first time, or it was in the 15 minute rows at the first pass and its
  // key is gone. Such a row goes only to a date with no Devin tokens.
  commitOld(late: boolean): Result<null, StoreError> {
    const rows = [...this.#old].map(([key, entry]) => ({ key, entry, at: entry[0] * SLOT_MS }));
    this.#old.clear();
    const unsure = rows.filter(({ at }) => late || at >= this.#since);
    const taken = new Set(unsure.map(({ at }) => this.#dateOf(at)).filter((date) => this.#deps.store.hasDevinTokens(date)));
    for (const { key, entry, at } of rows) {
      const held = this.#deps.store.holdsDevinRequest(key);
      if (!held.ok) return held;
      if (!held.value) {
        const date = this.#dateOf(at);
        const covered = this.#skipped.has(date);
        if (covered || ((late || at >= this.#since) && taken.has(date))) {
          if (covered) this.leftOutAsCovered(at);
          else this.sign(at);
          const left = this.#leaveOut(key, at);
          if (!left.ok) return left;
          continue;
        }
      }
      const applied = this.#apply(key, entry, at, false);
      if (!applied.ok) return applied;
    }
    return ok(null);
  }
}

// ---------------------------------------------------------------------------
// One database
// ---------------------------------------------------------------------------

interface Place {
  readonly path: string;
  readonly key: string;
  readonly db: DevinFileMark;
  readonly wal: DevinFileMark | null;
}

function fileMarkAt(path: string): DevinFileMark | null {
  const info = lstatEntry(path);
  return info.ok ? devinFileMark(info.value) : null;
}

const sameFile = (a: DevinFileMark | null, b: DevinFileMark | null): boolean =>
  a === null || b === null ? a === b : a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

const NEVER_READ: DevinStoreMark = {
  db: null, wal: null, next: 0, max: null, state: "ok", clean: false, old: false, cuts: 0, faultSince: null, wait: null,
};

// The helper states that a later read can get past.
const SHORT_FAULTS: ReadonlySet<string> = new Set(
  ["journal", "wal_no_shm", "locked", "malformed", "cannot_open", "changed", "timeout", "output_limit", "error"],
);
// Of those, the ones that leave use behind when they stay.
const SIGNED_FAULTS: ReadonlySet<string> = new Set(["journal", "wal_no_shm"]);

// How the reads of one database ended. "cut": the time ended before the last row.
type Outcome = "unchanged" | "complete" | "cut" | "fault" | "hard" | "node_old";

interface StoreRead {
  readonly key: string;
  readonly before: DevinStoreMark;
  // What the next mark gets, apart from `state`, `clean`, `old` and `cuts`.
  readonly next: Pick<DevinStoreMark, "db" | "wal" | "next" | "max" | "faultSince" | "wait">;
  readonly outcome: Outcome;
  // The state after a hard end, or after a complete read when the old use is
  // taken: a folder store can be read with a part of it refused.
  readonly endState: DevinStoreState;
  // True when a page of rows or a log was read.
  readonly passed: boolean;
  // True when a reply still waits for its ID or counts.
  readonly waiting: boolean;
}

export interface DevinPassContext<E> extends Omit<DevinIntakeDeps, "maxKeys"> {
  readonly startMs: number;
  readonly maxKeys: number;
  // The limits of the pass that the time for Devin comes out of: what the
  // backfill left of its time, and the scan budget.
  readonly backfillRestMs: number;
  readonly scanMs: number;
  // True when this pass also runs the one-time backfill of the logs.
  readonly backfillRan: boolean;
  // For the files of the folder stores, and the most sessions that one store lists.
  readonly deps: FsDeps;
  readonly maxSessions: number;
  // Runs before each start of the helper and before each read of a log.
  readonly beforeStart: () => Result<null, E>;
}

// The time and the starts that all databases of a pass share.
interface Budget {
  readonly ms: number;
  spent: number;
  starts: number;
}

const hasTime = (budget: Budget): boolean =>
  budget.ms >= MIN_PASS_MS && (budget.starts === 0 || (budget.starts < MAX_STARTS && budget.spent < budget.ms));

// The waiting replies of one database in one pass.
class Waiting {
  // The first row that the next read must see again.
  first: number | null = null;
  // Waiting replies with no time, which this pass keeps.
  untimed: DevinStoreMark["wait"] = null;
  readonly #saved: DevinStoreMark["wait"];

  constructor(saved: DevinStoreMark["wait"]) {
    this.#saved = saved;
  }

  // Keeps the reply for 24 hours. After that it is left behind, with the sign.
  see(reply: DevinReply, fileMs: number, nowMs: number, intake: DevinIntake): void {
    const { row, atMs, model } = reply;
    if (atMs !== null) {
      if (!intake.inDays(atMs)) return;
      if (intake.skipOf(atMs, model) === "covered") {
        intake.leftOutAsCovered(atMs);
        return;
      }
    }
    let since = atMs;
    if (since === null) {
      const saved = this.#saved;
      // A later row than the saved ones, after their time ended, starts its own time.
      const own = saved === null || (nowMs - saved.since > WAIT_MS && row > saved.row);
      since = Math.min(own ? nowMs : saved.since, nowMs);
    }
    if (nowMs - since > WAIT_MS) {
      intake.sign(atMs ?? fileMs);
      return;
    }
    this.first = Math.min(this.first ?? row, row);
    if (atMs !== null) return;
    this.untimed = { since: Math.min(this.untimed?.since ?? since, since), row: Math.max(this.untimed?.row ?? row, row) };
  }
}

// Takes one answer of the helper: first the replies with counts, so that a copy
// with counts is known before a copy that waits.
function takeAnswer<E>(
  read: Pick<DevinRead, "replies" | "refused">, fileMs: number, oldOpen: boolean, waiting: Waiting, intake: DevinIntake,
  context: DevinPassContext<E>,
): Result<null, StoreError> {
  // A date of a proxy row is skipped for all its replies, also for those before
  // the reply that shows it.
  for (const { atMs, model } of read.replies) if (atMs !== null) intake.skipOf(atMs, model);
  const open: DevinReply[] = [];
  for (const reply of read.replies) {
    const { key, model, atMs, counts } = reply;
    if (key === null || counts === null || atMs === null) {
      open.push(reply);
      continue;
    }
    const counted = intake.count(key, model, atMs, counts, oldOpen);
    if (!counted.ok) return counted;
  }
  for (const reply of open) {
    // A copy with no counts of a counted request waits for nothing.
    const held = reply.key === null ? ok(false) : context.store.holdsDevinRequest(reply.key);
    if (!held.ok) return held;
    if (!held.value) waiting.see(reply, fileMs, context.nowMs(), intake);
  }
  for (const { atMs } of read.refused) intake.refuse(atMs, fileMs);
  return ok(null);
}

// Reads one database as far as the time goes. A change of its files that needs a
// full read starts at row 0, as does a database whose old rows are not taken.
function readStore<E>(
  place: Place, before: DevinStoreMark, input: DevinInput, budget: Budget, intake: DevinIntake, context: DevinPassContext<E>,
): Result<StoreRead, StoreError | E> {
  const kept = { db: before.db, wal: before.wal, next: before.next, max: before.max, faultSince: before.faultSince, wait: before.wait };
  const done = (outcome: Outcome, next = kept, endState: DevinStoreState = "ok", passed = false, waiting = false): Result<StoreRead, never> =>
    ok({ key: place.key, before, next, outcome, endState, passed, waiting });
  if (input.start === null || !devinNodeSupported(input.nodeVersion)) return done("node_old");
  if (before.clean && before.old && sameFile(before.db, place.db) && sameFile(before.wal, place.wal)) return done("unchanged");

  const same = before.db !== null && before.db.dev === place.db.dev && before.db.ino === place.db.ino;
  let from = before.old && same ? before.next : 0;
  let max = same ? before.max : null;
  let first: DevinRead | null = null;
  let waiting = new Waiting(same ? before.wait : null);
  let outcome: Outcome = "cut";
  let state: DevinRead["state"] = "ok";
  let passed = false;
  let fileMs = Math.max(place.db.mtimeMs, place.wal?.mtimeMs ?? 0);
  while (hasTime(budget)) {
    const held = context.beforeStart();
    if (!held.ok) return held;
    const startedAt = context.nowMs();
    const budgetMs = Math.min(budget.ms - budget.spent, DEVIN_MAX_BUDGET_MS);
    const read = readDevin({ path: place.path, fromRow: from, budgetMs, maxRows: START_ROWS },
      { start: input.start, nodeVersion: input.nodeVersion });
    budget.spent += Math.max(0, context.nowMs() - startedAt);
    budget.starts += 1;
    first ??= read;
    state = read.state;
    // A highest row below the saved one says that rows went away: read all again.
    if (state === "ok" && from > 0 && max !== null && (read.maxRow ?? 0) < max) {
      from = 0;
      max = null;
      waiting = new Waiting(null);
      continue;
    }
    if (read.db !== null) fileMs = Math.max(read.db.mtimeMs, read.wal?.mtimeMs ?? 0);
    const taken = takeAnswer(read, fileMs, !before.old, waiting, intake, context);
    if (!taken.ok) return taken;
    if (read.lastRow !== null) {
      from = read.lastRow + 1;
      passed = true;
    }
    if (state !== "ok") break;
    max = read.maxRow ?? 0;
    if (read.done) {
      outcome = "complete";
      break;
    }
    if (read.lastRow === null) break;
  }

  const now = context.nowMs();
  let endState: DevinStoreState = "ok";
  let faultSince = before.faultSince;
  if (SHORT_FAULTS.has(state)) {
    outcome = "fault";
    faultSince = Math.min(before.faultSince ?? now, now);
    if (now - faultSince >= FAULT_MS && SIGNED_FAULTS.has(state)) intake.sign(fileMs);
  } else if (state === "format" || state === "unsafe") {
    outcome = "hard";
    endState = state;
    intake.sign(state === "format" ? fileMs : now);
  } else if (state === "no_database") {
    outcome = "hard";
  } else if (first !== null) {
    faultSince = null;
  }
  // The files of before the first open: a change after it starts the next read.
  const marks = first?.db ? { db: first.db, wal: first.wal } : { db: same ? before.db : place.db, wal: place.wal };
  const next = {
    ...marks,
    next: waiting.first === null ? from : Math.min(from, waiting.first),
    max,
    faultSince,
    wait: waiting.untimed ?? (outcome === "complete" || !same ? null : before.wait),
  };
  return done(outcome, next, endState, passed, waiting.first !== null);
}

// ---------------------------------------------------------------------------
// One folder store
// ---------------------------------------------------------------------------

// What the folder stores of one pass share.
interface FolderPass {
  // The time after which no other log is opened.
  readonly deadlineMs: number;
  readonly lineCap: number;
  // Logs that were read.
  opened: number;
  // The ledger keys of all logs that are there.
  readonly seen: Set<string>;
  // False when a listing can have missed a log.
  complete: boolean;
}

const folderRead = (
  folder: string, before: DevinStoreMark, outcome: Outcome, endState: DevinStoreState, passed: boolean,
): StoreRead => ({
  key: fileKeyOf(folder), before, outcome, endState, passed, waiting: false,
  next: { db: null, wal: null, next: 0, max: null, faultSince: null, wait: null },
});

// "late": the time of the pass ended before the log was opened. "stopped": it
// ended before the end of the log.
type LogOutcome = "unchanged" | "late" | "read" | "stopped" | "unreadable";

// Reads the complete lines of one log from the position that the ledger holds, or
// from its start when the old use of its store is not taken. A log with no new
// line is not opened.
function readLog<E>(
  log: DevinLog, oldOpen: boolean, pass: FolderPass, intake: DevinIntake, context: DevinPassContext<E>,
): Result<LogOutcome, StoreError | E> {
  const key = fileKeyOf(log.path);
  const entry = context.store.ledgerGet(key);
  const saved = entry?.provider === DEVIN_LOG && entry.dev === log.dev && entry.ino === log.ino && log.size >= entry.size ? entry : null;
  const known = oldOpen ? null : saved;
  if (known !== null && known.size === log.size && known.mtimeMs === log.mtimeMs && known.again !== true) return ok("unchanged");
  if (pass.opened > 0 && context.nowMs() >= pass.deadlineMs) return ok("late");
  const held = context.beforeStart();
  if (!held.ok) return held;
  const read = readDevinLog(log, {
    offset: known?.offset ?? 0, stopAtMs: Math.max(pass.deadlineMs, context.nowMs() + MIN_LOG_MS), lineCap: pass.lineCap,
  }, context.deps);
  pass.opened += 1;
  if (!read.ok) {
    intake.refuse(null, log.mtimeMs);
    return ok("unreadable");
  }
  const waiting = new Waiting(saved?.wait ?? null);
  const taken = takeAnswer(read.value, log.mtimeMs, oldOpen, waiting, intake, context);
  if (!taken.ok) return taken;
  const { end, size, stopped } = read.value;
  const wait = waiting.untimed ?? (stopped ? saved?.wait ?? null : null);
  context.store.ledgerSet(key, {
    provider: DEVIN_LOG, dev: log.dev, ino: log.ino, size, mtimeMs: log.mtimeMs, codex: null,
    // A file that got shorter after it was listed is read from its start.
    offset: end > size ? 0 : Math.min(end, waiting.first ?? end),
    ...(wait === null ? {} : { wait }),
    ...(stopped || waiting.first !== null ? { again: true as const } : {}),
  });
  return ok(stopped ? "stopped" : "read");
}

// The logs of one folder store. A refused folder or link signs at the time of the
// pass, and a refused log at its file time.
function readFolder<E>(
  folder: string, before: DevinStoreMark, pass: FolderPass, intake: DevinIntake, context: DevinPassContext<E>,
): Result<StoreRead, StoreError | E> {
  const listing = listDevinLogs(folder, context.maxSessions, context.deps.uid);
  if (listing.state !== "listed") {
    pass.complete = false;
    if (listing.state !== "missing") intake.sign(context.nowMs());
    return ok(folderRead(folder, before, "hard", listing.state === "missing" ? "ok" : listing.state, false));
  }
  let state: DevinStoreState = "ok";
  if (listing.capped) {
    state = "unreadable";
    intake.sign(context.nowMs());
  }
  if (listing.refusedFolders > 0) {
    state = "unsafe";
    intake.sign(context.nowMs());
  }
  for (const fileMs of listing.refusedLogs) {
    state = "unsafe";
    intake.refuse(null, fileMs);
  }
  if (state !== "ok") pass.complete = false;
  for (const { path } of listing.logs) pass.seen.add(fileKeyOf(path));

  let passed = false;
  for (const log of listing.logs) {
    const read = readLog(log, !before.old, pass, intake, context);
    if (!read.ok) return read;
    if (read.value === "unreadable") state = "unreadable";
    passed ||= read.value === "read" || read.value === "stopped";
    if (read.value === "late" || read.value === "stopped") return ok(folderRead(folder, before, "cut", state, passed));
  }
  return ok(folderRead(folder, before, "complete", state, passed));
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

const faultExpired = ({ outcome, next }: StoreRead, nowMs: number): boolean =>
  outcome === "fault" && next.faultSince !== null && nowMs - next.faultSince >= FAULT_MS;

// The state of a store after the read of this pass. A short fault keeps "ok"
// only for a store that was "ok" with its old rows taken, and only when this
// pass read no page of it. In all other cases use can be missing.
function stateAfter(read: StoreRead, old: boolean, nowMs: number): DevinStoreState {
  const { before, outcome, endState, passed } = read;
  if (outcome === "hard") return endState;
  if (outcome !== "fault") return outcome === "complete" && old ? endState : "backlog";
  if (faultExpired(read, nowMs)) return "unreadable";
  return before.old && before.state === "ok" && !passed ? "ok" : "backlog";
}

// `cutCounts`: false when a cut read of this pass is not one of the reads that end the wait.
function markAfter(read: StoreRead, taken: boolean, cutCounts: boolean, nowMs: number): DevinStoreMark {
  const { before, next, outcome } = read;
  if (outcome === "unchanged") return { ...before, state: "ok" };
  if (outcome === "node_old") return { ...before, state: "node_old", clean: false };
  const old = before.old || taken;
  const atEnd = outcome === "complete";
  const state = stateAfter(read, old, nowMs);
  const cuts = old ? 0 : outcome === "cut" && cutCounts ? Math.min(before.cuts + 1, CUT_READS) : before.cuts;
  return { ...next, state, clean: atEnd && old && !read.waiting, old, cuts };
}

// The state of a store that is not there is for the present only.
function absent(store: DevinStoreMark): DevinStoreMark {
  return store.state === "ok" ? store : { ...store, state: "ok", clean: false };
}

function saveMark(store: Store, mark: DevinNativeMark): void {
  const { done, skipped, proxy, lost, since, first, stores } = mark;
  store.saveDevinNative({ done, skipped, proxy, lost, since, first, stores });
}

// The dates of an earlier build, taken from what is stored now.
function oldUseOf<E>(saved: unknown, cutoffDate: string, context: DevinPassContext<E>): Result<DevinOldUse, StoreError> {
  const { store } = context;
  const use = store.devinOldUse();
  if (!use.ok) return use;
  // A saved part that cannot be read, or a mark that was made again, says that the
  // days file was lost.
  const today = saved !== undefined || store.devinMarkRebuilt() ? localDateOf(context.zone, context.startMs) : null;
  const dates = new Set([...use.value.dates, ...(today === null ? [] : [today])]);
  return ok({
    skipped: [...dates].filter((date) => date >= cutoffDate).sort(),
    proxy: Object.fromEntries([...use.value.proxy].filter(([date]) => date >= cutoffDate)),
    lost: today,
    since: context.horizonMs,
    first: context.startMs,
  });
}

// Returns the time to take from the scan budget of this pass.
export function runDevinPass<E>(input: DevinInput, context: DevinPassContext<E>): Result<number, StoreError | E> {
  const { store, cutoffDate } = context;
  const saved = store.devinNative();
  const mark = parseMark(saved);
  const places: Place[] = input.places.flatMap((path) => {
    const db = fileMarkAt(path);
    return db === null ? [] : [{ path, key: fileKeyOf(path), db, wal: fileMarkAt(`${path}-wal`) }];
  });
  const folders = input.folders.map((path) => ({ path, key: fileKeyOf(path) }));
  const present = new Set([...places, ...folders].map(({ key }) => key));
  const others = Object.entries(mark.stores).filter(([key]) => !present.has(key))
    .slice(0, Math.max(0, MAX_STORES - present.size)).map(([key, held]) => [key, absent(held)] as const);
  if (present.size === 0) {
    if (mark.oldUse !== null) saveMark(store, { done: mark.done, ...mark.oldUse, stores: Object.fromEntries(others) });
    return ok(0);
  }

  let oldUse = mark.oldUse;
  if (oldUse === null) {
    const taken = oldUseOf(saved, cutoffDate, context);
    if (!taken.ok) return taken;
    oldUse = taken.value;
    // The mark is made first: a sign and a count need it.
    saveMark(store, { done: mark.done, ...oldUse, stores: mark.stores });
    // An earlier build counted a part of today, and no request counts on it now.
    // A lost days file makes today such a date too.
    const today = localDateOf(context.zone, context.startMs);
    if (oldUse.skipped.includes(today) || Object.hasOwn(oldUse.proxy, today)) store.noteUncounted("devin", context.startMs);
  }
  const intake = new DevinIntake(context, oldUse);
  // A store that cannot be read at all does not keep the long limit.
  const oldOpen = ({ key }: { readonly key: string }): boolean => {
    const held = mark.stores[key];
    return held === undefined || (!held.old && !["format", "unsafe", "unreadable"].includes(held.state));
  };
  const supported = devinNodeSupported(input.nodeVersion);
  const open = (supported && places.some(oldOpen)) || folders.some(oldOpen);
  const budget: Budget = {
    ms: open ? Math.min(DEVIN_OPEN_MS, context.backfillRestMs) : Math.min(DEVIN_PASS_MS, context.scanMs), spent: 0, starts: 0,
  };
  const reads: StoreRead[] = [];
  // The folder stores need no process, so they go first. A database that can be
  // read gets at least half of the time.
  const folderMs = supported && places.length > 0 ? Math.floor(budget.ms / 2) : budget.ms;
  const startedAt = context.nowMs();
  const pass: FolderPass = {
    deadlineMs: startedAt + folderMs, lineCap: input.lineCap ?? DEVIN_LINE_CAP_BYTES, opened: 0, seen: new Set(), complete: true,
  };
  for (const { path, key } of folders) {
    const before = mark.stores[key] ?? NEVER_READ;
    if (budget.ms < MIN_PASS_MS) {
      pass.complete = false;
      reads.push(folderRead(path, before, "cut", "ok", false));
      continue;
    }
    const read = readFolder(path, before, pass, intake, context);
    if (!read.ok) return read;
    reads.push(read.value);
  }
  if (folders.length > 0 && budget.ms >= MIN_PASS_MS) {
    budget.spent = Math.min(folderMs, Math.max(0, context.nowMs() - startedAt));
    // A log that left a store loses its position. After a listing that can have
    // missed logs, only the positions of old logs go.
    if (pass.complete) store.ledgerRetain(DEVIN_LOG, pass.seen);
    else store.ledgerDropOlder(DEVIN_LOG, pass.seen, context.horizonMs);
  }
  for (const place of places) {
    const read = readStore(place, mark.stores[place.key] ?? NEVER_READ, input, budget, intake, context);
    if (!read.ok) return read;
    reads.push(read.value);
  }

  // The old rows are added when each store that can be read was read to its end
  // in this pass. A wait must end: after three cut reads, after 24 hours of
  // faults, or when the rows do not fit, what was read is taken, with the sign.
  // The backfill of the logs runs one time and can leave no time here, so the wait
  // still ends when its cut is not counted.
  const cutCounts = !context.backfillRan && budget.ms >= MIN_PASS_MS;
  const now = context.nowMs();
  const waitsFor = reads.filter(({ before, outcome }) => !before.old && (outcome === "complete" || outcome === "cut" || outcome === "fault"));
  const givenUp = waitsFor.filter((read) => intake.limitHit
    || (read.outcome === "cut" && cutCounts && read.before.cuts + 1 >= CUT_READS) || faultExpired(read, now));
  const blocked = waitsFor.some((read) => read.outcome !== "complete" && !givenUp.includes(read));
  const takes = blocked ? [] : waitsFor.filter((read) => read.outcome === "complete" || (givenUp.includes(read) && read.passed));
  let done = mark.done;
  if (!blocked && waitsFor.length > 0) {
    const committed = intake.commitOld(mark.done);
    if (!committed.ok) return committed;
    done ||= takes.length > 0;
    if (givenUp.length > 0) {
      store.cutDevin(localDateOf(context.zone, context.horizonMs));
      intake.sign(context.horizonMs - 1);
    }
  }

  const stores = reads.map((read) => [read.key, markAfter(read, takes.includes(read), cutCounts, now)] as const);
  saveMark(store, {
    done, skipped: intake.skipped,
    proxy: Object.fromEntries(Object.entries(oldUse.proxy).filter(([date]) => date >= cutoffDate)),
    lost: oldUse.lost !== null && oldUse.lost >= cutoffDate ? oldUse.lost : null,
    since: oldUse.since,
    first: oldUse.first,
    stores: Object.fromEntries([...stores, ...others]),
  });
  return ok(open ? 0 : budget.spent);
}
