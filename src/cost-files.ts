// The files of one session, for `cost`. It lists the log folders and compares names, so no
// path is ever built from a given ID. It starts no process and writes nothing. The caller
// gives the environment, the folders, the flags and the clock.

import { basename, dirname, join, resolve } from "node:path";
import {
  CLAUDE_CALLS_FILE, CLAUDE_CALLS_FOLDER, SUBAGENTS_FOLDER,
  enterFolder, listFolder, makeFinder, openRoot, type Finder,
} from "./collect.ts";
import { MAX_ENTRIES_PER_FOLDER, compareText, err, ok, type Result } from "./core.ts";
import { lstatEntry, type FsDeps, type FsError } from "./fsafe.ts";
import type { CreateZstd, PackedError } from "./packed-lines.ts";
import { shortIdOf, uuidOfName } from "./sessions.ts";
import { isCodexHeadCut, readClaudeHead, readCodexHead, readPackedCodexHead, type CodexHead } from "./sources.ts";
import { DAY_MS } from "./store.ts";

export const SEARCH_LIMITS = {
  // Names in one folder.
  names: MAX_ENTRIES_PER_FOLDER,
  projects: 5_000,
  codexNames: 20_000,
  subagentFiles: 5_000,
  childFiles: 5_000,
  // The first rows of possible children that are read at one time.
  childReads: 8,
  childMs: 1_000,
  // The walk of the folders of one agent.
  walkMs: 10_000,
  // The search for the newest session of the current folder.
  folderReads: 300,
  folderMs: 1_000,
  // The newest Claude sessions whose subagent logs count as their writes.
  subagentLeads: 5,
  listRows: 10,
} as const;
export type SearchLimits = Readonly<Record<keyof typeof SEARCH_LIMITS, number>>;

const JSONL = ".jsonl";
const ZSTD_SUFFIX = ".zst";
// The most parents that a child is followed up.
const CHAIN_STEPS = 32;
const ROLLOUT = /^(rollout-.*?)\.jsonl(\.zst)?$/s;
const ROLLOUT_DAY = /^rollout-(\d{4})-(\d{2})-(\d{2})T/;
const DAY_FOLDERS = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];

export type CostAgent = "claude" | "codex";

export interface SearchInput {
  // The given value, or null.
  readonly argument: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  // Null: the shell stands in a folder that is gone.
  readonly cwd: string | null;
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
  readonly compressed: boolean;
  // The first row of a Codex file, or null.
  readonly head: CodexHead | null;
}

// What the finder itself could not give. A file in `files` is for the reader to judge.
export interface CostReason {
  readonly code: "unreadable_file" | "search_limit" | "compressed_log";
  readonly count: number | null;
}

export interface SessionFiles {
  readonly agent: CostAgent;
  readonly id: string;
  readonly folder: string | null;
  // The short ID of the main session, when this one is a child of it.
  readonly root: string | null;
  // Lead files first, then the compact requests, then the subagents or children.
  readonly files: readonly SessionLog[];
  readonly reasons: readonly CostReason[];
  // The two causes of search_limit, which the text names apart.
  readonly archiveNotSearched: boolean;
  readonly searchCut: boolean;
}

export interface Match {
  readonly agent: CostAgent;
  // As the file name has it.
  readonly uuid: string;
}

// The logs of the session exist, but none of its lead files can be read.
export interface Unreadable {
  // They are compressed, and this Node can not read such a file.
  readonly compressed: boolean;
}

// What a walk refused and whether a limit cut it.
interface Faults {
  refused: number;
  cut: boolean;
}

// What the first row of a Codex file gave.
interface FirstRow {
  readonly head: CodexHead | null;
  // The row did not end inside the read limit, so a null head says nothing about it.
  readonly cut: boolean;
}

type FirstRead = Result<FirstRow, FsError | PackedError>;

