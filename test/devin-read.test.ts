import "./isolate.ts";

// The helper process that reads one Devin database, and the Token Meter side of it.
// Every database here is made up, in a sandbox folder. No test passes the real home
// folder or the real environment to the code that looks for a Devin place.

import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { TOKEN_MAX } from "../src/core.ts";
import { type DevinReadDeps, faultState, readDevinDb } from "../src/devin-read.ts";
import {
  DEVIN_MAX_BUDGET_MS, DEVIN_MAX_ROWS, type DevinRead, type DevinRequest, type DevinStart, devinFolders, devinNodeSupported, devinPlaces,
  readDevin,
} from "../src/devin-store.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { runDevinHelper } from "../src/spawn.ts";
import {
  CHAT_CANARY, MADE_AT, type MadeReply, WAL_IDS, changeDevinDb, makeDevinDb, reply, userMessage,
} from "./fixtures/devin-db.ts";
import { type Sandbox, makeSandbox } from "./sandbox.ts";

const SOURCE = join(import.meta.dirname, "..", "src");
const HELPER = join(SOURCE, `devin-read${extname(import.meta.filename)}`);
const WRITER = join(import.meta.dirname, "fixtures", `devin-db${extname(import.meta.filename)}`);
// With the 5 s that the start adds, each helper has at most 8 s.
const BUDGET_MS = 3_000;
const CHILD_MS = 8_000;
const WRITER_MS = 10_000;
const MADE_AT_MS = Date.parse(MADE_AT);

const hashOf = (id: string): string => createHash("sha256").update(id).digest("hex");

function dbPath(box: Sandbox, folder = "store"): string {
  return box.path(folder, "cli", "sessions.db");
}

const requestFor = (path: string, over: Partial<DevinRequest> = {}): DevinRequest =>
  ({ path, fromRow: 0, budgetMs: BUDGET_MS, maxRows: DEVIN_MAX_ROWS, ...over });

function read(path: string, over: Partial<DevinRequest> = {}): DevinRead {
  return readDevin(requestFor(path, over), { start: runDevinHelper, nodeVersion: process.versions.node });
}

const keysOf = (result: DevinRead): readonly (string | null)[] => result.replies.map((line) => line.key);
const hashesOf = (...ids: readonly string[]): readonly string[] => ids.map(hashOf);

// Every entry of the folder: name, size, times in ns, inode, mode and bytes. No
// connection of this process is open when it runs.
function snapshot(folder: string): readonly string[] {
  return readdirSync(folder).sort().map((name) => {
    const path = join(folder, name);
    const info = lstatSync(path, { bigint: true });
    const bytes = info.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "";
    return [name, info.size, info.mtimeNs, info.ctimeNs, info.ino, info.mode, bytes].join(" ");
  });
}

function unchanged<T>(folder: string, act: () => T): T {
  const before = snapshot(folder);
  const result = act();
  assert.deepEqual(snapshot(folder), before, "a read changed a file of the store");
  return result;
}

const sizeOf = (path: string): number | null => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info === undefined ? null : info.size;
};

// Starts the writer fixture and waits until it says that the state is made.
async function startWriter(t: TestContext, box: Sandbox, mode: "hold" | "journal", path: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--no-warnings", WRITER, mode, path], {
    env: box.env, stdio: ["ignore", "pipe", "ignore"], timeout: WRITER_MS, killSignal: "SIGKILL",
  });
  t.after(() => stopWriter(child));
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once("data", () => resolve());
    child.once("exit", () => reject(new Error("the writer ended before its state was made")));
    child.once("error", reject);
  });
  return child;
}

async function stopWriter(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await gone;
}

const BASE = [reply({ id: "base-1" }), userMessage(), reply({ id: "base-2" })];
const BASE_IDS = ["base-1", "base-2"] as const;

// ---------------------------------------------------------------------------
// No read changes a file of the store
// ---------------------------------------------------------------------------

test("a closed database with no -wal is read and no file changes", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, BASE);
  assert.equal(sizeOf(`${path}-wal`), null);
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "ok");
  assert.deepEqual(keysOf(result), hashesOf(...BASE_IDS));
  assert.equal(result.done, true);
});

test("a closed database with a -wal of 0 bytes is read and no file changes", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, BASE);
  writeFileSync(`${path}-wal`, "", { mode: 0o600 });
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "ok");
  assert.deepEqual(keysOf(result), hashesOf(...BASE_IDS));
  assert.equal(result.wal?.size, 0);
});

test("a database that another process has open is read with its -wal rows and no file changes", async (t) => {
  const box = makeSandbox(t);
  const path = dbPath(box);
  makeDevinDb(path, BASE);
  const mainBytes = readFileSync(path);
  await startWriter(t, box, "hold", path);
  assert.ok((sizeOf(`${path}-wal`) ?? 0) > 0);
  assert.ok(readFileSync(path).equals(mainBytes), "the new rows are only in the -wal");
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "ok");
  assert.deepEqual(keysOf(result), hashesOf(...BASE_IDS, ...WAL_IDS));
});

