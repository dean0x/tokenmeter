import { lstatSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isMissing, REAL_HOME } from "./sandbox.ts";

interface DirState {
  readonly identity: string;
  readonly mtimeNs: bigint | null;
  readonly entries: readonly string[] | null;
}

export type DirSnapshot = ReadonlyMap<string, DirState>;

export function realDataDirs(home = REAL_HOME): readonly string[] {
  return [join(home, "Library", "Application Support", "tokenmeter"), join(home, ".local", "state", "tokenmeter")];
}

const ABSENT: DirState = { identity: "absent", mtimeNs: null, entries: null };

function stateOf(home: string, path: string): DirState {
  let parent = home;
  try {
    // Do not traverse a link in the folder path. lstat reads metadata only.
    for (const part of relative(home, path).split(sep).slice(0, -1)) {
      parent = join(parent, part);
      if (!lstatSync(parent).isDirectory()) return ABSENT;
    }
    const st = lstatSync(path, { bigint: true });
    return {
      identity: `${st.dev}:${st.ino}`,
      mtimeNs: st.mtimeNs,
      entries: st.isDirectory() ? readdirSync(path).sort() : null,
    };
  } catch (error) {
    if (isMissing(error)) return ABSENT;
    throw error;
  }
}

export function snapshotRealDataDirs(home = REAL_HOME): DirSnapshot {
  return new Map(realDataDirs(home).map((dir) => [dir, stateOf(home, dir)]));
}

export function compareDataDirs(before: DirSnapshot, home = REAL_HOME) {
  const changed: string[] = [];
  const diagnostics: string[] = [];
  for (const [dir, now] of snapshotRealDataDirs(home)) {
    const was = before.get(dir);
    if (was?.identity !== now.identity) {
      changed.push(dir);
      continue;
    }
    // The live app can change directory mtime and entries while tests run.
    if (was.mtimeNs !== now.mtimeNs) diagnostics.push(`${dir} has a new mtime`);
    if (JSON.stringify(was.entries) !== JSON.stringify(now.entries)) diagnostics.push(`${dir} has different entries`);
  }
  return { changed, diagnostics };
}
