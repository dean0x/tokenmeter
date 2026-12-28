// The API time of each Claude Code session, as the last statusline call gave it.
//
//   quota-sessions.json   { version, sessions: { <key>: [apiMs, at, 1?] } }
//
// A session keeps the rate limits of its last API response and repeats them on each draw,
// also hours later. Its API time goes up with each response. So the limits are new when the
// API time went up since the last call of the same session, and a repeat when it stayed.
// The file holds a hash of the session id, the API time, the time of the entry and a mark
// for limits that are still in doubt. Nothing else is stored.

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

interface Entry extends Omit<SessionUse, "key"> {
  readonly at: number;
  // The limits of this response did not count yet.
  readonly inDoubt: boolean;
}

export type SessionUses = ReadonlyMap<string, Entry>;

// What the limits of a statusline are worth.
//   new      a response came since the last call of the session, at most `apiMs` ago
//   repeat   the limits were there on an earlier call
//   doubt    no API time, the first call of a session (it can be a resume), an API time
//            that went down, or limits that did not count yet
export type Reading =
  | { readonly kind: "new"; readonly apiMs: number }
  | { readonly kind: "repeat" }
  | { readonly kind: "doubt" };

export const IN_DOUBT: Reading = { kind: "doubt" };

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

// A missing or damaged file gives no entries. Then the limits of each session are in doubt
// until its next response.
export function readSessionUses(dataDir: string, deps: FsDeps): SessionUses {
  const uses = new Map<string, Entry>();
  const text = readOwnFile(join(dataDir, SESSION_USE_FILE), FILE_CAP_BYTES, deps);
  const parsed = text.ok ? parseJson(text.value) : text;
  const root = parsed.ok ? asRow(parsed.value) : null;
  const sessions = root?.["version"] === VERSION ? asRow(root["sessions"]) : null;
  for (const [key, entry] of Object.entries(sessions ?? {})) {
    if (!Array.isArray(entry)) continue;
    const [apiMs, at, mark] = entry;
    if (isTime(apiMs) && isTime(at)) uses.set(key, { apiMs, at, inDoubt: mark === 1 });
  }
  return uses;
}

export function readingOf(uses: SessionUses, use: SessionUse | null): Reading {
  const before = use === null ? undefined : uses.get(use.key);
  if (use === null || before === undefined || use.apiMs < before.apiMs) return IN_DOUBT;
  if (use.apiMs > before.apiMs) return { kind: "new", apiMs: use.apiMs - before.apiMs };
  return before.inDoubt ? IN_DOUBT : { kind: "repeat" };
}

export function withUse(uses: SessionUses, { key, apiMs }: SessionUse, inDoubt: boolean, nowMs: number): SessionUses {
  const before = uses.get(key);
  if (before !== undefined && before.apiMs === apiMs && before.inDoubt === inDoubt) return uses;
  return new Map([...uses, [key, { apiMs, at: nowMs, inDoubt }]]);
}

export function writeSessionUses(dataDir: string, uses: SessionUses, deps: FsDeps): Result<null, FsError> {
  const newest = [...uses].sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_SESSIONS);
  const sessions = Object.fromEntries(newest.map(([key, { apiMs, at, inDoubt }]) => [key, inDoubt ? [apiMs, at, 1] : [apiMs, at]]));
  return writeAtomic(join(dataDir, SESSION_USE_FILE), JSON.stringify({ version: VERSION, sessions }), deps);
}