test("a database that a crash left is read with all committed rows and no file changes", async (t) => {
  const box = makeSandbox(t);
  const path = dbPath(box);
  makeDevinDb(path, BASE);
  await stopWriter(await startWriter(t, box, "hold", path));
  assert.ok((sizeOf(`${path}-wal`) ?? 0) > 0);
  assert.ok((sizeOf(`${path}-shm`) ?? 0) > 0);
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "ok");
  assert.deepEqual(keysOf(result), hashesOf(...BASE_IDS, ...WAL_IDS));
});

test("a -journal with content stops the read before the open and no file changes", async (t) => {
  const box = makeSandbox(t);
  const path = dbPath(box);
  makeDevinDb(path, Array.from({ length: 200 }, (_, index) => reply({ id: `base-${index}` })));
  await stopWriter(await startWriter(t, box, "journal", path));
  assert.ok((sizeOf(`${path}-journal`) ?? 0) > 0);
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "journal");
  assert.deepEqual([result.replies, result.refused, result.lastRow, result.done], [[], [], null, false]);
});

test("a -wal with content and no -shm stops the read and no file changes", async (t) => {
  const box = makeSandbox(t);
  const path = dbPath(box);
  makeDevinDb(path, BASE);
  await stopWriter(await startWriter(t, box, "hold", path));
  rmSync(`${path}-shm`);
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "wal_no_shm");
  assert.deepEqual([result.replies, result.refused, result.lastRow, result.done], [[], [], null, false]);
});

// The rows of BASE are in the main file. The -wal and the -shm are those of a crash.
async function crashedDb(t: TestContext): Promise<string> {
  const box = makeSandbox(t);
  const path = dbPath(box);
  makeDevinDb(path, BASE);
  await stopWriter(await startWriter(t, box, "hold", path));
  return path;
}

for (const shm of ["with a", "with no"] as const) {
  test(`a database of 0 bytes with a full -wal ${shm} -shm is not opened and no file changes`, async (t) => {
    const path = await crashedDb(t);
    if (shm === "with no") rmSync(`${path}-shm`);
    truncateSync(path, 0);
    const walBytes = sizeOf(`${path}-wal`) ?? 0;
    assert.ok(walBytes > 33);
    const result = unchanged(dirname(path), () => read(path));
    assert.equal(result.state, "format");
    assert.deepEqual([result.replies, result.refused, result.lastRow, result.done], [[], [], null, false]);
    assert.deepEqual([result.db?.size, result.wal?.size], [0, walBytes]);
  });

  test(`a -wal of only its header ${shm} -shm counts as empty: all rows at once and no file changes`, async (t) => {
    const path = await crashedDb(t);
    if (shm === "with no") rmSync(`${path}-shm`);
    truncateSync(`${path}-wal`, 32);
    const startedAt = performance.now();
    const result = unchanged(dirname(path), () => read(path));
    assert.ok(performance.now() - startedAt < 5_000, "the read waited for the -wal");
    assert.deepEqual([result.state, result.done, result.wal?.size], ["ok", true, 32]);
    assert.deepEqual(keysOf(result), hashesOf(...BASE_IDS));
  });
}

test("a -wal of 33 bytes with no -shm stops the read and no file changes", async (t) => {
  const path = await crashedDb(t);
  rmSync(`${path}-shm`);
  truncateSync(`${path}-wal`, 33);
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "wal_no_shm");
  assert.deepEqual([result.replies, result.done], [[], false]);
});

test("a database of 0 bytes with a -journal with content gives the state \"journal\" and no file changes", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path);
  truncateSync(path, 0);
  writeFileSync(`${path}-journal`, "made", { mode: 0o600 });
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "journal");
});

// The SQLite manual does not name readonly_shm. The read of an open database stands
// on it, so this test holds what SQLite does, without the helper.
const READONLY_SHM = "SQLite with mode=ro&readonly_shm=1 does not act as the Devin helper needs on this Node";

