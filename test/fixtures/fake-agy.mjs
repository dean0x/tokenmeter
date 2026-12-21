// Test-only agy stand-in. The wrapper never looks up Node on PATH.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertChildEnv } from "../sandbox.ts";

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

export function writeFakeAgy(folder, mode = "reply", repliesScope = "cwd") {
  mkdirSync(folder, { mode: 0o700 });
  const bin = join(folder, "agy");
  const command = [process.execPath, script, mode, repliesScope].map(quote).join(" ");
  writeFileSync(bin, `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o700, flag: "wx" });
  return bin;
}

function descendant() {
  const deadline = setTimeout(() => { process.exitCode = 1; }, 7_000);
  process.once("SIGTERM", () => {
    clearTimeout(deadline);
    writeFileSync("agy-term", "");
    setTimeout(() => writeFileSync("agy-survivor", ""), 750);
  });
}

function main(mode, repliesScope, args) {
  if (mode === "descendant") { descendant(); return; }
  const isVersion = args.length === 1 && args[0] === "--version";
  const isUsage = args.length === 2 && args[0] === "usage" && args[1] === "--json";
  if (!isVersion && !isUsage) { process.exitCode = 1; return; }
  const command = isVersion ? "version" : "usage";
  appendFileSync(`agy-${command}-calls`, JSON.stringify(args) + "\n", { mode: 0o600 });
  process.stdin.once("end", () => {
    if (mode === "env") {
      process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd() }));
    } else if (mode === "hang") {
      const env = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TOKENMETER_DATA_DIR: process.cwd() };
      assertChildEnv(env);
      const child = spawn(process.execPath, [script, "descendant", repliesScope], { env, stdio: ["ignore", "inherit", "ignore"] });
      child.once("close", (code) => { process.exitCode = code ?? 1; });
    } else {
      const path = repliesScope === "parent" ? "../agy-replies.json" : "agy-replies.json";
      const replies = JSON.parse(readFileSync(path, "utf8"));
      process.stdout.write(replies[command] ?? "");
      process.stderr.write(replies.stderr ?? "");
      process.exitCode = replies.exitCode ?? 0;
    }
  });
  process.stdin.resume();
}

if (process.argv[1] === script) main(process.argv[2], process.argv[3], process.argv.slice(4));
