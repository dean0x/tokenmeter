// The choice of the session, for `cost`: a given ID, else the ID in a variable of the agent,
// else the newest session of the current folder. With a doubt it names no session.

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { findKimiSessionFiles } from "./collect.ts";
import {
  SEARCH_LIMITS, canRead, claudeFiles, copiesOf, headOf, indexOf, mainOf, rootsOf, sessionOf, statLog,
  type CostAgent, type Index, type Match, type SearchInput, type SearchLimits, type SessionFiles, type Stat, type Walk,
} from "./cost-files.ts";
import { err, folderKey, ok, type Result } from "./core.ts";
import { attemptFs, defaultDeps, lstatEntry, type FsDeps } from "./fsafe.ts";
import { ZSTD, type CreateZstd } from "./packed-lines.ts";
import { LIVE_WINDOW_MS, shortIdOf, uuidOfName } from "./sessions.ts";
import { readClaudeHead, type LogHead } from "./sources.ts";

const SHORT_ID = /^[0-9a-f]{12}$/i;
// The first variable with a value counts. An empty one is not set.
const VARIABLES = {
  claude: ["CLAUDE_CODE_SESSION_ID"],
  codex: ["CODEX_SESSION_ID", "CODEX_THREAD_ID"],
} as const satisfies Readonly<Record<CostAgent, readonly string[]>>;

// All the environment variables that the search reads.
export const SEARCH_VARIABLES = [...VARIABLES.claude, ...VARIABLES.codex, "CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;

export interface ListedSession {
  readonly id: string;
  readonly agent: CostAgent;
  readonly folder: string | null;
  readonly last_write_at: number | null;
}

export type OtherSession = Pick<ListedSession, "id" | "agent" | "last_write_at">;

export interface CostSession extends SessionFiles {
  readonly selectedBy: "argument" | "environment" | "folder";
  // Another session of this folder: an active one, or with `idle` the newest one.
  readonly otherSession: OtherSession | null;
  // The session of the variable had no write in the live window.
  readonly idle: boolean;
}

export interface FindFailure {
  readonly code:
    | "usage_error" | "session_not_found" | "session_ambiguous" | "search_incomplete"
    | "log_root_unusable" | "session_unreadable" | "agent_not_supported";
  readonly selectedBy: CostSession["selectedBy"];
  // A flag or a variable set a searched log folder.
  readonly setFolder: boolean;
  // The logs of the session are compressed, and this Node can not read them.
  readonly compressed: boolean;
  // The last sessions, for the person to choose one.
  readonly sessions: readonly ListedSession[];
}

type Chosen = Result<CostSession, FindFailure>;
type Ref = { readonly uuid: string } | { readonly short: string };

// One session of one agent in the folders.
interface Entry extends Match {
  writtenAt: number;
  // A plain file stands before its compressed copy. A null stat: the log is refused,
  // or this Node can not read it, so only its path counts.
  readonly logs: { readonly path: string; readonly compressed: boolean; readonly stat: Stat | null }[];
}

interface Folder {
  readonly walk: Walk;
  readonly input: SearchInput;
  readonly index: Index;
  // Newest write first.
  readonly entries: readonly Entry[];
  // A Codex log that the walk named is gone: Codex can have packed it since, and it can be the newest.
  readonly gone: boolean;
  // The current folder as given and as its real path, and the project folder names of both.
  // Empty with no current folder.
  readonly cwds: ReadonlySet<string>;
  readonly projects: ReadonlySet<string>;
}

// One parser for a given session value: a UUID in any case, or the 12-character ID.
function parseRef(text: string, allowShort: boolean): Ref | null {
  const uuid = uuidOfName("claude", text);
  if (uuid !== null) return { uuid: uuid.toLowerCase() };
  return allowShort && SHORT_ID.test(text) ? { short: text.toLowerCase() } : null;
}

function matches(ref: Ref, agent: CostAgent | "kimi", uuid: string): boolean {
  return "uuid" in ref ? uuid.toLowerCase() === ref.uuid : shortIdOf(agent, uuid) === ref.short;
}

const keyOf = ({ agent, uuid }: Match): string => `${agent} ${uuid.toLowerCase()}`;

// The sessions that the value names, one for each agent and ID.
function matchesOf(index: Index, ref: Ref): Match[] {
  const found = new Map<string, Match>();
  const add = (agent: CostAgent, uuid: string): void => {
    if (matches(ref, agent, uuid)) found.set(keyOf({ agent, uuid }), { agent, uuid });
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
    return uuid !== null && matches(ref, "kimi", uuid);
  });
  if (match) return "found";
  return found.value.incomplete || found.value.state === "unsafe" ? "incomplete" : "absent";
}

