// The choice of the session, for `cost`: it reads the given value and names one session, or
// says why it can not.

import { join } from "node:path";
import { findKimiSessionFiles } from "./collect.ts";
import {
  SEARCH_LIMITS, indexOf, rootsOf, sessionOf,
  type CostAgent, type Index, type Match, type SearchInput, type SearchLimits, type SessionFiles, type Walk,
} from "./cost-files.ts";
import { err, ok, type Result } from "./core.ts";
import { defaultDeps, type FsDeps } from "./fsafe.ts";
import { shortIdOf, uuidOfName } from "./sessions.ts";

const SHORT_ID = /^[0-9a-f]{12}$/i;

export interface CostSession extends SessionFiles {
  readonly selectedBy: "argument";
}

export interface FindFailure {
  readonly code:
    | "usage_error" | "session_not_found" | "session_ambiguous" | "search_incomplete"
    | "log_root_unusable" | "session_unreadable" | "agent_not_supported";
  readonly selectedBy: CostSession["selectedBy"];
  // A flag or a variable set a searched log folder.
  readonly setFolder: boolean;
  // The logs of the session are compressed or archived.
  readonly compressed: boolean;
  readonly sessions: readonly never[];
}

type Ref = { readonly uuid: string } | { readonly short: string };

// One parser for a given session value: a UUID in any case, or the 12-character ID.
function parseRef(text: string, allowShort: boolean): Ref | null {
  const uuid = uuidOfName("claude", text);
  if (uuid !== null) return { uuid: uuid.toLowerCase() };
  return allowShort && SHORT_ID.test(text) ? { short: text.toLowerCase() } : null;
}

function matches(ref: Ref, agent: CostAgent, uuid: string): boolean {
  return "uuid" in ref ? uuid.toLowerCase() === ref.uuid : shortIdOf(agent, uuid) === ref.short;
}

// The sessions that the value names, one for each agent and ID.
function matchesOf(index: Index, ref: Ref): Match[] {
  const found = new Map<string, Match>();
  const add = (agent: CostAgent, uuid: string): void => {
    if (matches(ref, agent, uuid)) found.set(`${agent} ${uuid.toLowerCase()}`, { agent, uuid });
  };
  for (const lead of index.leads) add("claude", lead.uuid);
  for (const files of index.threads.values()) add("codex", files[0]?.uuid ?? "");
  return [...found.values()];
}

function kimiSearch(walk: Walk, homeDir: string, ref: Ref): "found" | "incomplete" | "absent" {
  const found = findKimiSessionFiles(
    join(homeDir, ".kimi-code", "sessions"), 0, walk.deps.nowMs() + walk.limits.walkMs, walk.deps);
  if (!found.ok) return "incomplete";
  const match = found.value.candidates.some((file) => {
    // sessions/<work folder>/session_<uuid>/agents/main/wire.jsonl
    const uuid = uuidOfName("kimi", file.path.split("/").at(-4) ?? "");
    return uuid !== null && ("uuid" in ref ? uuid.toLowerCase() === ref.uuid : shortIdOf("kimi", uuid) === ref.short);
  });
  if (match) return "found";
  return found.value.incomplete || found.value.state === "unsafe" ? "incomplete" : "absent";
}

function fail(code: FindFailure["code"], more: Partial<Omit<FindFailure, "code">> = {}): Result<never, FindFailure> {
  return err({ code, selectedBy: "argument", setFolder: false, compressed: false, sessions: [], ...more });
}

function byId(walk: Walk, input: SearchInput, ref: Ref): Result<CostSession, FindFailure> {
  const index = indexOf(walk, input);
  const found = matchesOf(index, ref);
  const [first] = found;
  if (found.length > 1) return fail("session_ambiguous");
  if (first !== undefined) {
    const session = sessionOf(walk, input, index, first);
    return session.ok ? ok({ ...session.value, selectedBy: "argument" }) : fail("session_unreadable", session.error);
  }
  if (index.unusable) return fail("log_root_unusable");
  const kimi = kimiSearch(walk, input.homeDir, ref);
  if (kimi === "found") return fail("agent_not_supported");
  const { claude, codex } = index;
  // "Not found" means deleted, so it needs a complete search.
  if (kimi === "incomplete" || claude.cut || codex.cut || claude.refused + codex.refused > 0) return fail("search_incomplete");
  const roots = rootsOf(input);
  return fail("session_not_found", { setFolder: roots.claude.set || roots.codex.set });
}

export function findCostSession(
  input: SearchInput, deps: FsDeps = defaultDeps(), limits: SearchLimits = SEARCH_LIMITS,
): Result<CostSession, FindFailure> {
  const walk: Walk = { deps, limits, heads: new Map() };
  const ref = parseRef(input.argument ?? "", true);
  return ref === null ? fail("usage_error") : byId(walk, input, ref);
}
