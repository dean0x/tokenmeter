// The API time of each Claude Code session, as the last statusline call gave it.
//
//   quota-sessions.json   { version, sessions: { <key>: [apiMs, at] } }
//
// A session keeps the rate limits of its last API response and repeats them on each draw,
// also hours later. Its API time goes up with each response. So the limits are new only
// when the API time went up since the last call of the same session. The file holds a hash
// of the session id, the API time and the time of the entry. Nothing else is stored.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Result, asRow, parseJson } from "./core.ts";
import { type FsDeps, type FsError, readOwnFile, writeAtomic } from "./fsafe.ts";

const VERSION = 1;
export const SESSION_USE_FILE = "quota-sessions.json";
const FILE_CAP_BYTES = 64 * 1024;
// Past this number, the entries that changed the longest time ago go out.
export const MAX_SESSIONS = 500;
const MAX_ID_CHARS = 256;
const KEY_CHARS = 16;

export interface SessionUse {
  readonly key: string;
  // Total time of the API responses of the session, in milliseconds.
  readonly apiMs: number;
}

type Entry = readonly [apiMs: number, at: number];
export type SessionUses = ReadonlyMap<string, Entry>;

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// Null when the statusline has no usable session id or API time.
export function sessionUseOf(root: Readonly<Record<string, unknown>>): SessionUse | null {
  const id = root["session_id"];
  const apiMs = asRow(root["cost"])?.["total_api_duration_ms"];
  if (typeof id !== "string" || id === "" || id.length > MAX_ID_CHARS || !isTime(apiMs)) return null;
  return { key: createHash("sha256").update(id).digest("hex").slice(0, KEY_CHARS), apiMs };
}

// A missing or damaged file gives no entries. Then each session starts again.
export function readSessionUses(dataDir: string, deps: FsDeps): SessionUses {
  const uses = new Map<string, Entry>();
  const text = readOwnFile(join(dataDir, SESSION_USE_FILE), FILE_CAP_BYTES, deps);
  const parsed = text.ok ? parseJson(text.value) : text;
  const root = parsed.ok ? asRow(parsed.value) : null;
  const sessions = root?.["version"] === VERSION ? asRow(root["sessions"]) : null;
  for (const [key, entry] of Object.entries(sessions ?? {})) {
    if (Array.isArray(entry) && isTime(entry[0]) && isTime(entry[1])) uses.set(key, [entry[0], entry[1]]);
  }
  return uses;
}

// The API time since the last call of the session. Null: no new response, or the first call
// of a session. Its limits can be old then, for example after a resume.
export function newApiMs(uses: SessionUses, use: SessionUse | null): number | null {
  const before = use === null ? undefined : uses.get(use.key);
  return use === null || before === undefined || use.apiMs <= before[0] ? null : use.apiMs - before[0];
}

export function isSavedUse(uses: SessionUses, use: SessionUse): boolean {
  return uses.get(use.key)?.[0] === use.apiMs;
}

export function writeSessionUse(
  dataDir: string, uses: SessionUses, use: SessionUse, nowMs: number, deps: FsDeps,
): Result<null, FsError> {
  const newestFirst = [...uses].filter(([key]) => key !== use.key).sort(([, a], [, b]) => b[1] - a[1]);
  const sessions = Object.fromEntries([[use.key, [use.apiMs, nowMs]], ...newestFirst.slice(0, MAX_SESSIONS - 1)]);
  return writeAtomic(join(dataDir, SESSION_USE_FILE), JSON.stringify({ version: VERSION, sessions }), deps);
}