function countWithReadonlyShm(path: string): number {
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=ro&readonly_shm=1`, { readOnly: true });
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM message_nodes").get()?.["n"]);
  } finally {
    db.close();
  }
}

for (const state of ["open", "crashed"] as const) {
  test(`SQLite reads an ${state} WAL database with readonly_shm: all rows, no file changed`, async (t) => {
    const box = makeSandbox(t);
    const path = dbPath(box);
    makeDevinDb(path, BASE);
    const writer = await startWriter(t, box, "hold", path);
    if (state === "crashed") await stopWriter(writer);
    const before = snapshot(dirname(path));
    assert.equal(countWithReadonlyShm(path), BASE.length + WAL_IDS.length, `${READONLY_SHM}: rows are missing`);
    assert.deepEqual(snapshot(dirname(path)), before, `${READONLY_SHM}: a file changed`);
  });
}

test("a path with URL characters opens that file and adds no parameter", (t) => {
  const box = makeSandbox(t);
  // Without escapes, "?" starts a parameter, "#" cuts the name and "%41" reads as "A".
  const path = dbPath(box, "a%41 b?mode=rwc#c");
  makeDevinDb(path, [reply({ id: "odd-path" })]);
  makeDevinDb(dbPath(box, "aA b"), [reply({ id: "other-path" })]);
  const folders = readdirSync(box.root).sort();
  const result = unchanged(dirname(path), () => read(path));
  assert.equal(result.state, "ok");
  assert.deepEqual(keysOf(result), hashesOf("odd-path"));
  assert.deepEqual(readdirSync(box.root).sort(), folders);
});

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

test("a reply gives the hash of its ID, its model, the time in its JSON and four counts", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, [userMessage(), reply({ id: "made-7", context: 15 })]);
  const result = read(path);
  assert.deepEqual(result.replies, [{
    row: 2, key: hashOf("made-7"), model: "swe-test", atMs: MADE_AT_MS, counts: { input: 10, cacheRead: 3, cacheWrite: 2, output: 5 },
  }]);
  assert.deepEqual(result.refused, []);
  assert.deepEqual([result.lastRow, result.maxRow, result.done], [2, 2, true]);
  assert.deepEqual(result.db, { dev: lstatSync(path).dev, ino: lstatSync(path).ino, size: lstatSync(path).size, mtimeMs: lstatSync(path).mtimeMs });
  assert.equal(result.wal, null);
});

test("an absent cache count is 0, and a reply with no ID or no counts still gives a line", (t) => {
  const path = dbPath(makeSandbox(t));
  const none = { input: undefined, output: undefined, cacheRead: undefined, cacheWrite: undefined };
  makeDevinDb(path, [
    reply({ id: "made-1", cacheRead: null, cacheWrite: undefined }),
    reply({ id: undefined }),
    reply({ id: "made-3", ...none }),
    reply({ id: "made-4", input: null, output: null, cacheRead: null, cacheWrite: null, at: undefined }),
    JSON.stringify({ role: "assistant", content: `${CHAT_CANARY} pending` }),
  ]);
  const result = read(path);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.replies.map((line) => [line.row, line.key, line.atMs, line.counts]), [
    [1, hashOf("made-1"), MADE_AT_MS, { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 }],
    [2, null, MADE_AT_MS, { input: 10, cacheRead: 3, cacheWrite: 2, output: 5 }],
    [3, hashOf("made-3"), MADE_AT_MS, null],
    [4, hashOf("made-4"), null, null],
    [5, null, null, null],
  ]);
});

test("a model name with a mail address, a path or a text becomes \"other\" and the reply counts", (t) => {
  const path = dbPath(makeSandbox(t));
  const names = ["someone@example.test", "folder/model", `${CHAT_CANARY} some text`, "m".repeat(65), 7, undefined];
  makeDevinDb(path, names.map((model, index) => reply({ id: `made-${index}`, model })));
  const result = read(path);
  assert.deepEqual(result.replies.map((line) => [line.model, line.counts?.input]), names.map(() => ["other", 10]));
  assert.deepEqual(result.refused, []);
});

const MIB = 1024 * 1024;
const oversized = (): string => JSON.stringify({ role: "assistant", content: "x".repeat(8 * MIB) });
const bytes = (): Uint8Array => new TextEncoder().encode(reply());
const changed = (made: MadeReply): string => reply(made);
const withMetadata = (metadata: unknown): string => JSON.stringify({ role: "assistant", metadata });

const FAULTS: readonly (readonly [name: string, message: () => string | Uint8Array, fault: string, atMs: number | null])[] = [
  ["broken JSON", () => `{"role":"assistant","content":"${CHAT_CANARY}`, "bad_json", null],
  ["JSON that is not an object", () => JSON.stringify([`${CHAT_CANARY}`]), "not_object", null],
  ["a blob in the text column", bytes, "not_text", null],
  ["a row over 8 MiB", oversized, "too_large", null],
  ["a role that is not a text", () => JSON.stringify({ role: 3 }), "bad_type", null],
  ["metadata that is not an object", () => withMetadata(`${CHAT_CANARY}`), "bad_type", null],
  ["metrics that is not an object", () => withMetadata({ created_at: MADE_AT, metrics: [1] }), "bad_type", MADE_AT_MS],
  ["a count as text", () => changed({ input: "10" }), "bad_count", MADE_AT_MS],
  ["a fraction", () => changed({ output: 1.5 }), "bad_count", MADE_AT_MS],
  ["a negative count", () => changed({ cacheRead: -1 }), "bad_count", MADE_AT_MS],
  ["a count over the limit", () => changed({ cacheWrite: TOKEN_MAX + 1 }), "bad_count", MADE_AT_MS],
  ["a count over the range of an integer", () => reply().replace('"input_tokens":10', `"input_tokens":1${"0".repeat(30)}`), "bad_count", MADE_AT_MS],
  ["an output count with no input count", () => changed({ input: null }), "bad_count", MADE_AT_MS],
  ["a context count that is not the sum", () => changed({ context: 16 }), "bad_check", MADE_AT_MS],
  ["a context count as text", () => changed({ context: "15" }), "bad_check", MADE_AT_MS],
  ["an ID over 200 bytes", () => changed({ id: "é".repeat(101) }), "bad_id", MADE_AT_MS],
  ["an ID that is not a text", () => changed({ id: 12 }), "bad_id", MADE_AT_MS],
  ["an empty ID", () => changed({ id: "" }), "bad_id", MADE_AT_MS],
  ["counts with no time", () => changed({ at: undefined }), "bad_time", null],
  ["a time that is not an ISO time", () => changed({ at: 1793846478 }), "bad_time", null],
];

for (const [name, message, fault, atMs] of FAULTS) {
  test(`${name} is refused with "${fault}" and the rows after it count`, (t) => {
    const path = dbPath(makeSandbox(t));
    makeDevinDb(path, [message(), reply({ id: "after" })]);
    const result = read(path);
    assert.equal(result.state, "ok");
    assert.deepEqual(result.refused, [{ row: 1, fault, atMs }]);
    assert.deepEqual(keysOf(result), hashesOf("after"));
  });
}

test("an ID of 200 bytes and a count at the limit are accepted", (t) => {
  const path = dbPath(makeSandbox(t));
  const id = "é".repeat(100);
  makeDevinDb(path, [reply({ id, input: TOKEN_MAX, cacheRead: 0, cacheWrite: 0 })]);
  const result = read(path);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.replies.map((line) => [line.key, line.counts?.input]), [[hashOf(id), TOKEN_MAX]]);
});

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

