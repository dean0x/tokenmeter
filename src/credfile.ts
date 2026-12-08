import { createHash } from "node:crypto";
import { realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { err, ok, type Result } from "./core.ts";
import { attemptFs, isOwnPrivateFile, lstatEntry, readOwnFile, type FsDeps, type FsError } from "./fsafe.ts";

const MAX_PARENTS = 256;
const GROUP_WORLD_WRITE = 0o022;
type PathFailure = "missing" | "unsafe";
type Stop = "off" | "timeout";
type Recheck = () => Stop | null;

function pathFailure(error: FsError): Result<never, PathFailure> {
  return err(error.code === "not_found" ? "missing" : "unsafe");
}

function canonicalAbsolute(path: string): boolean {
  return isAbsolute(path) && !path.includes("\0") && resolve(path) === path;
}

function checkParent(dir: string, uid: number, recheck?: Recheck): Result<null, PathFailure | Stop> {
  const beforeStat = recheck?.();
  if (beforeStat) return err(beforeStat);
  const info = lstatEntry(dir);
  if (!info.ok) return pathFailure(info.error);
  if (!info.value.isDirectory() || info.value.uid !== uid || (info.value.mode & GROUP_WORLD_WRITE) !== 0) return err("unsafe");
  const beforeRealpath = recheck?.();
  if (beforeRealpath) return err(beforeRealpath);
  const real = attemptFs(() => realpathSync(dir));
  if (!real.ok) return pathFailure(real.error);
  return real.value === dir ? ok(null) : err("unsafe");
}

// Check home first. Do not descend through a parent that fails its check.
export function checkCredentialParents(path: string, homeDir: string, deps: FsDeps, recheck?: Recheck): Result<null, PathFailure | Stop> {
  if (!canonicalAbsolute(path) || !canonicalAbsolute(homeDir)) return err("unsafe");
  const below = relative(homeDir, path);
  if (below === "" || below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below)) return err("unsafe");
  const parts = below.split(sep);
  if (parts.length > MAX_PARENTS) return err("unsafe");

  let dir = homeDir;
  for (const part of parts) {
    const checked = checkParent(dir, deps.uid, recheck);
    if (!checked.ok) return checked;
    dir = join(dir, part);
  }
  return ok(null);
}

export function readCredentialFile(
  path: string, homeDir: string, capBytes: number, deps: FsDeps, recheck?: Recheck,
): Result<string, PathFailure | Stop | "too_large"> {
  const parents = checkCredentialParents(path, homeDir, deps, recheck);
  if (!parents.ok) return parents;
  const stop = recheck?.();
  return stop ? err(stop) : readOwnFile(path, capBytes, deps);
}

export function metadataKey({ dev, ino, size, mtimeMs }: Pick<Stats, "dev" | "ino" | "size" | "mtimeMs">): string {
  return createHash("sha256").update(JSON.stringify([dev, ino, size, mtimeMs])).digest("hex");
}

// Check the parents before this metadata-only call.
export function fileKey(path: string, deps: FsDeps): Result<string, PathFailure> {
  if (!canonicalAbsolute(path)) return err("unsafe");
  const info = lstatEntry(path);
  if (!info.ok) return pathFailure(info.error);
  if (!isOwnPrivateFile(info.value, deps.uid)) return err("unsafe");
  return ok(metadataKey(info.value));
}
