import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { err, ok, type Result } from "./core.ts";
import { attemptFs, isOwnPrivateFile, lstatEntry, readOwnFile, type FsDeps, type FsError } from "./fsafe.ts";

const MAX_PARENTS = 256;
const GROUP_WORLD_WRITE = 0o022;
type PathFailure = "missing" | "unsafe";

function pathFailure(error: FsError): Result<never, PathFailure> {
  return err(error.code === "not_found" ? "missing" : "unsafe");
}

function canonicalAbsolute(path: string): boolean {
  return isAbsolute(path) && !path.includes("\0") && resolve(path) === path;
}

function checkParent(dir: string, uid: number): Result<null, PathFailure> {
  const info = lstatEntry(dir);
  if (!info.ok) return pathFailure(info.error);
  if (!info.value.isDirectory() || info.value.uid !== uid || (info.value.mode & GROUP_WORLD_WRITE) !== 0) return err("unsafe");
  const real = attemptFs(() => realpathSync(dir));
  if (!real.ok) return pathFailure(real.error);
  return real.value === dir ? ok(null) : err("unsafe");
}

// Check home first. Do not descend through a parent that fails its check.
export function checkCredentialParents(path: string, homeDir: string, deps: FsDeps): Result<null, PathFailure> {
  if (!canonicalAbsolute(path) || !canonicalAbsolute(homeDir)) return err("unsafe");
  const below = relative(homeDir, path);
  if (below === "" || below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below)) return err("unsafe");
  const parts = below.split(sep);
  if (parts.length > MAX_PARENTS) return err("unsafe");

  let dir = homeDir;
  for (const part of parts) {
    const checked = checkParent(dir, deps.uid);
    if (!checked.ok) return checked;
    dir = join(dir, part);
  }
  return ok(null);
}

export function readCredentialFile(path: string, homeDir: string, capBytes: number, deps: FsDeps): Result<string, PathFailure | "too_large"> {
  const parents = checkCredentialParents(path, homeDir, deps);
  return parents.ok ? readOwnFile(path, capBytes, deps) : parents;
}

// Check the parents before this metadata-only call.
export function fileKey(path: string, deps: FsDeps): Result<string, PathFailure> {
  if (!canonicalAbsolute(path)) return err("unsafe");
  const info = lstatEntry(path);
  if (!info.ok) return pathFailure(info.error);
  if (!isOwnPrivateFile(info.value, deps.uid)) return err("unsafe");
  const { dev, ino, size, mtimeMs } = info.value;
  return ok(createHash("sha256").update(JSON.stringify([dev, ino, size, mtimeMs])).digest("hex"));
}