for (const [name, schema] of [
  ["no table", "CREATE TABLE other (row_id INTEGER PRIMARY KEY, chat_message TEXT)"],
  ["a view in place of the table", "CREATE TABLE other (row_id INTEGER PRIMARY KEY, chat_message TEXT); CREATE VIEW message_nodes AS SELECT * FROM other"],
  ["no chat_message column", "CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, message TEXT)"],
  ["no row_id column", "CREATE TABLE message_nodes (id INTEGER PRIMARY KEY, chat_message TEXT)"],
  ["a row_id that is not the key", "CREATE TABLE message_nodes (row_id INTEGER, chat_message TEXT)"],
  ["a chat_message of another type", "CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, chat_message BLOB)"],
] as const) {
  test(`a database with ${name} gives the state "format"`, (t) => {
    const path = dbPath(makeSandbox(t));
    makeDevinDb(path, [], schema);
    const result = read(path);
    assert.equal(result.state, "format");
    assert.deepEqual([result.replies, result.refused, result.done], [[], [], false]);
  });
}

test("an unknown schema number and an unknown column do not stop the read", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, BASE);
  changeDevinDb(path, `CREATE TABLE refinery_schema_history (version INTEGER);
    INSERT INTO refinery_schema_history VALUES (999);
    ALTER TABLE message_nodes ADD COLUMN unknown_column TEXT`);
  const result = read(path);
  assert.equal(result.state, "ok");
  assert.deepEqual(keysOf(result), hashesOf(...BASE_IDS));
});

test("an empty table is read to its end", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path);
  const result = read(path);
  assert.deepEqual([result.state, result.lastRow, result.maxRow, result.done], ["ok", null, null, true]);
});

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

const many = (count: number): readonly string[] => Array.from({ length: count }, (_, index) => reply({ id: `many-${index + 1}` }));
const rowsOf = (result: DevinRead): readonly number[] => result.replies.map((line) => line.row);
const range = (first: number, last: number): readonly number[] => Array.from({ length: last - first + 1 }, (_, index) => first + index);

function inProcess(over: Partial<DevinReadDeps> = {}): DevinReadDeps {
  return { Database: DatabaseSync, uid: defaultDeps().uid, nowMs: Date.now, clockMs: () => 0, ...over };
}

function readHere(path: string, deps: DevinReadDeps, over: Partial<DevinRequest> = {}) {
  const lines: Record<string, unknown>[] = [];
  const end = readDevinDb(requestFor(path, over), deps, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
  return { end, rows: lines.map((line) => line["row"]) };
}

test("more than one page of rows is read to the end", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, many(1_200));
  const result = read(path);
  assert.deepEqual(rowsOf(result), range(1, 1_200));
  assert.deepEqual([result.lastRow, result.maxRow, result.done], [1_200, 1_200, true]);
});

test("the row limit stops the read, and a second read goes on from the last row", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, many(1_200));
  const first = read(path, { maxRows: 700 });
  assert.deepEqual(rowsOf(first), range(1, 700));
  assert.deepEqual([first.state, first.lastRow, first.maxRow, first.done], ["ok", 700, 1_200, false]);
  const second = read(path, { fromRow: 701 });
  assert.deepEqual(rowsOf(second), range(701, 1_200));
  assert.equal(second.done, true);
});

