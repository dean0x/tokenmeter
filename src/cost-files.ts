// The files of one session, for `cost`. It lists the log folders and compares names, so no
// path is ever built from a given ID. It starts no process and writes nothing. The caller
// gives the environment, the folders, the flags and the clock.

import { dirname, join, resolve } from "node:path";
import {
  CLAUDE_CALLS_FILE, CLAUDE_CALLS_FOLDER, SUBAGENTS_FOLDER,
  enterFolder, findKimiSessionFiles, listFolder, makeFinder, openRoot, type Finder,
} from "./collect.ts";
import { MAX_ENTRIES_PER_FOLDER, err, ok, type Result } from "./core.ts";
import { defaultDeps, lstatEntry, type FsDeps, type FsError } from "./fsafe.ts";
import { shortIdOf, uuidOfName } from "./sessions.ts";
import { readClaudeHead, readCodexHead, type CodexHead } from "./sources.ts";
import { DAY_MS } from "./store.ts";

export const SEARCH_LIMITS = {
  // Names in one folder.
  names: MAX_ENTRIES_PER_FOLDER,
  projects: 5_000,
  codexNames: 20_000,
  subagentFiles: 5_000,
  childFiles: 5_000,
  childMs: 1_000,
  // One listing of all folders of one agent.
  walkMs: 10_000,
} as const;
export type SearchLimits = Readonly<Record<keyof typeof SEARCH_LIMITS, number>>;

const JSONL = ".jsonl";
const ROLLOUT = /^(rollout-.*?)\.jsonl(\.zst)?$/s;
const ROLLOUT_DAY = /^rollout-(\d{4})-(\d{2})-(\d{2})T/;
const DAY_FOLDERS = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];
const SHORT_ID = /^[0-9a-f]{12}$/i;

export type CostAgent = "claude" | "codex";

export interface SearchInput {
  // The given value, or null.
  readonly argument: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly homeDir: string;
  // The --claude-root and --codex-root flags.
  readonly claudeRoot: string | null;
  readonly codexRoot: string | null;
}

// One file to count. The path and the thread ID are for the count only, never for output.
export interface SessionLog {
  readonly path: string;
  // The thread of the file in lower case. A Claude file has the ID of its session.
  readonly uuid: string;
  readonly role: "lead" | "subagent";
  readonly kind: "log" | "compact_requests";
  readonly size: number;
  readonly mtimeMs: number;
  readonly dev: number;
  readonly ino: number;
  // The first row of a Codex file, or null.
  readonly head: CodexHead | null;
}

// What the finder itself could not give. A file in `files` is for the reader to judge.
export interface CostReason {
  readonly code: "unreadable_file" | "search_limit" | "compressed_log";
  readonly count: number | null;
}

