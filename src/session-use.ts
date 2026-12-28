// What each Claude Code session sent on its last statusline call.
//
//   quota-sessions.json   { version, sessions: { <key>: [apiMs, at, seenAt, fiveHour, week] } }
//
// A session keeps the rate limits of its last API response and repeats them on each draw,
// also hours later. Its API time goes up with each response. So a percent is new when the
// API time went up since the last call of the same session, and a repeat when both stayed.
// The file holds a hash of the session id, the API time, the time of the last change, the
// time of the last call and the two percents. Nothing else is stored.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Result, asRow, parseJson } from "./core.ts";
import { type FsDeps, type FsError, readOwnFile, writeAtomic } from "./fsafe.ts";
import type { QuotaWindow } from "./sources.ts";

const VERSION = 1;
export const SESSION_USE_FILE = "quota-sessions.json";
const FILE_CAP_BYTES = 64 * 1024;
// Past this number, the sessions that did not call for the longest time go out.
export const MAX_SESSIONS = 500;
const MAX_ID_CHARS = 256;
const KEY_CHARS = 16;
// The entry of a session in a second terminal, with a lower API time than the first one.
const LOWER = ".2";
// A call with no change moves `seenAt` when it is this much later.
const SEEN_STEP_MS = 60_000;

export interface SessionUse {
  readonly key: string;
  // Total time of the API responses of the session, in milliseconds.
  readonly apiMs: number;
}

export type Percents = { readonly [W in QuotaWindow]: number | null };

interface Entry extends Percents {
  readonly apiMs: number;
  // The first call with this API time and these percents.
  readonly at: number;
  // A call that had them, at most SEEN_STEP_MS before the last one.
  readonly seenAt: number;
}

export type SessionUses = ReadonlyMap<string, Entry>;

// What a percent of a statusline is worth.
//   new      a response came after an earlier call. The percent is from `since` or later.
//   repeat   the session showed it before, first at `since`
//   doubt    no API time, the first call of a session (it can be a resume), an API time below
//            each one that the session has, or another percent at the same API time
export interface Reading {
  readonly kind: "new" | "repeat" | "doubt";
  readonly since: number;
}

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
    const [apiMs, at, seenAt, fiveHour, week] = entry;
    if (!isTime(apiMs) || !isTime(at) || !isTime(seenAt)) continue;
    uses.set(key, { apiMs, at, seenAt, five_hour: isTime(fiveHour) ? fiveHour : null, week: isTime(week) ? week : null });
  }
  return uses;
}

// A session can be open in two terminals, and each one can count its own API time. A call
// belongs to the highest entry that is not above it. Undefined: a first call, or the API
// time went down.
function entryKeyOf(uses: SessionUses, { key, apiMs }: SessionUse): string | undefined {
  return [key, key + LOWER].find((own) => (uses.get(own)?.apiMs ?? Infinity) <= apiMs);
}

export function readingOf(
  uses: SessionUses, use: SessionUse | null, window: QuotaWindow, percent: number | null, nowMs: number,
): Reading {
  const before = use === null ? undefined : uses.get(entryKeyOf(uses, use) ?? "");
  if (use === null || before === undefined) return { kind: "doubt", since: nowMs };
  if (use.apiMs > before.apiMs) {
    // The response can have ended long before this call, but not before the earlier one. A
    // long one can have started before that. The percents of one session come in order.
    const started = Math.min(before.seenAt, nowMs - (use.apiMs - before.apiMs));
    return { kind: "new", since: Math.min(nowMs, Math.max(started, before.at)) };
  }
  return before[window] === percent ? { kind: "repeat", since: before.at } : { kind: "doubt", since: nowMs };
}

export function withUse(uses: SessionUses, use: SessionUse, percents: Percents, nowMs: number): SessionUses {
  const { key, apiMs } = use;
  const own = entryKeyOf(uses, use) ?? (uses.has(key) ? key + LOWER : key);
  const last = uses.get(own);
  const before = last?.apiMs === apiMs ? last : undefined;
  // A window that ended has no percent. The other window is still a repeat.
  const kept: Percents = { five_hour: percents.five_hour ?? before?.five_hour ?? null, week: percents.week ?? before?.week ?? null };
  const same = before !== undefined && before.five_hour === kept.five_hour && before.week === kept.week;
  if (same && nowMs >= before.seenAt && nowMs - before.seenAt < SEEN_STEP_MS) return uses;
  const next = new Map([...uses, [own, { apiMs, at: same ? before.at : nowMs, seenAt: nowMs, ...kept }]]);
  // When the highest API time goes up, it can come from either terminal. So the lower entry goes out.
  if (own === key && before === undefined) next.delete(key + LOWER);
  return next;
}

export function writeSessionUses(dataDir: string, uses: SessionUses, deps: FsDeps): Result<null, FsError> {
  const newest = [...uses].sort(([, a], [, b]) => b.seenAt - a.seenAt).slice(0, MAX_SESSIONS);
  const sessions = Object.fromEntries(newest.map(([key, e]) => [key, [e.apiMs, e.at, e.seenAt, e.five_hour, e.week]]));
  return writeAtomic(join(dataDir, SESSION_USE_FILE), JSON.stringify({ version: VERSION, sessions }), deps);
}