export interface Walk {
  readonly deps: FsDeps;
  readonly limits: SearchLimits;
  // Null: a Node that can not read a compressed file.
  readonly zstd: CreateZstd | null;
  readonly heads: Map<string, Promise<FirstRead>>;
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
  readonly compressed: boolean;
}

interface Root {
  readonly path: string;
  // A flag or a variable gave it.
  readonly set: boolean;
}

export interface Index {
  readonly leads: readonly ClaudeLead[];
  // Keyed by the thread ID in lower case.
  readonly threads: ReadonlyMap<string, readonly CodexFile[]>;
  readonly claude: Faults;
  readonly codex: Faults;
  // A root that is not an absolute path to a folder.
  readonly unusable: Readonly<Record<CostAgent, boolean>>;
}

interface Files {
  readonly files: readonly SessionLog[];
  readonly faults: Faults;
  readonly compressed: number;
  // The thread above a child, as the names have it.
  readonly main: string | null;
}

type Clock = Finder["clock"];

// One deadline for the whole walk of one agent.
function clockOf({ deps, limits }: Walk): Clock {
  return { nowMs: deps.nowMs, deadlineMs: deps.nowMs() + limits.walkMs };
}

// One step of a walk, on a finder with its own counters.
function probe<T>(walk: Walk, clock: Clock, faults: Faults, maxEntries: number, run: (finder: Finder) => T): T {
  const finder = makeFinder(0, maxEntries, walk.limits.names, clock, false, walk.deps.uid);
  const value = run(finder);
  faults.refused += finder.skippedLinks + (finder.cappedFolders === 0 && finder.unavailable.size > 0 ? 1 : 0);
  faults.cut ||= finder.cappedFolders > 0 || finder.halted.size > 0;
  return value;
}

export type Stat = Pick<SessionLog, "size" | "mtimeMs" | "dev" | "ino">;

// Null: gone, a folder, or refused. A link or an entry that cannot be checked is refused.
export function statLog(path: string, faults: Faults): Stat | null {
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
  return { path, uuid: uuid.toLowerCase(), role, kind, compressed: path.endsWith(ZSTD_SUFFIX), head, ...stat };
}

