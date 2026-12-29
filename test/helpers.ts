import { after } from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawnSync, type SpawnOptions } from "node:child_process";
import { symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { assertChildEnv, assertTestEnv, REPO_ROOT } from "./sandbox.ts";
import { installChildGuard } from "./fixtures/child-guard.mjs";
import { installNetworkGuard } from "./fixtures/net-guard.mjs";

export { assertGuarded, guardPath, makeSandbox, SANDBOX_BASE, type Sandbox } from "./sandbox.ts";

assertTestEnv(process.env);

const NODE_GUARDS = [
  `--import=${new URL("./fixtures/net-guard.mjs", import.meta.url).href}`,
  `--import=${new URL("./fixtures/child-guard.mjs", import.meta.url).href}`,
] as const;

function guardedNodeArgs(args: readonly string[]): readonly string[] {
  return args[0] === NODE_GUARDS[0] && args[1] === NODE_GUARDS[1] ? args : [...NODE_GUARDS, ...args];
}

// Shared by the synchronous and asynchronous launchers. The tests launch Node
// either directly or through an absolute path to an executable JavaScript file.
function guardNodeLauncher<T extends typeof childProcess.spawn | typeof spawnSync>(launch: T): T {
  return new Proxy(launch, {
    apply(target, receiver, call: [file: string, second?: string[] | SpawnOptions, third?: SpawnOptions]) {
      const [file, second, third] = call;
      const direct = file === process.execPath;
      if (!direct && !(isAbsolute(file) && /\.[cm]?js$/.test(file))) return Reflect.apply(target, receiver, call);
      const args = Array.isArray(second) ? second : [];
      const options = Array.isArray(second) ? third : second;
      return Reflect.apply(target, receiver, [process.execPath, guardedNodeArgs(direct ? args : [file, ...args]), {
        ...options, env: { ...options?.env, TOKENMETER_TEST_NET_GUARD: "1" },
      }]);
    },
  });
}

// Call once at the top of a test file. The check runs after the last test.
export function installSuiteGuard(): (expected: number, probe: () => Promise<unknown>) => Promise<void> {
  let attempts = 0;
  const countAttempt = () => { attempts += 1; };
  installNetworkGuard(countAttempt);
  childProcess.spawn = guardNodeLauncher(childProcess.spawn);
  childProcess.spawnSync = guardNodeLauncher(childProcess.spawnSync);
  // This also synchronizes the named ESM exports with the guarded launchers.
  installChildGuard(countAttempt);
  after(() => {
    assert.equal(attempts, 0, "A test tried to use the network or keychain");
  });
  return async (expected, probe) => {
    const before = attempts;
    await probe();
    assert.equal(attempts - before, expected);
    attempts = before;
  };
}

// Run the CLI directly. Do not pass the preload through NODE_OPTIONS.
export function runGuardedBin(
  args: readonly string[], env: NodeJS.ProcessEnv, input = "", preloads: readonly string[] = [], cwd?: string,
) {
  assertChildEnv(env);
  assert.notEqual(args[0], "hud", "Use an injected HUD launcher instead of a guarded bin child");
  const bin = join(REPO_ROOT, "bin", "tokenmeter.js");
  return spawnSync(process.execPath, guardedNodeArgs([...preloads, bin, ...args]), {
    env: { ...env, NODE_OPTIONS: "", TOKENMETER_TEST_NET_GUARD: "1" },
    input, cwd, encoding: "utf8", timeout: 8_000, maxBuffer: 4 * 1024 * 1024,
  });
}

type RefusedHistory = readonly [kind: string, code: "store_corrupt" | "store_newer", write: (path: string) => void];

// Each kind of task history file that tokenmeter cannot read, from one good line and the caps of the file.
export function refusedHistories(
  line: string, { lines, bytes }: { readonly lines: number; readonly bytes: number },
): readonly RefusedHistory[] {
  const save = (path: string, text: string) => { writeFileSync(path, text, { mode: 0o600 }); };
  return [
    ["damaged", "store_corrupt", (path) => { save(path, "{bad\n"); }],
    ["one bad line after a good one", "store_corrupt", (path) => { save(path, `${line}\n{bad\n`); }],
    ["newer", "store_newer", (path) => { save(path, `${JSON.stringify({ ...JSON.parse(line), version: 100 })}\n`); }],
    ["linked", "store_corrupt", (path) => {
      const target = join(dirname(path), "..", "linked-history.jsonl");
      save(target, `${line}\n`);
      symlinkSync(target, path);
    }],
    ["over the byte cap", "store_corrupt", (path) => {
      save(path, `${line}\n`);
      truncateSync(path, bytes + 1);
    }],
    ["over the line cap", "store_corrupt", (path) => { save(path, `${line}\n`.repeat(lines + 1)); }],
    ["too many blank lines", "store_corrupt", (path) => { save(path, `${line}\n${"\n".repeat(lines)}`); }],
  ];
}
