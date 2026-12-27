// Test-only agy and grok stand-in. The wrapper never looks up Node on PATH.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertChildEnv, isSandboxPath } from "../sandbox.ts";

const script = fileURLToPath(import.meta.url);
const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";

export const AGY_CANARY = "fake-agy-canary";
export const AGY_CANARY_REPLY = {
  conversation_id: AGY_CANARY,
  status: AGY_CANARY,
  response: AGY_CANARY,
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: AGY_CANARY,
    data: {
      description: AGY_CANARY,
      groups: [{
        name: AGY_CANARY,
        description: AGY_CANARY,
        buckets: [{ id: AGY_CANARY, name: AGY_CANARY, window: AGY_CANARY, remaining_fraction: 1, reset_time: AGY_CANARY }],
      }],
    },
  },
};

export const GROK_CANARY = "fake-grok-canary";
const RESET_AFTER_MS = 12 * 24 * 60 * 60 * 1000;

// The seven fields of a good reply. All values are invented.
export function grokCanaryReply(nowMs) {
  return {
    status: "ok",
    plan: GROK_CANARY,
    period: "monthly",
    usedPercent: 41.09589041095891,
    resetsAt: new Date(nowMs + RESET_AFTER_MS).toISOString().replace(/\.\d{3}Z$/, "Z"),
    payAsYouGo: { mode: GROK_CANARY, usedCents: 137 },
    partialFailure: null,
  };
}

function writeFake(name, folder, mode, repliesScope, runFolder) {
  mkdirSync(folder, { mode: 0o700 });
  const bin = join(folder, name);
  const command = [process.execPath, script, name, mode, repliesScope, runFolder].map(quote).join(" ");
  writeFileSync(bin, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700, flag: "wx" });
  return bin;
}

export function writeFakeAgy(folder, mode = "reply", repliesScope = "cwd") {
  return writeFake("agy", folder, mode, repliesScope, ".");
}

// The real grok starts in `/`. The fake reads and writes only in runFolder.
export function writeFakeGrok(folder, runFolder, mode = "reply", repliesScope = "cwd") {
  assert.ok(isSandboxPath(runFolder), "the run folder of a fake grok must be in the test sandbox");
  return writeFake("grok", folder, mode, repliesScope, runFolder);
}

function descendant(name) {
  const deadline = setTimeout(() => { process.exitCode = 1; }, 7_000);
  process.once("SIGTERM", () => {
    clearTimeout(deadline);
    writeFileSync(`${name}-term`, "");
    setTimeout(() => writeFileSync(`${name}-survivor`, ""), 750);
  });
}

function main(name, mode, repliesScope, runFolder, args) {
  if (mode === "descendant") { descendant(name); return; }
  const isVersion = args.length === 1 && args[0] === "--version";
  const isUsage = args.length === 2 && args[0] === "usage" && args[1] === "--json";
  if (!isVersion && !isUsage) { process.exitCode = 1; return; }
  const command = isVersion ? "version" : "usage";
  const startFolder = process.cwd();
  // A folder that is not there stops the fake before it reads or writes a file.
  process.chdir(runFolder);
  appendFileSync(`${name}-${command}-calls`, JSON.stringify(args) + "\n", { mode: 0o600 });
  // After the call: a read-only run folder must still show that the program started.
  if (name === "grok") appendFileSync("grok-cwds", `${startFolder}\n`, { mode: 0o600 });
  process.stdin.once("end", () => {
    if (mode === "env") {
      process.stdout.write(JSON.stringify({ env: process.env, cwd: startFolder }));
    } else if (mode === "hang") {
      const env = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TOKENMETER_DATA_DIR: process.cwd() };
      assertChildEnv(env);
      const child = spawn(process.execPath, [script, name, "descendant", repliesScope], { env, stdio: ["ignore", "inherit", "ignore"] });
      child.once("close", (code) => { process.exitCode = code ?? 1; });
    } else {
      const path = `${repliesScope === "parent" ? "../" : ""}${name}-replies.json`;
      const replies = JSON.parse(readFileSync(path, "utf8"));
      process.stdout.write(replies[command] ?? "");
      process.stderr.write(replies.stderr ?? "");
      process.exitCode = replies.exitCode ?? 0;
    }
  });
  process.stdin.resume();
}

// The name goes into file names, so it is one of two fixed words.
if (process.argv[1] === script) {
  const [given, mode, repliesScope, runFolder, ...args] = process.argv.slice(2);
  main(given === "grok" ? "grok" : "agy", mode, repliesScope, runFolder, args);
}
