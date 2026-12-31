import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const REAL_HOME = resolve(userInfo().homedir);
export const REPO_ROOT = realpathSync(join(import.meta.dirname, ".."));
export const SANDBOX_BASE = join(REPO_ROOT, "state-test");
const MAX_ANCESTOR_STEPS = 256;

const REQUIRED_CHILD_PATHS = ["HOME", "TOKENMETER_DATA_DIR"] as const;
const SCRATCH_PATHS = ["XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "TMPDIR"] as const;
// Each names a place of Devin. A test that keeps one can read a real store.
const DEVIN_PATHS = ["DEVIN_SESSIONS_DIR", "XDG_DATA_HOME"] as const;
const PROVIDER_PATHS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIMI_CODE_HOME", "GROK_HOME", ...DEVIN_PATHS] as const;
// A shell inside an agent sets these. They choose a log folder or a session, so no test keeps them.
export const SHELL_AGENT_VARIABLES = [
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_SESSION_ID", "CODEX_SESSION_ID", "CODEX_THREAD_ID", "GROK_HOME", ...DEVIN_PATHS,
] as const;

function isWithin(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// Resolve the existing prefix. A dangling link or an unreadable path fails closed.
function canonical(path: string): string | null {
  let probe = resolve(path);
  let rest = "";
  for (let step = 0; step < MAX_ANCESTOR_STEPS; step += 1) {
    try {
      lstatSync(probe);
    } catch (error) {
      const parent = dirname(probe);
      const blocked = error instanceof Error && "code" in error && error.code === "ENOTDIR";
      if ((!isMissing(error) && !blocked) || parent === probe) return null;
      rest = join(basename(probe), rest);
      probe = parent;
      continue;
    }
    try {
      return join(realpathSync.native(probe), rest);
    } catch {
      return null;
    }
  }
  return null;
}

export type GuardOptions = { readonly home?: string; readonly allowedBase?: string };

export function guardPath(path: string, options: GuardOptions = {}) {
  const home = options.home ?? REAL_HOME;
  const base = options.allowedBase ?? SANDBOX_BASE;
  // The repo can be under the account home. Allow only its own sandbox there.
  const allowSandbox = home !== base && isWithin(home, base);
  const underRealHome = (target: string) => isWithin(home, target) && !(allowSandbox && isWithin(base, target));
  const absolute = resolve(path);
  if (underRealHome(absolute)) return { ok: false, error: "under_real_home" } as const;
  const target = canonical(absolute);
  if (target === null) return { ok: false, error: "unresolved_path" } as const;
  if (underRealHome(target)) return { ok: false, error: "under_real_home" } as const;
  return { ok: true, value: target } as const;
}

export function assertGuarded(path: string): string {
  const checked = guardPath(path);
  assert.ok(checked.ok, "path is not safe for the test sandbox");
  return checked.value;
}

function sandboxPath(path: string, base: string): boolean {
  return path !== base && isWithin(base, path);
}

export function isSandboxPath(path: string | undefined, options: GuardOptions = {}): boolean {
  const base = options.allowedBase ?? SANDBOX_BASE;
  if (path === undefined || !isAbsolute(path) || path.split(/[\\/]/).includes("..") || !sandboxPath(resolve(path), base)) return false;
  const checked = guardPath(path, options);
  return checked.ok && sandboxPath(checked.value, base);
}

export function assertChildEnv(env: NodeJS.ProcessEnv | undefined, options: GuardOptions = {}, fixture = false): void {
  assert.ok(env, "A child process needs an explicit env");
  for (const key of REQUIRED_CHILD_PATHS) {
    // The app forwards only the tool env to external fixtures. They do not use a data dir.
    if (fixture && key === "TOKENMETER_DATA_DIR" && env[key] === undefined) continue;
    assert.ok(isSandboxPath(env[key], options), `${key} must point inside the test sandbox`);
  }
  for (const key of [...SCRATCH_PATHS, ...PROVIDER_PATHS]) {
    if (!env[key]) continue;
    assert.ok(isSandboxPath(env[key], options), `${key} must point inside the test sandbox`);
  }
}

const BIN_PATH_FLAGS = new Set(["--data-dir", "--claude-root", "--codex-root", "--cursor-root"]);

export function assertBinPaths(args: readonly string[]): void {
  for (const [index, arg] of args.entries()) {
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (!BIN_PATH_FLAGS.has(flag)) continue;
    const path = equals < 0 ? args[index + 1] : arg.slice(equals + 1);
    assert.ok(isSandboxPath(path), `${flag} must point inside the test sandbox`);
  }
}

export function assertTestEnv(env: NodeJS.ProcessEnv, options: GuardOptions = {}): void {
  for (const key of [...REQUIRED_CHILD_PATHS, ...SCRATCH_PATHS]) {
    assert.ok(isSandboxPath(env[key], options), `${key} must point inside the test sandbox`);
  }
}

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly xdg: string;
  readonly tmp: string;
  readonly dataDir: string;
  readonly env: Readonly<Record<string, string>>;
  path(...parts: string[]): string;
}

function checkBase(): void {
  assert.ok(lstatSync(SANDBOX_BASE).isDirectory(), "test sandbox base must be a directory, not a link");
}

export function makeSandbox(t: { after: (fn: () => void) => void }): Sandbox {
  mkdirSync(SANDBOX_BASE, { recursive: true });
  checkBase();
  const root = mkdtempSync(join(SANDBOX_BASE, "sb-"));
  t.after(() => {
    checkBase();
    assert.ok(sandboxPath(root, SANDBOX_BASE), "refusing to remove a path outside the test sandbox");
    rmSync(root, { recursive: true, force: true });
  });

  const home = join(root, "home");
  const xdg = join(root, "xdg-state");
  const tmp = join(root, "tmp");
  const dataDir = join(root, "data");
  const env: Record<string, string> = {
    HOME: home,
    XDG_STATE_HOME: xdg,
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    TMPDIR: tmp,
    TOKENMETER_DATA_DIR: dataDir,
  };
  for (const [key, dir] of Object.entries(env)) {
    if (key !== "TOKENMETER_DATA_DIR") mkdirSync(dir, { mode: 0o700 });
  }
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;

  return {
    root, home, xdg, tmp, dataDir, env,
    path(...parts: string[]): string {
      if (parts.length === 0) return root;
      const path = join(root, ...parts);
      assert.ok(isSandboxPath(path, { allowedBase: root }), "path leaves the sandbox");
      return path;
    },
  };
}