test("the time limit stops the read between two pages", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, many(1_200));
  let clock = 0;
  const { end, rows } = readHere(path, inProcess({ clockMs: () => clock, afterPage: () => { clock += 600; } }), { budgetMs: 1_000 });
  assert.deepEqual(rows, range(1, 1_000));
  assert.deepEqual([end.state, end.lastRow, end.done], ["ok", 1_000, false]);
});

function runWriterNow(box: Sandbox, mode: "vacuum", path: string): void {
  const child = spawnSync(process.execPath, ["--no-warnings", WRITER, mode, path], {
    env: box.env, timeout: CHILD_MS, killSignal: "SIGKILL",
  });
  assert.equal(child.status, 0);
}

test("a delete and VACUUM between two pages drops the next page, and no row is wrong", (t) => {
  const box = makeSandbox(t);
  const path = dbPath(box);
  makeDevinDb(path, many(1_200));
  let pages = 0;
  const { end, rows } = readHere(path, inProcess({
    afterPage: () => {
      pages += 1;
      if (pages === 1) runWriterNow(box, "vacuum", path);
    },
  }));
  assert.deepEqual(rows, range(1, 500));
  assert.deepEqual([end.state, end.lastRow, end.done], ["changed", 500, false]);
});

const appearing = (path: string, walBytes: number): DevinReadDeps =>
  inProcess({ afterPage: () => writeFileSync(`${path}-wal`, new Uint8Array(walBytes), { mode: 0o600 }) });

test("a -wal of more than its header that appears between two pages drops the next page", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, many(700));
  const { end, rows } = readHere(path, appearing(path, 33));
  assert.deepEqual(rows, range(1, 500));
  assert.deepEqual([end.state, end.done], ["changed", false]);
});

test("a -wal of only a header that appears between two pages does not stop the read", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, many(700));
  const { end, rows } = readHere(path, appearing(path, 32));
  assert.deepEqual(rows, range(1, 700));
  assert.deepEqual([end.state, end.done], ["ok", true]);
});

test("a database that is replaced between two pages of an open read drops the next page", async (t) => {
  const box = makeSandbox(t);
  const path = dbPath(box);
  makeDevinDb(path, many(700));
  await startWriter(t, box, "hold", path);
  const { end, rows } = readHere(path, inProcess({
    afterPage: () => {
      renameSync(path, `${path}.old`);
      writeFileSync(path, "made", { mode: 0o600 });
    },
  }));
  assert.deepEqual(rows, range(1, 500));
  assert.deepEqual([end.state, end.done], ["changed", false]);
});

// ---------------------------------------------------------------------------
// Files and folders
// ---------------------------------------------------------------------------

test("a path with no database gives the state \"no_database\"", (t) => {
  const box = makeSandbox(t);
  assert.equal(read(dbPath(box)).state, "no_database");
});

const UNSAFE: readonly (readonly [name: string, make: (path: string) => void])[] = [
  ["a database that is a link", (path) => {
    renameSync(path, `${path}.real`);
    symlinkSync(`${path}.real`, path);
  }],
  ["a database with a second hard link", (path) => linkSync(path, `${path}.second`)],
  ["a database that the group can write", (path) => chmodSync(path, 0o620)],
  ["a database that all can write", (path) => chmodSync(path, 0o602)],
  ["a folder in place of the database", (path) => {
    rmSync(path);
    mkdirSync(path, { mode: 0o700 });
  }],
  ["a database folder that the group can write", (path) => chmodSync(dirname(path), 0o720)],
  ["a parent folder that all can write", (path) => chmodSync(dirname(dirname(path)), 0o702)],
  ["a database folder that is a link", (path) => {
    renameSync(dirname(path), `${dirname(path)}.real`);
    symlinkSync(`${dirname(path)}.real`, dirname(path));
  }],
  ["a -wal that is a link", (path) => symlinkSync(`${path}.none`, `${path}-wal`)],
  ["a -shm that all can write", (path) => {
    writeFileSync(`${path}-shm`, "");
    chmodSync(`${path}-shm`, 0o602);
  }],
  ["a -journal that is a link", (path) => symlinkSync(`${path}.none`, `${path}-journal`)],
];

for (const [name, make] of UNSAFE) {
  test(`${name} gives the state "unsafe"`, (t) => {
    const path = dbPath(makeSandbox(t));
    makeDevinDb(path, BASE);
    make(path);
    const result = read(path);
    assert.equal(result.state, "unsafe");
    assert.deepEqual([result.replies, result.refused, result.done], [[], [], false]);
  });
}

test("a database of another owner gives the state \"unsafe\"", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, BASE);
  const { end, rows } = readHere(path, inProcess({ uid: defaultDeps().uid + 1 }));
  assert.deepEqual([end.state, rows], ["unsafe", []]);
});

test("a file that is not a database gives the state \"malformed\"", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path);
  writeFileSync(path, `${CHAT_CANARY} this is not a database `.repeat(200));
  assert.equal(read(path).state, "malformed");
});

test("a database that can not be opened gives the state \"cannot_open\"", { skip: process.getuid?.() === 0 }, (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, BASE);
  chmodSync(path, 0o000);
  assert.equal(read(path).state, "cannot_open");
});

