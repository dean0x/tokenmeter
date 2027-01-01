// Devin's folder store: <root>/sessions/<id>/log.jsonl, one line for each change of a
// session. This module finds the logs and reads them. It opens no other file of a
// session. The text of a line is dropped at once: only the checked fields of a
// reply leave this module.

import { join } from "node:path";
import { DEVIN_LOG_CAP_BYTES, type Result, asRow, ok } from "./core.ts";
import { type DevinRefused, type DevinReply, devinFileTime, devinRefused, devinReplyOf } from "./devin-store.ts";
import { type FsDeps, type FsError, isOwnSharedFile, listDir, lstatEntry, openOwnedRoot, ownedFolderEntry } from "./fsafe.ts";
import { parseRow, readLines } from "./lines.ts";

const LOG_FILE = "log.jsonl";

export interface DevinLog {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface DevinListing {
  // "unsafe" and "unreadable": no log of this store was listed.
  readonly state: "listed" | "missing" | "unsafe" | "unreadable";
  readonly logs: readonly DevinLog[];
  // Session folders and links that are refused. Their use has no known time.
  readonly refusedFolders: number;
  // The file time of each refused log.
  readonly refusedLogs: readonly number[];
  // True when the folder has more entries than the listing takes.
  readonly capped: boolean;
}

const noLogs = (state: DevinListing["state"]): DevinListing =>
  ({ state, logs: [], refusedFolders: 0, refusedLogs: [], capped: false });

// Devin writes a log for all to read. It must be a regular file of this user with
// one name, that no one else can write.
export function listDevinLogs(sessions: string, cap: number, uid: number): DevinListing {
  const root = openOwnedRoot(sessions, uid);
  if (root.real === null) return noLogs(root.state === "missing" ? "missing" : "unsafe");
  const listing = listDir(root.real, cap);
  if (!listing.ok) return noLogs("unreadable");
  const logs: DevinLog[] = [];
  const refusedLogs: number[] = [];
  let refusedFolders = 0;
  for (const name of listing.value.names) {
    const session = join(root.real, name);
    const entry = ownedFolderEntry(session, uid);
    if (entry === "link" || entry === "refused") refusedFolders += 1;
    if (entry !== "entered") continue;
    const path = join(session, LOG_FILE);
    const info = lstatEntry(path);
    if (!info.ok) {
      if (info.error.code !== "not_found") refusedFolders += 1;
      continue;
    }
    const stats = info.value;
    const { dev, ino, size } = stats;
    const mtimeMs = devinFileTime(stats.mtimeMs);
    if (stats.isSymbolicLink()) refusedFolders += 1;
    else if (!isOwnSharedFile(stats, uid) || stats.nlink !== 1 || size > DEVIN_LOG_CAP_BYTES) refusedLogs.push(mtimeMs);
    else logs.push({ path, dev, ino, size, mtimeMs });
  }
  return { state: "listed", logs, refusedFolders, refusedLogs, capped: listing.value.capped };
}

export interface DevinLogRead {
  // `row` is the byte offset at which the line starts.
  readonly replies: readonly DevinReply[];
  readonly refused: readonly DevinRefused[];
  // The end of the last complete line that was read, and the file size at the open.
  readonly end: number;
  readonly size: number;
  // The time ended before the end of the file.
  readonly stopped: boolean;
}

export interface DevinLogOptions {
  readonly offset: number;
  readonly stopAtMs: number;
  // The longest line that is read.
  readonly lineCap: number;
}

const typeOf = (value: unknown): string | null => {
  if (value === undefined) return null;
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
};

const METRICS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "context_input_tokens"] as const;

// The reply of one line, or null for a line of another kind or role. Its message
// has the form of a row of the database, so one function checks both.
function lineOf(row: number, text: string, nowMs: number): { readonly reply: DevinReply | DevinRefused; readonly node: unknown } | null {
  const parsed = parseRow(text);
  if (!parsed.ok) return { reply: devinRefused(row, parsed.error), node: undefined };
  if (parsed.value["kind"] !== "node") return null;
  const node = asRow(parsed.value["node"]);
  const message = asRow(node?.["message"]);
  const metadata = asRow(message?.["metadata"]);
  const metrics = asRow(metadata?.["metrics"]);
  const values = [
    message?.["role"], metadata?.["request_id"], metadata?.["generation_model"], metadata?.["created_at"],
    ...METRICS.map((name) => metrics?.[name]),
  ].map((value) => value ?? null);
  const reply = devinReplyOf(row, typeOf(message?.["metadata"]), typeOf(metadata?.["metrics"]), values, nowMs);
  return reply === null ? null : { reply, node: node?.["id"] };
}

// True for a reply that still waits for its ID, its time or its counts.
const waits = ({ key, atMs, counts }: DevinReply): boolean => key === null || atMs === null || counts === null;

// Reads the complete lines from an offset. An update writes a node again, so a
// reply that waits is left out when a line of the same node has what it lacks.
export function readDevinLog(log: DevinLog, options: DevinLogOptions, deps: FsDeps): Result<DevinLogRead, FsError> {
  const { offset, stopAtMs, lineCap } = options;
  const nowMs = deps.nowMs();
  const replies: { readonly reply: DevinReply; readonly node: unknown }[] = [];
  const refused: DevinRefused[] = [];
  const complete = new Set<unknown>();
  const scanned = readLines(log.path, {
    offset, stopAtMs, lineCap, strict: true, strictFileCapBytes: DEVIN_LOG_CAP_BYTES, sharedRead: true,
    identity: { dev: log.dev, ino: log.ino },
  }, (text, raw, end) => {
    const line = lineOf(end - raw.length - 1, text, nowMs);
    if (line === null) return;
    const { reply, node } = line;
    if ("fault" in reply) {
      refused.push(reply);
      return;
    }
    replies.push({ reply, node });
    // Only a node with an ID of its own stands for another line of that node.
    if ((typeof node === "number" || typeof node === "string") && !waits(reply)) complete.add(node);
  }, deps);
  if (!scanned.ok) return scanned;
  const { offset: end, size, stopped, skippedLong } = scanned.value;
  // A line over the limit is not held, so it has no time of its own.
  if (skippedLong > 0) refused.push(devinRefused(offset, "too_large"));
  return ok({
    replies: replies.filter(({ reply, node }) => !(waits(reply) && complete.has(node))).map(({ reply }) => reply),
    refused, end, size, stopped,
  });
}
