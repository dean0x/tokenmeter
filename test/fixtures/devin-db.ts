// Made-up Devin databases, and a process that writes one next to a reader.
//
// As a script it takes a mode and the path of a database, which exists for all
// modes but "make":
//   make <path>     makes a database with one reply
//   hold <path>     adds rows that are only in the -wal, then keeps the database open
//   journal <path>  starts a large write with a rollback journal, then stops in it
//   vacuum <path>   deletes the first 300 rows, rewrites the file and closes
// "hold" and "journal" print "ready" and then wait to be killed, for at most 10 s.

import { chmodSync, mkdirSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const CHAT_CANARY = "CANARY-devin-chat";
const HOLD_MAX_MS = 10_000;

export interface MadeReply {
  readonly id?: unknown;
  readonly model?: unknown;
  readonly at?: unknown;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly cacheRead?: unknown;
  readonly cacheWrite?: unknown;
  readonly context?: unknown;
}

export const MADE_AT = "2026-11-05T02:41:18.568252Z";

// A field that is left out is absent from the JSON.
export function reply(made: MadeReply = {}): string {
  const given = { id: "made-1", model: "swe-test", at: MADE_AT, input: 10, output: 5, cacheRead: 3, cacheWrite: 2, ...made };
  return JSON.stringify({
    message_id: `${CHAT_CANARY}-message`,
    role: "assistant",
    content: `${CHAT_CANARY} reply text`,
    metadata: {
      request_id: given.id,
      generation_model: given.model,
      created_at: given.at,
      title: `${CHAT_CANARY} title`,
      metrics: {
        input_tokens: given.input,
        output_tokens: given.output,
        cache_read_tokens: given.cacheRead,
        cache_creation_tokens: given.cacheWrite,
        context_input_tokens: given.context,
        total_time_ms: 7,
      },
    },
  });
}

export const userMessage = (): string => JSON.stringify({ role: "user", content: `${CHAT_CANARY} question` });

const SCHEMA = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, title TEXT, model TEXT NOT NULL);
  CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL, node_id INTEGER NOT NULL, parent_node_id INTEGER,
    chat_message TEXT NOT NULL, created_at INTEGER NOT NULL, metadata TEXT,
    FOREIGN KEY (session_id) REFERENCES sessions(id), UNIQUE(session_id, node_id));
  INSERT INTO sessions VALUES ('${CHAT_CANARY}-session', '${CHAT_CANARY}-folder', '${CHAT_CANARY} title', 'adaptive');
`;

export function insertRows(db: DatabaseSync, messages: readonly (string | Uint8Array)[]): void {
  const start = Number(db.prepare("SELECT ifnull(max(node_id), 0) AS n FROM message_nodes").get()?.["n"]);
  // The SQL time is the time of the write, on another day than the time in the JSON.
  const insert = db.prepare("INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, 1700000000)");
  db.exec("BEGIN");
  messages.forEach((message, index) => insert.run(`${CHAT_CANARY}-session`, start + index + 1, message));
  db.exec("COMMIT");
}

// A closed database in WAL mode, with no -wal file. Folders and files are private.
export function makeDevinDb(path: string, messages: readonly (string | Uint8Array)[] = [], schema: string = SCHEMA): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec(schema);
    if (messages.length > 0) insertRows(db, messages);
  } finally {
    db.close();
  }
}

export function changeDevinDb(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

// The replies that "hold" adds. They are in the -wal and not in the main file.
export const WAL_IDS = ["wal-1", "wal-2"] as const;

function waitForKill(): void {
  writeSync(1, "ready\n");
  setTimeout(() => process.exit(0), HOLD_MAX_MS);
}

function run(mode: string, path: string): void {
  // The reply has the time of now, so that it is in the rolling windows.
  if (mode === "make") return makeDevinDb(path, [userMessage(), reply({ at: new Date().toISOString() })]);
  const db = new DatabaseSync(path);
  if (mode === "hold") {
    db.exec("PRAGMA wal_autocheckpoint=0");
    insertRows(db, WAL_IDS.map((id) => reply({ id })));
    waitForKill();
  } else if (mode === "journal") {
    // A small cache makes SQLite write pages to the file before the commit.
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA cache_size=1; BEGIN");
    db.exec("UPDATE message_nodes SET chat_message = replace(chat_message, 'reply', 'other')");
    waitForKill();
  } else if (mode === "vacuum") {
    db.exec("DELETE FROM message_nodes WHERE row_id <= 300; VACUUM");
    db.close();
  }
}

if (process.argv[1] === import.meta.filename) run(process.argv[2] ?? "", process.argv[3] ?? "");
