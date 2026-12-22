import { posix } from "node:path";
import {
  defaultDeps, lstatEntry, readStrictText,
  REPO_CWD_MAX_BYTES, REPO_GIT_FILE_MAX_BYTES, REPO_LOOKUPS_PER_PASS, REPO_WALK_LEVELS,
  type FsDeps, type FsError, type Result,
} from "./fsafe.ts";

interface RepoEntry {
  readonly uid: number;
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface RepoFs {
  readonly lstat: (path: string) => Result<RepoEntry, FsError>;
  readonly openSmall: (path: string) => Result<string, FsError>;
}

export interface RepoLookupOptions {
  readonly home: string;
  readonly fs?: RepoFs;
  readonly deps?: FsDeps;
  readonly deadlineMs: number;
  readonly budget?: number;
  readonly knownByFolder?: ReadonlyMap<string, string>;
}

type NoRepoReason = "none" | "refused" | "skipped";

export type RepoResult =
  | { readonly reason: "found"; readonly repo: string }
  | { readonly reason: NoRepoReason; readonly repo: null };

const CONTROLS = /\p{Cc}/u;
const NETWORK_ROOTS = ["/net", "/Network", "/Volumes", "/afs"] as const;
const REPO_NAME_MAX = 64;
const GITDIR_PREFIX = "gitdir: ";
const WORKTREE_GITDIR = /\/worktrees\/[^/]+$/u;
const LINKED_GITDIR = /^(.*)\/\.git\/worktrees\/[^/]+$/u;

function noRepo(reason: NoRepoReason): RepoResult {
  return { reason, repo: null };
}

export function sanitizeRepoName(name: string): string | null {
  const clean = name.slice(0, REPO_NAME_MAX * 2).replace(/[^A-Za-z0-9._-]/gu, "-").slice(0, REPO_NAME_MAX);
  return /^-*$/.test(clean) || clean === "." || clean === ".." ? null : clean;
}

export function isRepoName(value: unknown): value is string {
  return typeof value === "string" && sanitizeRepoName(value) === value;
}

function repoOf(root: string): RepoResult {
  const repo = sanitizeRepoName(posix.basename(root));
  return repo === null ? noRepo("none") : { reason: "found", repo };
}

function absolutePath(path: string): string | null {
  if (path.length > REPO_CWD_MAX_BYTES || !posix.isAbsolute(path) || CONTROLS.test(path)
    || Buffer.byteLength(path) > REPO_CWD_MAX_BYTES || posix.normalize(path) !== path) return null;
  // Never walk into Git metadata, even if the session names it as a folder.
  if (/\/\.git(?:\/|$)/i.test(path)) return null;
  // A trailing slash can cause lstat to follow a directory link.
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

function isNetwork(path: string): boolean {
  return NETWORK_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

function allowedRoot(path: string): boolean {
  const parent = posix.dirname(path);
  return parent !== "/Users" && parent !== "/home";
}

function missing(error: FsError): boolean {
  return error.code === "not_found" && error.sys === "ENOENT";
}

// Both paths are normalized. The caller checks that path is strictly inside home.
function checkDirs(home: string, path: string, fs: RepoFs, uid: number): NoRepoReason | null {
  let dir = home;
  const top = fs.lstat(dir);
  if (!top.ok) return missing(top.error) ? "none" : "refused";
  if (!top.value.isDirectory() || top.value.uid !== uid) return "refused";
  // The byte cap on path bounds the component count.
  for (const part of path.slice(home.length + 1).split("/")) {
    dir += `/${part}`;
    const entry = fs.lstat(dir);
    if (!entry.ok) return missing(entry.error) ? "none" : "refused";
    if (!entry.value.isDirectory() || entry.value.uid !== uid) return "refused";
  }
  return null;
}

function readGitFile(git: string, root: string, home: string, fs: RepoFs, uid: number): RepoResult {
  const file = fs.openSmall(git);
  if (!file.ok) return noRepo("refused");
  const line = file.value.replace(/\r?\n$/, "");
  if (!line.startsWith(GITDIR_PREFIX) || line.length === GITDIR_PREFIX.length || CONTROLS.test(line)) return noRepo("refused");
  const target = line.slice(GITDIR_PREFIX.length);
  if (!posix.isAbsolute(target)) return repoOf(root);
  const linked = LINKED_GITDIR.exec(target);
  if (linked === null) return WORKTREE_GITDIR.test(target) ? noRepo("none") : repoOf(root);

  // Check the main repo path and its .git entry. Never probe the gitdir target.
  const main = absolutePath(linked[1] || "/");
  if (main === null || !main.startsWith(`${home}/`) || isNetwork(main) || !allowedRoot(main)) return noRepo("refused");
  const failure = checkDirs(home, main, fs, uid);
  if (failure !== null) return noRepo(failure);
  const entry = fs.lstat(`${main}/.git`);
  if (!entry.ok) return noRepo(missing(entry.error) ? "none" : "refused");
  return entry.value.isDirectory() && entry.value.uid === uid ? repoOf(main) : noRepo("refused");
}

function probeRepo(cwd: string, home: string, fs: RepoFs, uid: number): RepoResult {
  const failure = checkDirs(home, cwd, fs, uid);
  if (failure !== null) return noRepo(failure);

  let root = cwd;
  for (let level = 0; level < REPO_WALK_LEVELS && root !== home; level += 1, root = posix.dirname(root)) {
    if (!allowedRoot(root)) break;
    const git = `${root}/.git`;
    const entry = fs.lstat(git);
    if (!entry.ok) {
      if (missing(entry.error)) continue;
      return noRepo("refused");
    }
    if (entry.value.uid !== uid) return noRepo("refused");
    if (entry.value.isDirectory()) return repoOf(root);
    return entry.value.isFile() ? readGitFile(git, root, home, fs, uid) : noRepo("refused");
  }
  return noRepo("none");
}

// Use one lookup per scan. A cache entry uses one slot in the probe budget.
// Git writes the `.git` file of a worktree as 0644, so this one read permits shared read.
export function createRepoLookup({
  home: homePath, deadlineMs, deps = defaultDeps(),
  fs = { lstat: lstatEntry, openSmall: (path) => readStrictText(path, REPO_GIT_FILE_MAX_BYTES, deps, true) },
  budget = REPO_LOOKUPS_PER_PASS, knownByFolder,
}: RepoLookupOptions): (cwd: string, folderDigest: string) => RepoResult {
  const home = absolutePath(homePath);
  const cap = Number.isSafeInteger(budget) ? Math.min(budget, REPO_LOOKUPS_PER_PASS) : 0;
  const cache = new Map<string, RepoResult>();
  return (cwd, folderDigest) => {
    if (!Number.isFinite(deadlineMs) || deps.nowMs() >= deadlineMs) return noRepo("skipped");
    const path = absolutePath(cwd);
    if (path !== null && isNetwork(path)) return noRepo("skipped");
    if (home === null || home === "/" || path === null || !path.startsWith(`${home}/`)) return noRepo("refused");

    const known = knownByFolder?.get(folderDigest);
    if (isRepoName(known)) return { reason: "found", repo: known };
    const cached = cache.get(folderDigest);
    if (cached !== undefined) return cached;
    if (cache.size >= cap) return noRepo("skipped");

    const result = probeRepo(path, home, fs, deps.uid);
    cache.set(folderDigest, result);
    return result;
  };
}