test("each SQLite result code maps to one fixed state", () => {
  const states = [5, 6, 15, 261, 11, 26, 267, 14, 8, 10, 1, 7, undefined].map((errcode) => faultState({ errcode }));
  assert.deepEqual(states, [
    "locked", "locked", "locked", "locked", "malformed", "malformed", "malformed",
    "cannot_open", "cannot_open", "cannot_open", "format", "error", "error",
  ]);
  assert.equal(faultState(null), "error");
});

// ---------------------------------------------------------------------------
// The start and the two ends of the exchange
// ---------------------------------------------------------------------------

test("an old Node gives \"node_old\" and starts no process", () => {
  let starts = 0;
  const start: DevinStart = () => {
    starts += 1;
    return { ok: false, error: "error" };
  };
  for (const nodeVersion of ["20.19.0", "21.7.3", "22.0.0", "22.14.0", "23.0.0", "23.9.0", "", "made"]) {
    assert.equal(devinNodeSupported(nodeVersion), false, nodeVersion);
    assert.equal(readDevin(requestFor("/made/sessions.db"), { start, nodeVersion }).state, "node_old", nodeVersion);
  }
  assert.equal(starts, 0);
  for (const nodeVersion of ["22.15.0", "22.22.3", "23.10.0", "24.0.0", "25.9.0", "26.14.0"]) {
    assert.equal(devinNodeSupported(nodeVersion), true, nodeVersion);
  }
});

test("the helper starts with an empty environment, no shell, and the request on stdin", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, BASE);
  const real = childProcess.spawnSync;
  const calls: unknown[][] = [];
  childProcess.spawnSync = ((...call: Parameters<typeof spawnSync>) => {
    calls.push(call);
    return real(...call);
  }) as typeof spawnSync;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawnSync = real;
    syncBuiltinESMExports();
  });
  assert.equal(read(path).state, "ok");
  assert.equal(calls.length, 1);
  const [file, args, options] = calls[0] as [string, readonly string[], Record<string, unknown>];
  assert.equal(file, process.execPath);
  assert.deepEqual(args, ["--no-warnings", realpathSync(HELPER)]);
  assert.deepEqual(options, {
    input: JSON.stringify(requestFor(path)), env: {}, cwd: "/", shell: false, stdio: ["pipe", "pipe", "ignore"],
    encoding: "utf8", timeout: BUDGET_MS + 5_000, maxBuffer: 16 * MIB, killSignal: "SIGKILL",
  });
});

test("the start reports a time limit and an output limit, and refuses limits over its maximum", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, many(100));
  const input = JSON.stringify(requestFor(path));
  assert.deepEqual(runDevinHelper(input, { timeoutMs: 1, maxBytes: MIB }), { ok: false, error: "timeout" });
  assert.deepEqual(runDevinHelper(input, { timeoutMs: CHILD_MS, maxBytes: 100 }), { ok: false, error: "output_limit" });
  for (const limits of [
    { timeoutMs: 0, maxBytes: MIB }, { timeoutMs: 25_001, maxBytes: MIB }, { timeoutMs: 1.5, maxBytes: MIB },
    { timeoutMs: CHILD_MS, maxBytes: 0 }, { timeoutMs: CHILD_MS, maxBytes: 16 * MIB + 1 },
  ]) {
    assert.deepEqual(runDevinHelper(input, limits), { ok: false, error: "error" }, JSON.stringify(limits));
  }
});

function runHelper(input: string) {
  return spawnSync(process.execPath, ["--no-warnings", HELPER], {
    input, env: {}, cwd: "/", encoding: "utf8", timeout: CHILD_MS, killSignal: "SIGKILL", maxBuffer: 16 * MIB,
  });
}

const NO_END = { lastRow: null, done: false, maxRow: null, db: null, wal: null };

test("the helper refuses a request that is not exactly right and opens nothing", (t) => {
  const path = dbPath(makeSandbox(t));
  makeDevinDb(path, BASE);
  // Real databases that a wider check would open: another name, and paths that are not in their resolved form.
  const otherName = join(dirname(path), "other.db");
  makeDevinDb(otherName, BASE);
  const unresolved = [`${dirname(path)}/../cli/sessions.db`, `${dirname(path)}//sessions.db`, `${dirname(path)}/./sessions.db`];
  const good = requestFor(path);
  const bad = [
    "", "made", "[]", "null",
    ...[
      { ...good, path: otherName }, { ...good, path: dirname(path) }, { ...good, path: `${path}/` },
      ...unresolved.map((entry) => ({ ...good, path: entry })),
      { ...good, path: "relative/sessions.db" }, { ...good, path: `${path}\0` }, { ...good, path: 3 },
      { ...good, path: `/${"p".repeat(5_000)}` }, { ...good, fromRow: -1 }, { ...good, fromRow: 1.5 },
      { ...good, budgetMs: 0 }, { ...good, budgetMs: DEVIN_MAX_BUDGET_MS + 1 }, { ...good, maxRows: 0 },
      { ...good, maxRows: DEVIN_MAX_ROWS + 1 }, { ...good, extra: 1 }, { path },
    ].map((request) => JSON.stringify(request)),
    JSON.stringify(good) + " ".repeat(70 * 1024),
  ];
  for (const input of bad) {
    const child = runHelper(input);
    assert.equal(child.status, 0);
    assert.deepEqual(JSON.parse(child.stdout), { end: { state: "error", ...NO_END } }, input.slice(0, 80));
  }
});