function fail(code: FindFailure["code"], more: Partial<Omit<FindFailure, "code">> = {}): Result<never, FindFailure> {
  return err({ code, selectedBy: "argument", setFolder: false, compressed: false, sessions: [], ...more });
}

const projectOf = (path: string): string => basename(dirname(path));
const newestWrite = (a: Entry, b: Entry): number => b.writtenAt - a.writtenAt || keyOf(a).localeCompare(keyOf(b));

function inProjects(entry: Entry, projects: ReadonlySet<string>): boolean {
  return entry.agent === "codex" || entry.logs.some((log) => projects.has(projectOf(log.path)));
}

function entriesOf(walk: Walk, index: Index, projects: ReadonlySet<string>): Pick<Folder, "entries" | "gone"> {
  const found = new Map<string, Entry>();
  let gone = false;
  // False: nothing with this path can be checked.
  const add = (match: Match, path: string, compressed: boolean): boolean => {
    const faults = { refused: 0, cut: false };
    const stat = statLog(path, faults);
    const own = stat === null ? lstatEntry(path) : null;
    if (own?.ok === false) return false;
    // A refused log is never read, but it can be the newest. A link gives its own time.
    const writtenAt = stat?.mtimeMs ?? (faults.refused > 0 && own !== null ? own.value.mtimeMs : null);
    if (writtenAt === null) return true;
    const entry = found.get(keyOf(match)) ?? { ...match, writtenAt, logs: [] };
    entry.writtenAt = Math.max(entry.writtenAt, writtenAt);
    entry.logs.push({ path, compressed, stat: canRead(walk, { compressed }) ? stat : null });
    found.set(keyOf(match), entry);
    return true;
  };
  for (const { uuid, path } of index.leads) add({ agent: "claude", uuid }, path, false);
  for (const files of index.threads.values()) {
    for (const copies of copiesOf(files)) {
      let kept = false;
      for (const file of copies) {
        if (add({ agent: "codex", uuid: files[0]?.uuid ?? file.uuid }, file.path, file.compressed)) kept = true;
      }
      gone ||= !kept;
    }
  }
  const entries = [...found.values()].sort(newestWrite);
  // A subagent can write while its lead file is idle.
  const claude = entries.filter((entry) => entry.agent === "claude");
  const near = [claude, claude.filter((entry) => inProjects(entry, projects))]
    .flatMap((list) => list.slice(0, walk.limits.subagentLeads));
  for (const entry of new Set(near)) {
    const { files } = claudeFiles(walk, index.leads.filter((lead) => lead.uuid === entry.uuid));
    entry.writtenAt = Math.max(entry.writtenAt, ...files.map((file) => file.mtimeMs));
  }
  return { entries: entries.sort(newestWrite), gone };
}

function folderOf(walk: Walk, input: SearchInput, index: Index): Folder {
  // Only the current folder is resolved, never a path from a log.
  const { cwd } = input;
  const real = cwd !== null && isAbsolute(cwd) ? attemptFs(() => realpathSync.native(cwd)) : null;
  const cwds = new Set([...(cwd === null ? [] : [cwd]), ...(real?.ok === true ? [real.value] : [])]);
  const projects = new Set([...cwds].map(folderKey));
  return { walk, input, index, cwds, projects, ...entriesOf(walk, index, projects) };
}

// The head of one log of a session. An error: no log of it can be read, or the byte limit
// cut the head, so its folder is not known.
async function headFor(
  walk: Walk, entry: Entry, projects: ReadonlySet<string> | null,
): Promise<Result<LogHead | null, "unreadable">> {
  if (entry.agent === "claude") {
    const log = entry.logs.find(({ path, stat }) => stat !== null && (projects === null || projects.has(projectOf(path))));
    if (log === undefined || log.stat === null) return err("unreadable");
    const head = readClaudeHead(log.path, log.stat, walk.deps);
    return head.ok && !head.value.cut ? ok(head.value) : err("unreadable");
  }
  // Behind a file with no first row, the next one can have it: the copy of an empty plain log.
  for (const log of entry.logs) {
    if (log.stat === null) continue;
    const first = await headOf(walk, log, log.stat);
    if (!first.ok || first.value.cut) return err("unreadable");
    if (first.value.head !== null) return ok(first.value.head);
  }
  return entry.logs.some((log) => log.stat === null) ? err("unreadable") : ok(null);
}

