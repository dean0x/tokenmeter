import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "./helpers.ts";

const BIN = join(import.meta.dirname, "..", "bin", "tokenmeter.js");

// Observe process starts at the Node boundary. Do not launch the requested child.
export function observeStarts<T>(
  box: Sandbox, command: string, run: (preload: string) => T,
): { readonly result: T; readonly starts: readonly unknown[] } {
  const log = box.path(`${command}-starts.jsonl`);
  const observer = `
    import childProcess from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
      childProcess[method] = (file, args, options) => {
        const env = options?.env;
        const call = [method, file, args, options?.cwd, options?.detached, options?.stdio, env?.PATH, Object.keys(env ?? {}).sort()];
        appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + '\\n');
        if (method !== 'spawn') throw new Error('Unexpected process start');
        return { on() {}, unref() {} };
      };
    }
    syncBuiltinESMExports();
  `;
  const preload = `--import=data:text/javascript,${encodeURIComponent(observer)}`;
  const result = run(preload);
  const starts = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").map((line): unknown => JSON.parse(line)) : [];
  return { result, starts };
}

export function probeStarts(
  box: Sandbox, command: "cost" | "hud" | "record" | "sessions" | "status" | "statusline" | "usage", env: NodeJS.ProcessEnv, input = "",
  args: readonly string[] = [],
): { readonly stdout: string; readonly starts: readonly unknown[] } {
  const { result: child, starts } = observeStarts(box, command, (preload) =>
    spawnSync(process.execPath, [preload, BIN, command, ...args], { env, input, encoding: "utf8", timeout: 2_000 }));
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.equal(child.stderr, "");
  return { stdout: child.stdout, starts };
}