const END = { state: "ok", lastRow: 2, done: true, maxRow: 2, db: { dev: 1, ino: 2, size: 3, mtimeMs: 4.5 }, wal: null };
const GOOD = { row: 1, key: hashOf("made"), model: "swe-test", atMs: MADE_AT_MS, counts: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 } };
const REFUSED = { row: 2, fault: "bad_json", atMs: null };
const answerOf = (...lines: readonly unknown[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

const answered = (text: string, over: Partial<DevinRequest> = {}): DevinRead =>
  readDevin(requestFor("/made/sessions.db", over), { start: () => ({ ok: true, value: text }), nodeVersion: "24.0.0" });

test("the answer of the helper is taken line by line", () => {
  assert.deepEqual(answered(answerOf(GOOD, REFUSED, { end: END })), { ...END, replies: [GOOD], refused: [REFUSED] });
});

const nothing = (state: string) => ({ state, ...NO_END, replies: [], refused: [] });

test("an answer with any wrong line gives \"error\" and no row", () => {
  const end = { end: END };
  const answers: readonly (readonly [string, string])[] = [
    ["no text", ""],
    ["no end line", answerOf(GOOD)],
    ["a cut end line", answerOf(GOOD, end).slice(0, -3)],
    ["a line after the end line", answerOf(end, GOOD)],
    ["a line that is not JSON", `made\n${answerOf(end)}`],
    ["an extra field", answerOf({ ...GOOD, text: CHAT_CANARY }, end)],
    ["a key that is not a hash", answerOf({ ...GOOD, key: CHAT_CANARY }, end)],
    ["a model with a path", answerOf({ ...GOOD, model: "a/b" }, end)],
    ["a negative count", answerOf({ ...GOOD, counts: { ...GOOD.counts, input: -1 } }, end)],
    ["a count over the limit", answerOf({ ...GOOD, counts: { ...GOOD.counts, output: TOKEN_MAX + 1 } }, end)],
    ["an extra count", answerOf({ ...GOOD, counts: { ...GOOD.counts, text: 1 } }, end)],
    ["counts with no time", answerOf({ ...GOOD, atMs: null }, end)],
    ["a fault code that is not in the list", answerOf({ ...REFUSED, fault: CHAT_CANARY }, end)],
    ["rows that do not go up", answerOf(REFUSED, GOOD, end)],
    ["a row after the last row", answerOf({ ...GOOD, row: 3 }, end)],
    ["a state that is not in the list", answerOf({ end: { ...END, state: "node_old" } })],
    ["an extra end field", answerOf({ end: { ...END, text: CHAT_CANARY } })],
    ["a last row as text", answerOf({ end: { ...END, lastRow: "2" } })],
    ["a file mark with a path", answerOf({ end: { ...END, db: { ...END.db, path: "made" } } })],
  ];
  for (const [name, text] of answers) assert.deepEqual(answered(text), nothing("error"), name);
  assert.deepEqual(answered(answerOf(GOOD, end), { fromRow: 2 }), nothing("error"), "a row before the first row");
  assert.deepEqual(answered(answerOf(GOOD, REFUSED, end), { maxRows: 1 }), nothing("error"), "more rows than asked");
});

test("a failed start gives its fixed code and no row", () => {
  for (const error of ["timeout", "output_limit", "error"] as const) {
    const result = readDevin(requestFor("/made/sessions.db"), { start: () => ({ ok: false, error }), nodeVersion: "24.0.0" });
    assert.deepEqual(result, nothing(error));
  }
});

test("no chat text, title, raw ID or path leaves the helper", (t) => {
  const path = dbPath(makeSandbox(t), `${CHAT_CANARY}-home`);
  makeDevinDb(path, [
    userMessage(), reply({ id: `${CHAT_CANARY}-id`, model: `${CHAT_CANARY} some text` }),
    `{"role":"assistant","content":"${CHAT_CANARY}`, reply({ input: CHAT_CANARY }),
    reply({ id: `${CHAT_CANARY}`.repeat(20) }), reply({ at: `${CHAT_CANARY}` }),
  ]);
  const good = runHelper(JSON.stringify(requestFor(path)));
  assert.equal(good.status, 0);
  assert.equal(good.stderr, "");
  assert.equal(good.stdout.includes("CANARY"), false);
  assert.equal(good.stdout.trimEnd().split("\n").length, 6);
  writeFileSync(path, `${CHAT_CANARY} not a database `.repeat(200));
  for (const input of [JSON.stringify(requestFor(path)), `{"path":"${path}`]) {
    const bad = runHelper(input);
    assert.equal(bad.stdout.includes("CANARY") || bad.stderr.includes("CANARY"), false);
    assert.equal(bad.stderr, "");
  }
  assert.equal(JSON.stringify(read(path)).includes("CANARY"), false);
});

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

function touch(path: string): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, "", { mode: 0o600 });
  return path;
}