export interface CostSession {
  readonly agent: CostAgent;
  readonly id: string;
  readonly folder: string | null;
  // The short ID of the main session, when this one is a child of it.
  readonly root: string | null;
  readonly selectedBy: "argument";
  // Lead files first, then the compact requests, then the subagents or children.
  readonly files: readonly SessionLog[];
  readonly reasons: readonly CostReason[];
  // The two causes of search_limit, which the text names apart.
  readonly archiveNotSearched: boolean;
  readonly searchCut: boolean;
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

// What a walk refused and whether a limit cut it.
interface Faults {
  refused: number;
  cut: boolean;
}

interface Walk {
  readonly deps: FsDeps;
  readonly limits: SearchLimits;
  readonly heads: Map<string, Result<CodexHead | null, FsError>>;
}

interface ClaudeLead {
  // As the name has it, for the short ID.
  readonly uuid: string;
  readonly path: string;
}

interface CodexFile {
  readonly uuid: string;
  readonly path: string;
  // The day of the name, in days since 1970.
  readonly day: number | null;
  // Compressed or archived: this version does not read it.
  readonly packed: boolean;
}

interface Root {
  readonly path: string;
  // A flag or a variable gave it.
  readonly set: boolean;
}

interface Index {
  readonly leads: readonly ClaudeLead[];
  // Keyed by the thread ID in lower case.
  readonly threads: ReadonlyMap<string, readonly CodexFile[]>;
  readonly claude: Faults;
  readonly codex: Faults;
  readonly unusable: boolean;
}

interface Files {
  readonly files: readonly SessionLog[];
  readonly faults: Faults;
  readonly compressed: number;
}

// One walk of the present finder, with its own counters.
function probe<T>(walk: Walk, faults: Faults, maxEntries: number, run: (finder: Finder) => T): T {
  const clock = { nowMs: walk.deps.nowMs, deadlineMs: walk.deps.nowMs() + walk.limits.walkMs };
  const finder = makeFinder(0, maxEntries, walk.limits.names, clock, false, walk.deps.uid);
  const value = run(finder);
  faults.refused += finder.skippedLinks + (finder.cappedFolders === 0 && finder.unavailable.size > 0 ? 1 : 0);
  faults.cut ||= finder.cappedFolders > 0 || finder.halted.size > 0;
  return value;
}

type Stat = Pick<SessionLog, "size" | "mtimeMs" | "dev" | "ino">;

// Null: gone, a folder, or refused. A link or an entry that cannot be checked is refused.
function statLog(path: string, faults: Faults): Stat | null {
  const info = lstatEntry(path);
  if (!info.ok) {
    if (info.error.code !== "not_found") faults.refused += 1;
    return null;
  }
  if (info.value.isDirectory()) return null;
  if (!info.value.isFile()) {
    faults.refused += 1;
    return null;
  }
  const { size, mtimeMs, dev, ino } = info.value;
  return { size, mtimeMs, dev, ino };
}

function logOf(
  path: string, uuid: string, stat: Stat, role: SessionLog["role"], head: CodexHead | null = null,
  kind: SessionLog["kind"] = "log",
): SessionLog {
  return { path, uuid: uuid.toLowerCase(), role, kind, head, ...stat };
}

function walkClaude(walk: Walk, real: string, faults: Faults): ClaudeLead[] {
  const projects = probe(walk, faults, walk.limits.projects, (finder) => listFolder(finder, "claude", real));
  const leads: ClaudeLead[] = [];
  for (const project of [...projects].sort()) {
    const path = join(real, project);
    probe(walk, faults, walk.limits.names, (finder) => {
      if (!enterFolder(finder, "claude", real, path)) return;
      for (const name of listFolder(finder, "claude", path)) {
        const uuid = name.endsWith(JSONL) ? uuidOfName("claude", name.slice(0, -JSONL.length)) : null;
        if (uuid !== null) leads.push({ uuid, path: join(path, name) });
      }
    });
  }
  return leads;
}

function dayOf(name: string): number | null {
  const match = ROLLOUT_DAY.exec(name);
  return match === null ? null : Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS;
}

// The day folders, newest first, so that a cut walk misses only the oldest.
function walkCodex(walk: Walk, root: Root, archive: string | null, faults: Faults): Map<string, CodexFile[]> {
  const threads = new Map<string, CodexFile[]>();
  let names = 0;
  const take = (folder: string, listed: readonly string[], archived: boolean): void => {
    for (const name of [...listed].sort().reverse()) {
      const match = ROLLOUT.exec(name);
      const uuid = match === null ? null : uuidOfName("codex", match[1] ?? "");
      if (match === null || uuid === null) continue;
      if (names >= walk.limits.codexNames) {
        faults.cut = true;
        return;
      }
      names += 1;
      const key = uuid.toLowerCase();
      const files = threads.get(key) ?? [];
      files.push({ uuid, path: join(folder, name), day: dayOf(name), packed: archived || match[2] !== undefined });
      threads.set(key, files);
    }
  };
  const { real } = openRoot(root.path);
  if (real !== null) {
    probe(walk, faults, walk.limits.names, (finder) => {
      let folders = [real];
      for (const pattern of DAY_FOLDERS) {
        folders = folders.flatMap((folder) => listFolder(finder, "codex", folder)
          .filter((name) => pattern.test(name)).sort().reverse()
          .map((name) => join(folder, name))
          .filter((path) => enterFolder(finder, "codex", real, path)));
      }
      for (const folder of folders) take(folder, listFolder(finder, "codex", folder), false);
    });
  }
  if (archive === null) return threads;
  const archived = openRoot(archive);
  if (archived.state === "unsafe") faults.refused += 1;
  const folder = archived.real;
  if (folder !== null) probe(walk, faults, walk.limits.names, (finder) => take(folder, listFolder(finder, "codex", folder), true));
  return threads;
}

// The order is flag, variable, home. A bad value is used as it is: it never falls back.
function rootOf(flag: string | null, variable: string | undefined, below: string, home: string): Root {
  if (flag !== null) return { path: flag, set: true };
  if (variable !== undefined && variable !== "") return { path: join(variable, below), set: true };
  return { path: home, set: false };
}

function rootsOf(input: SearchInput): { readonly claude: Root; readonly codex: Root } {
  const { env, homeDir } = input;
  return {
    claude: rootOf(input.claudeRoot, env["CLAUDE_CONFIG_DIR"], "projects", join(homeDir, ".claude", "projects")),
    codex: rootOf(input.codexRoot, env["CODEX_HOME"], "sessions", join(homeDir, ".codex", "sessions")),
  };
}

function indexOf(walk: Walk, input: SearchInput): Index {
  const roots = rootsOf(input);
  const claude: Faults = { refused: 0, cut: false };
  const codex: Faults = { refused: 0, cut: false };
  const claudeRoot = openRoot(roots.claude.path);
  const codexState = openRoot(roots.codex.path).state;
  // The archive is beside the session folder. A flag names one folder only.
  const archive = input.codexRoot === null && codexState !== "unsafe"
    ? join(dirname(resolve(roots.codex.path)), "archived_sessions") : null;
  return {
    leads: claudeRoot.real === null ? [] : walkClaude(walk, claudeRoot.real, claude),
    threads: codexState === "unsafe" ? new Map() : walkCodex(walk, roots.codex, archive, codex),
    claude,
    codex,
    unusable: claudeRoot.state === "unsafe" || codexState === "unsafe",
  };
}

function claudeFiles(walk: Walk, leads: readonly ClaudeLead[]): Files {
  const faults: Faults = { refused: 0, cut: false };
  const main: SessionLog[] = [];
  const compacts: SessionLog[] = [];
  const subagents: SessionLog[] = [];
  for (const lead of leads) {
    const stat = statLog(lead.path, faults);
    if (stat !== null) main.push(logOf(lead.path, lead.uuid, stat, "lead"));
    // The folder of the session is beside its lead file, with the listed name.
    const session = lead.path.slice(0, -JSONL.length);
    const root = dirname(dirname(lead.path));
    probe(walk, faults, walk.limits.names, (finder) => {
      const folder = join(session, SUBAGENTS_FOLDER);
      if (!enterFolder(finder, "claude", root, session) || !enterFolder(finder, "claude", root, folder)) return;
      for (const name of [...listFolder(finder, "claude", folder)].sort()) {
        if (!name.endsWith(JSONL)) continue;
        if (subagents.length >= walk.limits.subagentFiles) {
          faults.cut = true;
          break;
        }
        const path = join(folder, name);
        const found = statLog(path, faults);
        if (found !== null) subagents.push(logOf(path, lead.uuid, found, "subagent"));
      }
      const calls = join(folder, CLAUDE_CALLS_FOLDER);
      if (!enterFolder(finder, "claude", root, calls)) return;
      const path = join(calls, CLAUDE_CALLS_FILE);
      const found = statLog(path, faults);
      if (found !== null) compacts.push(logOf(path, lead.uuid, found, "lead", null, "compact_requests"));
    });
  }
  return { files: main.length === 0 ? [] : [...main, ...compacts, ...subagents], faults, compressed: 0 };
}

function headOf(walk: Walk, path: string, stat: Stat): Result<CodexHead | null, FsError> {
  const known = walk.heads.get(path) ?? readCodexHead(path, stat, walk.deps);
  walk.heads.set(path, known);
  return known;
}

interface Child {
  readonly file: CodexFile;
  readonly stat: Stat;
  readonly head: CodexHead | null;
}

// A child names the root as its session, or a known member of the tree as its parent.
function membersOf(root: string, children: readonly Child[]): ReadonlySet<string> {
  const members = new Set([root]);
  // Each pass adds a member or ends the loop.
  for (let grown = true; grown; ) {
    grown = false;
    for (const { file, head } of children) {
      const uuid = file.uuid.toLowerCase();
      const parent = head?.parentThreadId?.toLowerCase();
      if (members.has(uuid) || (head?.sessionId?.toLowerCase() !== root && (parent === undefined || !members.has(parent)))) continue;
      members.add(uuid);
      grown = true;
    }
  }
  return members;
}

function codexChildren(walk: Walk, index: Index, root: string, firstDay: number | null, faults: Faults): Files {
  const children: Child[] = [];
  const deadline = walk.deps.nowMs() + walk.limits.childMs;
  let examined = 0;
  let compressed = 0;
  for (const [uuid, files] of index.threads) {
    if (uuid === root) continue;
    for (const file of files) {
      // A child cannot start before its root. One day of slack covers local time.
      if (firstDay !== null && file.day !== null && file.day < firstDay - 1) continue;
      if (file.packed) {
        compressed += 1;
        continue;
      }
      if (faults.cut || examined >= walk.limits.childFiles || walk.deps.nowMs() >= deadline) {
        faults.cut = true;
        continue;
      }
      examined += 1;
      const stat = statLog(file.path, faults);
      if (stat === null) continue;
      const head = headOf(walk, file.path, stat);
      children.push({ file, stat, head: head.ok ? head.value : null });
    }
  }
  const members = membersOf(root, children);
  const files: SessionLog[] = [];
  for (const { file, stat, head } of children) {
    if (members.has(file.uuid.toLowerCase())) files.push(logOf(file.path, file.uuid, stat, "subagent", head));
    // A file with no readable first row could be a child.
    else if (head === null) faults.refused += 1;
  }
  return { files, faults, compressed };
}

function codexFiles(walk: Walk, index: Index, thread: string): Files {
  const faults: Faults = { refused: 0, cut: false };
  const own = index.threads.get(thread) ?? [];
  const main: SessionLog[] = [];
  let compressed = 0;
  for (const file of own) {
    if (file.packed) {
      compressed += 1;
      continue;
    }
    const stat = statLog(file.path, faults);
    if (stat === null) continue;
    const head = headOf(walk, file.path, stat);
    main.push(logOf(file.path, file.uuid, stat, "lead", head.ok ? head.value : null));
  }
  if (main.length === 0) return { files: [], faults, compressed };
  const days = own.map((file) => file.day);
  const firstDay = days.every((day) => day !== null) ? Math.min(...days) : null;
  const children = codexChildren(walk, index, thread, firstDay, faults);
  return { files: [...main, ...children.files], faults, compressed: compressed + children.compressed };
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

interface Match {
  readonly agent: CostAgent;
  // As the file name has it.
  readonly uuid: string;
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

function reasonsOf(faults: Faults, compressed: number, archiveNotSearched: boolean): CostReason[] {
  const reasons: CostReason[] = [];
  if (faults.refused > 0) reasons.push({ code: "unreadable_file", count: faults.refused });
  if (faults.cut || archiveNotSearched) reasons.push({ code: "search_limit", count: null });
  if (compressed > 0) reasons.push({ code: "compressed_log", count: compressed });
  return reasons;
}

// A log that the head reader refuses cannot be counted either.
function claudeFolder(walk: Walk, lead: readonly SessionLog[]): Result<string | null, "unreadable"> {
  let readable = false;
  for (const file of lead) {
    const head = readClaudeHead(file.path, file, walk.deps);
    if (!head.ok) continue;
    if (head.value.folder !== null) return ok(head.value.folder);
    readable = true;
  }
  return readable ? ok(null) : err("unreadable");
}

function sessionOf(walk: Walk, input: SearchInput, index: Index, match: Match): Result<CostSession, FindFailure> {
  const { agent, uuid } = match;
  const key = uuid.toLowerCase();
  const { files, faults, compressed } = agent === "claude"
    ? claudeFiles(walk, index.leads.filter((lead) => lead.uuid.toLowerCase() === key))
    : codexFiles(walk, index, key);
  const lead = files.filter((file) => file.role === "lead" && file.kind === "log");
  let folder: string | null = null;
  if (agent === "claude") {
    const label = claudeFolder(walk, lead);
    if (!label.ok) return fail("session_unreadable");
    folder = label.value;
  } else {
    if (!lead.some((file) => walk.heads.get(file.path)?.ok === true)) {
      return fail("session_unreadable", { compressed: lead.length === 0 && compressed > 0 });
    }
    folder = lead.find((file) => file.head !== null)?.head?.folder ?? null;
  }
  // The walk of its own agent can have missed files of this session.
  const archiveNotSearched = agent === "codex" && input.codexRoot !== null;
  const all: Faults = { refused: faults.refused + (agent === "codex" ? index.codex.refused : 0),
    cut: faults.cut || (agent === "codex" && index.codex.cut) };
  return ok({
    agent,
    id: shortIdOf(agent, uuid),
    folder,
    root: null,
    selectedBy: "argument",
    files,
    reasons: reasonsOf(all, compressed, archiveNotSearched),
    archiveNotSearched,
    searchCut: all.cut,
  });
}

function byId(walk: Walk, input: SearchInput, ref: Ref): Result<CostSession, FindFailure> {
  const index = indexOf(walk, input);
  const found = matchesOf(index, ref);
  const [first] = found;
  if (found.length > 1) return fail("session_ambiguous");
  if (first !== undefined) return sessionOf(walk, input, index, first);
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