// With no given ID a Codex child stands for its main thread, when that one has logs.
async function mainMatch(walk: Walk, index: Index, match: Match): Promise<Match> {
  if (match.agent !== "codex") return match;
  const main = await mainOf(walk, index, match.uuid.toLowerCase());
  return main !== null && index.threads.has(main.toLowerCase()) ? { agent: "codex", uuid: main } : match;
}

interface Searched {
  readonly hit: (Match & { readonly writtenAt: number }) | null;
  // False: a limit, or a log whose folder cannot be read, stopped the search before a hit.
  readonly complete: boolean;
}

// The newest session of the current folder, down to `oldest`, that is not `skip`.
async function searchFolder(
  { walk, index, entries, cwds, projects }: Folder, oldest: number, skip: string | null,
): Promise<Searched> {
  if (cwds.size === 0) return { hit: null, complete: true };
  const deadline = walk.deps.nowMs() + walk.limits.folderMs;
  let reads = 0;
  for (const entry of entries) {
    if (entry.writtenAt < oldest) break;
    if (!inProjects(entry, projects)) continue;
    if (reads >= walk.limits.folderReads || walk.deps.nowMs() >= deadline) return { hit: null, complete: false };
    reads += 1;
    const head = await headFor(walk, entry, projects);
    if (!head.ok) return { hit: null, complete: false };
    const cwd = head.value?.cwd ?? null;
    if (cwd === null || !cwds.has(cwd)) continue;
    const match = await mainMatch(walk, index, entry);
    if (keyOf(match) !== skip) return { hit: { ...match, writtenAt: entry.writtenAt }, complete: true };
  }
  return { hit: null, complete: true };
}

async function rowOf({ walk, index, entries }: Folder, entry: Entry): Promise<ListedSession> {
  const match = await mainMatch(walk, index, entry);
  const head = await headFor(walk, entries.find((other) => keyOf(other) === keyOf(match)) ?? entry, null);
  const folder = head.ok ? head.value?.folder ?? null : null;
  return { id: shortIdOf(match.agent, match.uuid), agent: match.agent, folder, last_write_at: entry.writtenAt };
}

// The last sessions of all folders. Only these rows need a read.
async function listOf(folder: Folder): Promise<ListedSession[]> {
  const { listRows, folderReads } = folder.walk.limits;
  const rows = new Map<string, ListedSession>();
  for (const entry of folder.entries.slice(0, folderReads)) {
    if (rows.size >= listRows) break;
    const row = await rowOf(folder, entry);
    const key = `${row.agent} ${row.id}`;
    if (!rows.has(key)) rows.set(key, row);
  }
  return [...rows.values()];
}

async function otherOf(folder: Folder, session: SessionFiles, match: Match, rule: CostSession["selectedBy"]):
  Promise<Pick<CostSession, "otherSession" | "idle">> {
  const none = { otherSession: null, idle: false };
  const liveFrom = folder.walk.deps.nowMs() - LIVE_WINDOW_MS;
  const lastWrite = Math.max(...session.files.map((file) => file.mtimeMs));
  const idle = rule === "environment" && lastWrite < liveFrom;
  // "The newest one" needs a complete walk. An active one is a fact of its own.
  if (idle && (folder.gone || folder.index.claude.cut || folder.index.codex.cut)) return none;
  const { hit } = await searchFolder(folder, idle ? lastWrite : liveFrom, keyOf(match));
  if (hit === null) return none;
  return { idle, otherSession: { id: shortIdOf(hit.agent, hit.uuid), agent: hit.agent, last_write_at: hit.writtenAt } };
}

// The session of the ID in a variable, or of the folder.
async function choose(folder: Folder, match: Match, selectedBy: "environment" | "folder"): Promise<Chosen> {
  const session = await sessionOf(folder.walk, folder.input, folder.index, match);
  if (!session.ok) return fail("session_unreadable", { selectedBy, ...session.error });
  return ok({ ...session.value, selectedBy, ...await otherOf(folder, session.value, match, selectedBy) });
}

// One row after the other, so that the reads of the first rows stay few.
async function rowsOf(folder: Folder, entries: readonly Entry[]): Promise<ListedSession[]> {
  const rows: ListedSession[] = [];
  for (const entry of entries) rows.push(await rowOf(folder, entry));
  return rows;
}