test("the places are the database of DEVIN_SESSIONS_DIR and the database in the data folder", (t) => {
  const box = makeSandbox(t);
  const home = box.home;
  assert.deepEqual(devinPlaces({}, home), []);
  const usual = touch(join(home, ".local", "share", "devin", "cli", "sessions.db"));
  assert.deepEqual(devinPlaces({}, home), [usual]);
  const flat = touch(box.path("own", "sessions.db"));
  assert.deepEqual(devinPlaces({ DEVIN_SESSIONS_DIR: box.path("own") }, home), [flat, usual]);
  const nested = touch(box.path("own", "cli", "sessions.db"));
  assert.deepEqual(devinPlaces({ DEVIN_SESSIONS_DIR: box.path("own") }, home), [nested, usual]);
  const data = touch(box.path("data-home", "devin", "cli", "sessions.db"));
  assert.deepEqual(devinPlaces({ XDG_DATA_HOME: box.path("data-home") }, home), [data]);
  for (const relative of ["own", "", "."]) {
    assert.deepEqual(devinPlaces({ DEVIN_SESSIONS_DIR: relative, XDG_DATA_HOME: relative }, home), [usual], relative);
  }
});

test("one database that two places name is read one time, by its own path", (t) => {
  const box = makeSandbox(t);
  const usual = touch(join(box.home, ".local", "share", "devin", "cli", "sessions.db"));
  assert.deepEqual(devinPlaces({ DEVIN_SESSIONS_DIR: join(box.home, ".local", "share", "devin") }, box.home), [usual]);
  symlinkSync(join(box.home, ".local", "share", "devin"), box.path("linked"));
  assert.deepEqual(devinPlaces({ DEVIN_SESSIONS_DIR: box.path("linked") }, box.home), [usual]);
});

test("the folder stores are the sessions folders next to the three database places, each real folder one time", (t) => {
  const box = makeSandbox(t);
  const folder = (...parts: string[]): string => {
    const path = box.path(...parts, "sessions");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  };
  assert.deepEqual(devinFolders({}, box.home), []);
  const usual = folder("home", ".local", "share", "devin", "cli");
  assert.deepEqual(devinFolders({}, box.home), [usual]);
  const nested = folder("own", "cli");
  const flat = folder("own");
  assert.deepEqual(devinFolders({ DEVIN_SESSIONS_DIR: box.path("own") }, box.home), [nested, flat, usual]);
  const data = folder("data-home", "devin", "cli");
  assert.deepEqual(devinFolders({ XDG_DATA_HOME: box.path("data-home") }, box.home), [data]);
  assert.deepEqual(devinFolders({ DEVIN_SESSIONS_DIR: join(box.home, ".local", "share", "devin") }, box.home), [usual]);
  symlinkSync(join(box.home, ".local", "share", "devin"), box.path("linked"));
  assert.deepEqual(devinFolders({ DEVIN_SESSIONS_DIR: box.path("linked") }, box.home), [usual]);
  for (const relative of ["own", "", "."]) {
    assert.deepEqual(devinFolders({ DEVIN_SESSIONS_DIR: relative, XDG_DATA_HOME: relative }, box.home), [usual], relative);
  }
});

test("a folder that can not be opened gives a store only in DEVIN_SESSIONS_DIR and under a devin folder that is seen", {
  skip: process.getuid?.() === 0,
}, (t) => {
  const box = makeSandbox(t);
  const share = box.path("home", ".local", "share");
  const devin = join(share, "devin");
  const database = join(devin, "cli", "sessions.db");
  const sessions = join(devin, "cli", "sessions");
  const own = box.path("own");
  const nested = join(own, "cli");
  mkdirSync(share, { recursive: true, mode: 0o700 });
  mkdirSync(own, { mode: 0o700 });
  const foundWhileClosed = (folder: string, env: Record<string, string> = {}) => {
    chmodSync(folder, 0o000);
    try {
      return [devinPlaces(env, box.home), devinFolders(env, box.home)];
    } finally {
      chmodSync(folder, 0o700);
    }
  };

  assert.deepEqual(foundWhileClosed(share), [[], []], "a user with no Devin");
  assert.deepEqual(foundWhileClosed(own, { DEVIN_SESSIONS_DIR: own }),
    [[join(nested, "sessions.db")], [join(nested, "sessions"), join(own, "sessions")]]);
  touch(database);
  mkdirSync(sessions, { mode: 0o700 });
  assert.deepEqual(foundWhileClosed(share), [[], []], "a Devin that can not be seen");
  assert.deepEqual(foundWhileClosed(devin), [[database], [sessions]]);
});