function walkClaude(walk: Walk, real: string, faults: Faults): ClaudeLead[] {
  const clock = clockOf(walk);
  const projects = probe(walk, clock, faults, walk.limits.projects, (finder) => listFolder(finder, "claude", real));
  const leads: ClaudeLead[] = [];
  for (const project of [...projects].sort()) {
    if (clock.nowMs() >= clock.deadlineMs) {
      faults.cut = true;
      break;
    }
    const path = join(real, project);
    probe(walk, clock, faults, walk.limits.names, (finder) => {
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
  const clock = clockOf(walk);
  let names = 0;
  const take = (folder: string, listed: readonly string[]): void => {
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
      files.push({ uuid, path: join(folder, name), day: dayOf(name), compressed: match[2] !== undefined });
      threads.set(key, files);
    }
  };
  const { real } = openRoot(root.path);
  if (real !== null) {
    probe(walk, clock, faults, walk.limits.names, (finder) => {
      let folders = [real];
      for (const pattern of DAY_FOLDERS) {
        folders = folders.flatMap((folder) => listFolder(finder, "codex", folder)
          .filter((name) => pattern.test(name)).sort().reverse()
          .map((name) => join(folder, name))
          .filter((path) => enterFolder(finder, "codex", real, path)));
      }
      for (const folder of folders) take(folder, listFolder(finder, "codex", folder));
    });
  }
  if (archive === null) return threads;
  const archived = openRoot(archive);
  if (archived.state === "unsafe") faults.refused += 1;
  const folder = archived.real;
  if (folder !== null) probe(walk, clock, faults, walk.limits.names, (finder) => take(folder, listFolder(finder, "codex", folder)));
  return threads;
}

// The order is flag, variable, home. A bad value is used as it is: it never falls back.
function rootOf(flag: string | null, variable: string | undefined, below: string, home: string): Root {
  if (flag !== null) return { path: flag, set: true };
  if (variable !== undefined && variable !== "") return { path: join(variable, below), set: true };
  return { path: home, set: false };
}

export function rootsOf(
  input: Pick<SearchInput, "env" | "homeDir" | "claudeRoot" | "codexRoot">,
): { readonly claude: Root; readonly codex: Root } {
  const { env, homeDir } = input;
  return {
    claude: rootOf(input.claudeRoot, env["CLAUDE_CONFIG_DIR"], "projects", join(homeDir, ".claude", "projects")),
    codex: rootOf(input.codexRoot, env["CODEX_HOME"], "sessions", join(homeDir, ".codex", "sessions")),
  };
}

export function indexOf(walk: Walk, input: SearchInput): Index {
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
    unusable: { claude: claudeRoot.state === "unsafe", codex: codexState === "unsafe" },
  };
}

export function claudeFiles(walk: Walk, leads: readonly ClaudeLead[]): Files {
  const faults: Faults = { refused: 0, cut: false };
  const main: SessionLog[] = [];
  const compacts: SessionLog[] = [];
  const clock = clockOf(walk);
  const subagents: SessionLog[] = [];
  for (const lead of leads) {
    const stat = statLog(lead.path, faults);
    if (stat !== null) main.push(logOf(lead.path, lead.uuid, stat, "lead"));
    // The folder of the session is beside its lead file, with the listed name.
    const session = lead.path.slice(0, -JSONL.length);
    const root = dirname(dirname(lead.path));
    probe(walk, clock, faults, walk.limits.names, (finder) => {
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
  return { files: main.length === 0 ? [] : [...main, ...compacts, ...subagents], faults, compressed: 0, main: null };
}

// False: a compressed file on a Node with no zstd. It is not opened.
export function canRead(walk: Walk, file: { readonly compressed: boolean }): boolean {
  return !file.compressed || walk.zstd !== null;
}

async function firstRowOf(walk: Walk, path: string, compressed: boolean, stat: Stat): Promise<FirstRead> {
  if (compressed) return readPackedCodexHead(path, stat, walk.deps, walk.zstd);
  const head = readCodexHead(path, stat, walk.deps);
  if (!head.ok) return head;
  if (head.value !== null) return ok({ head: head.value, cut: false });
  const cut = isCodexHeadCut(path, stat, walk.deps);
  return cut.ok ? ok({ head: null, cut: cut.value }) : cut;
}

// The first row of a Codex file. Each file is read one time.
export function headOf(walk: Walk, file: { readonly path: string; readonly compressed: boolean }, stat: Stat): Promise<FirstRead> {
  const known = walk.heads.get(file.path) ?? firstRowOf(walk, file.path, file.compressed, stat);
  walk.heads.set(file.path, known);
  return known;
}

// The name of a rollout: its plain file and its compressed copy have the same one.
const rolloutName = (file: CodexFile): string => basename(file.path, ZSTD_SUFFIX);

// The rollouts of one thread, each with its copies: the plain file first.
export function copiesOf(files: readonly CodexFile[]): CodexFile[][] {
  const byName = new Map<string, CodexFile[]>();
  for (const file of files) {
    const name = rolloutName(file);
    byName.set(name, [...(byName.get(name) ?? []), file]);
  }
  return [...byName.values()].map((copies) => copies.sort((a, b) => Number(a.compressed) - Number(b.compressed)));
}

interface Copy {
  readonly file: CodexFile;
  readonly stat: Stat;
  readonly first: FirstRead;
}

// The one copy of a rollout to count: two copies would count the old events two times. A copy
// that gives no first row counts as refused when the next one gives it, so that one does not
// stand for it with no sign. If no copy gives one, each copy that is left out counts as refused:
// it can hold the use. A first row that is only too long is no such case. Null: no copy is there to read.
// The walk named each file, so a rollout that is gone now counts as refused: Codex can have packed it since.
async function readCopy(walk: Walk, copies: readonly CodexFile[], faults: Faults): Promise<Copy | null> {
  const readable = copies.filter((file) => canRead(walk, file));
  const refusedStats: Faults = { refused: 0, cut: false };
  let failed: Copy | null = null;
  for (const file of readable) {
    const stat = statLog(file.path, refusedStats);
    if (stat === null) continue;
    const copy = { file, stat, first: await headOf(walk, file, stat) };
    if (headIn(copy.first) !== null) {
      faults.refused += refusedStats.refused + (failed === null ? 0 : 1);
      return copy;
    }
    if (failed === null) failed = copy;
    else if (givesNoRow(failed.first)) faults.refused += 1;
  }
  const gone = failed === null && readable.length > 0 && refusedStats.refused === 0;
  faults.refused += refusedStats.refused + (gone ? 1 : 0);
  return failed;
}

const headIn = (first: FirstRead): CodexHead | null => (first.ok ? first.value.head : null);

// The file cannot be read, or it has no first row at all. A row that passes the read limit is one.
const givesNoRow = (first: FirstRead): boolean => !first.ok || (first.value.head === null && !first.value.cut);

// The use can be in a compressed copy that this Node cannot read, because the copy to count gives nothing.
const hidesPacked = (walk: Walk, copies: readonly CodexFile[], copy: Copy | null): boolean =>
  (copy === null || givesNoRow(copy.first)) && copies.some((file) => !canRead(walk, file));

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

async function codexChildren(
  walk: Walk, index: Index, root: string, firstDay: number | null, faults: Faults,
): Promise<Omit<Files, "main">> {
  const candidates: { readonly name: string; readonly copies: readonly CodexFile[] }[] = [];
  let compressed = 0;
  for (const [uuid, files] of index.threads) {
    if (uuid === root) continue;
    // A child cannot start before its root. One day of slack covers local time.
    const late = files.filter((file) => firstDay === null || file.day === null || file.day >= firstDay - 1);
    for (const copies of copiesOf(late)) {
      if (copies.some((file) => canRead(walk, file))) candidates.push({ name: rolloutName(copies[0]!), copies });
      else compressed += 1;
    }
  }
  // The oldest first: most children start soon after their root, so a cut loses the newest files.
  candidates.sort((a, b) => compareText(a.name, b.name));
  const read: (Copy | null)[] = [];
  const deadline = walk.deps.nowMs() + walk.limits.childMs;
  let next = 0;
  // A few of these run at one time. Each result has the place of its file, so their order does not count.
  const work = async (): Promise<void> => {
    // Each turn takes one candidate.
    while (next < candidates.length) {
      if (next >= walk.limits.childFiles || walk.deps.nowMs() >= deadline) {
        faults.cut = true;
        return;
      }
      const at = next;
      next += 1;
      const { copies } = candidates[at]!;
      const copy = await readCopy(walk, copies, faults);
      if (hidesPacked(walk, copies, copy)) compressed += 1;
      read[at] = copy;
    }
  };
  await Promise.all(Array.from({ length: walk.limits.childReads }, work));
  const children = read.flatMap((copy): Child[] =>
    (copy ? [{ file: copy.file, stat: copy.stat, head: headIn(copy.first) }] : []));
  const members = membersOf(root, children);
  const files: SessionLog[] = [];
  for (const { file, stat, head } of children) {
    if (members.has(file.uuid.toLowerCase())) files.push(logOf(file.path, file.uuid, stat, "subagent", head));
    // A file with no readable first row could be a child.
    else if (head === null) faults.refused += 1;
  }
  return { files, faults, compressed };
}

// The thread that the first row of a file puts above its own thread, or null.
function parentOf(uuid: string, head: CodexHead | null): string | null {
  return [head?.sessionId, head?.parentThreadId].find((id) => typeof id === "string" && id.toLowerCase() !== uuid) ?? null;
}

// The first readable first row of a thread.
async function threadHead(walk: Walk, index: Index, thread: string): Promise<CodexHead | null> {
  for (const copies of copiesOf(index.threads.get(thread) ?? [])) {
    const copy = await readCopy(walk, copies, { refused: 0, cut: false });
    const head = copy === null ? null : headIn(copy.first);
    if (head !== null) return head;
  }
  return null;
}

// The main thread of a child, as high as the first rows name it. Null for a main thread.
export async function mainOf(walk: Walk, index: Index, thread: string): Promise<string | null> {
  const seen = new Set([thread]);
  let main: string | null = null;
  let current = thread;
  for (let step = 0; step < CHAIN_STEPS; step += 1) {
    const above = parentOf(current, await threadHead(walk, index, current));
    if (above === null || seen.has(above.toLowerCase())) break;
    main = above;
    current = above.toLowerCase();
    seen.add(current);
  }
  // As the file name has it, when the log is there: the short ID uses that form.
  return main === null ? null : index.threads.get(current)?.[0]?.uuid ?? main;
}

async function codexFiles(walk: Walk, index: Index, thread: string): Promise<Files> {
  const faults: Faults = { refused: 0, cut: false };
  const own = index.threads.get(thread) ?? [];
  const main: SessionLog[] = [];
  let compressed = 0;
  for (const copies of copiesOf(own)) {
    const copy = await readCopy(walk, copies, faults);
    if (hidesPacked(walk, copies, copy)) compressed += 1;
    if (copy !== null) main.push(logOf(copy.file.path, copy.file.uuid, copy.stat, "lead", headIn(copy.first)));
  }
  if (main.length === 0) return { files: [], faults, compressed, main: null };
  // A child shows only its own thread.
  const above = await mainOf(walk, index, thread);
  if (above !== null) return { files: main, faults, compressed, main: above };
  const days = own.map((file) => file.day);
  const firstDay = days.every((day) => day !== null) ? Math.min(...days) : null;
  const children = await codexChildren(walk, index, thread, firstDay, faults);
  return { files: [...main, ...children.files], faults, compressed: compressed + children.compressed, main: null };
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

export async function sessionOf(
  walk: Walk, input: SearchInput, index: Index, match: Match,
): Promise<Result<SessionFiles, Unreadable>> {
  const { agent, uuid } = match;
  const key = uuid.toLowerCase();
  const { files, faults, compressed, main } = agent === "claude"
    ? claudeFiles(walk, index.leads.filter((lead) => lead.uuid.toLowerCase() === key))
    : await codexFiles(walk, index, key);
  const lead = files.filter((file) => file.role === "lead" && file.kind === "log");
  let folder: string | null = null;
  if (agent === "claude") {
    const label = claudeFolder(walk, lead);
    if (!label.ok) return err({ compressed: false });
    folder = label.value;
  } else {
    const heads = await Promise.all(lead.map((file) => headOf(walk, file, file)));
    if (!heads.some((head) => head.ok)) return err({ compressed: lead.length === 0 && compressed > 0 });
    folder = lead.find((file) => file.head !== null)?.head?.folder ?? null;
  }
  const archiveNotSearched = agent === "codex" && input.codexRoot !== null;
  // A cut walk of its own agent can have missed files of this session. A refused entry gives a sign for Codex only:
  // for Claude Code it is most often the project folder of other work.
  const all: Faults = {
    refused: faults.refused + (agent === "codex" ? index.codex.refused : 0),
    cut: faults.cut || index[agent].cut,
  };
  return ok({
    agent,
    id: shortIdOf(agent, uuid),
    folder,
    root: main === null ? null : shortIdOf(agent, main),
    files,
    reasons: reasonsOf(all, compressed, archiveNotSearched),
    archiveNotSearched,
    searchCut: all.cut,
  });
}