async function byId(walk: Walk, input: SearchInput, ref: Ref): Promise<Chosen> {
  const index = indexOf(walk, input);
  const found = matchesOf(index, ref);
  const [first] = found;
  const listed = (): Promise<ListedSession[]> => listOf(folderOf(walk, input, index));
  if (found.length > 1) {
    const folder = folderOf(walk, input, index);
    const keys = new Set(found.map(keyOf));
    const same = folder.entries.filter((entry) => keys.has(keyOf(entry))).slice(0, walk.limits.listRows);
    return fail("session_ambiguous", { sessions: await rowsOf(folder, same) });
  }
  if (first !== undefined) {
    const session = await sessionOf(walk, input, index, first);
    if (!session.ok) return fail("session_unreadable", session.error);
    return ok({ ...session.value, selectedBy: "argument", otherSession: null, idle: false });
  }
  if (index.unusable.claude || index.unusable.codex) return fail("log_root_unusable");
  const kimi = kimiSearch(walk, input.homeDir, ref);
  if (kimi === "found") return fail("agent_not_supported");
  const { claude, codex } = index;
  // "Not found" means deleted, so it needs a complete search.
  if (kimi === "incomplete" || claude.cut || codex.cut || claude.refused + codex.refused > 0) {
    return fail("search_incomplete", { sessions: await listed() });
  }
  const roots = rootsOf(input);
  return fail("session_not_found", { setFolder: roots.claude.set || roots.codex.set });
}

interface Variable {
  readonly agent: CostAgent;
  readonly value: string;
}

function variablesOf(env: SearchInput["env"]): Variable[] {
  return (["claude", "codex"] as const).flatMap((agent) => {
    const value = VARIABLES[agent].map((name) => env[name]).find((text) => text !== undefined && text !== "");
    return value === undefined ? [] : [{ agent, value }];
  });
}

// Never goes on to the newest session of the folder.
async function byVariables(walk: Walk, input: SearchInput, variables: readonly Variable[]): Promise<Chosen> {
  const selectedBy = "environment";
  const given: Match[] = [];
  for (const { agent, value } of variables) {
    const ref = parseRef(value, false);
    if (ref === null || !("uuid" in ref)) return fail("usage_error", { selectedBy });
    given.push({ agent, uuid: ref.uuid });
  }
  const index = indexOf(walk, input);
  const folder = folderOf(walk, input, index);
  const [first] = given;
  if (first === undefined || given.length > 1) {
    const sessions: ListedSession[] = [];
    for (const match of given) {
      const entry = folder.entries.find((other) => keyOf(other) === keyOf(match));
      sessions.push(entry === undefined
        ? { id: shortIdOf(match.agent, match.uuid), agent: match.agent, folder: null, last_write_at: null }
        : await rowOf(folder, entry));
    }
    return fail("session_ambiguous", { selectedBy, sessions });
  }
  const match = matchesOf(index, { uuid: first.uuid }).find((found) => found.agent === first.agent);
  if (match !== undefined) return choose(folder, await mainMatch(walk, index, match), selectedBy);
  if (index.unusable[first.agent]) return fail("log_root_unusable", { selectedBy });
  const faults = index[first.agent];
  if (faults.cut || faults.refused > 0) return fail("search_incomplete", { selectedBy, sessions: await listOf(folder) });
  return fail("session_not_found", { selectedBy, setFolder: rootsOf(input)[first.agent].set });
}

async function byFolder(walk: Walk, input: SearchInput): Promise<Chosen> {
  const selectedBy = "folder";
  const index = indexOf(walk, input);
  if (index.unusable.claude || index.unusable.codex) return fail("log_root_unusable", { selectedBy });
  const folder = folderOf(walk, input, index);
  const { claude, codex } = index;
  const { hit, complete } = await searchFolder(folder, -Infinity, null);
  // A cut walk, or a log that is gone since, can miss a newer session.
  const incomplete = !complete || folder.gone || claude.cut || codex.cut;
  if (!incomplete && hit !== null) return choose(folder, hit, selectedBy);
  const code = incomplete || claude.refused + codex.refused > 0 ? "search_incomplete" : "session_not_found";
  return fail(code, { selectedBy, sessions: await listOf(folder) });
}

export async function findCostSession(
  input: SearchInput, deps: FsDeps = defaultDeps(), limits: SearchLimits = SEARCH_LIMITS, zstd: CreateZstd | null = ZSTD,
): Promise<Chosen> {
  const walk: Walk = { deps, limits, zstd, heads: new Map() };
  if (input.argument !== null) {
    const ref = parseRef(input.argument, true);
    return ref === null ? fail("usage_error") : byId(walk, input, ref);
  }
  const variables = variablesOf(input.env);
  return variables.length === 0 ? byFolder(walk, input) : byVariables(walk, input, variables);
}
