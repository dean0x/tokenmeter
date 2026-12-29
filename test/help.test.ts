import "./isolate.ts";

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type CliIo, parseArgs, runCli } from "../src/cli.ts";
import { SCHEMA_ID, asRow } from "../src/core.ts";
import { installSuiteGuard, makeSandbox, runGuardedBin } from "./helpers.ts";

installSuiteGuard();

const REPO = join(import.meta.dirname, "..");
const UNKNOWN_HINT = "The command or a flag is not valid. Run tokenmeter --help.";

// Written out here, so that a command or flag that leaves the tables fails a test.
const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  collect: ["--data-dir", "--claude-root", "--codex-root", "--cursor-root", "--backfill-ms", "--min-age"],
  status: ["--data-dir", "--week-start"],
  usage: ["--data-dir", "--week-start"],
  sessions: ["--claude-root", "--codex-root", "--format"],
  cost: ["--data-dir", "--claude-root", "--codex-root", "--format"],
  tasks: ["--data-dir"],
  "tasks sync": ["--data-dir"],
  "tasks sync-source": ["--data-dir"],
  estimate: ["--data-dir"],
  doctor: ["--data-dir", "--claude-root", "--codex-root", "--cursor-root"],
  config: ["--data-dir"],
  record: [],
  statusline: [],
  hud: [],
  refresh: [],
};
const COMMANDS = Object.keys(COMMAND_FLAGS);
const FLAGS = [...new Set(Object.values(COMMAND_FLAGS).flat())];

// Any use of the input, the folders, the environment or the clock throws.
function untouchable(name: string): never {
  return new Proxy({}, { get: () => assert.fail(`${name} was used`) }) as never;
}

function usageError(hint: string) {
  return { schema: SCHEMA_ID, ok: false, error: { code: "usage_error", hint } };
}

async function run(args: readonly string[]) {
  const out: string[] = [];
  const io: CliIo = {
    stdin: untouchable("stdin"),
    stdout: { write: (text) => out.push(text) },
    stderr: untouchable("stderr"),
    env: untouchable("env"),
    platform: "linux",
    get homeDir(): string { return assert.fail("the home folder was used"); },
    deps: untouchable("deps"),
    zone: untouchable("zone"),
    budget: untouchable("budget"),
  };
  return { code: await runCli(args, io), text: out.join("") };
}

// The names in the first column of one section of a help text.
function rowsOf(text: string, title: string): readonly string[] {
  const section = text.split("\n\n").find((part) => part.startsWith(`${title}:\n`));
  assert.ok(section !== undefined, `no section ${title}`);
  return section.trimEnd().split("\n").slice(1).map((line) => line.trim().split(/ {2,}/)[0] ?? "");
}

function flagsOf(text: string): readonly string[] {
  return rowsOf(text, "Flags").map((row) => row.split(/[ ,]/)[0] ?? "");
}

test("help, --help and -h print the same help with each command and each flag", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.deepEqual(await run(["help"]), help);
  assert.deepEqual(await run(["-h"]), help);
  assert.match(help.text, /^[\x20-\x7E\n]+[^\n]\n$/);
  const commands = rowsOf(help.text, "Commands").map((row) => row.replace(/ [<[].*$/, ""));
  assert.deepEqual([...commands].sort(), [...COMMANDS].sort());
  assert.deepEqual([...flagsOf(help.text)].sort(), [...FLAGS, "--help", "--version"].sort());
  assert.deepEqual(rowsOf(help.text, "Flags").slice(-2), ["--help, -h", "--version, -v"]);
});

test("the help of a command names its flags, and the parser takes no other flag", async () => {
  for (const [command, flags] of Object.entries(COMMAND_FLAGS)) {
    const words = command.split(" ");
    const help = await run([...words, "--help"]);
    assert.equal(help.code, 0, command);
    assert.ok(help.text.startsWith(`Usage: tokenmeter ${command}`), command);
    assert.deepEqual([...flagsOf(help.text)].sort(), [...flags, "--help"].sort(), command);
    assert.deepEqual(await run([...words, "-h"]), help, command);
    assert.deepEqual(await run(["--help", ...words]), help, command);
    for (const flag of FLAGS) {
      assert.equal(parseArgs([flag, "x", ...words, "--help"]).ok, flags.includes(flag), `${command} ${flag}`);
    }
  }
});

test("the help of a command also works after its complete words and flags", async () => {
  const source = await run(["tasks", "sync-source", "--help"]);
  assert.deepEqual(await run(["tasks", "sync-source", "alpha", "--help"]), source);
  const config = await run(["config", "--help"]);
  assert.match(config.text, /\brepo_tags\b/);
  assert.deepEqual(await run(["config", "repo_tags", "on", "--help"]), config);
  assert.deepEqual(rowsOf((await run(["tasks", "--help"])).text, "Related commands"), ["tasks sync", "tasks sync-source <name>"]);
});

test("the help shows the optional session and the true format values of sessions and cost", async () => {
  const format = "Output format. sessions: json (default) or table. cost: text (default) or json.";
  for (const command of ["cost", "sessions"]) assert.ok((await run([command, "--help"])).text.includes(format), command);
  for (const command of ["cost", "usage"]) {
    assert.ok((await run([command, "--help"])).text.startsWith(`Usage: tokenmeter ${command} [<session>] [flags]\n`), command);
  }
  // usage with a session is cost, so it takes the flags of cost.
  assert.deepEqual(await run(["usage", "0123456789ab", "--help"]), await run(["cost", "--help"]));
});

test("--version and -v print only the version of package.json", async () => {
  const manifest = asRow(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")));
  assert.ok(typeof manifest?.version === "string");
  const expected = { code: 0, text: `${manifest.version}\n` };
  assert.deepEqual(await run(["--version"]), expected);
  assert.deepEqual(await run(["-v"]), expected);
});

test("an unknown command or flag stays a usage error that names the help", async () => {
  const cases = [
    [], ["bogus"], ["bogus", "--help"], ["tasks", "bogus", "--help"], ["status", "extra", "--help"], ["status", "--bogus"],
    ["status", "--bogus=1", "--help"], ["status", "--format", "json", "--help"],
    ["status", "--help=1"], ["help", "extra"], ["status", "--version"], ["status", "-v"], ["--version", "extra"],
    ["toString", "--help"], ["tasks sync"], ["hud", "extra"],
  ];
  for (const args of cases) {
    const { code, text } = await run(args);
    assert.equal(code, 2, JSON.stringify(args));
    assert.deepEqual(JSON.parse(text), usageError(UNKNOWN_HINT), JSON.stringify(args));
  }
});

test("a bad value of a known flag keeps its old hint", async () => {
  const cases = [
    ["status", "--data-dir"], ["status", "--data-dir="], ["status", "--data-dir", "--help"],
    ["status", "--data-dir", "a", "--data-dir", "b"], ["sessions", "--format", "xml"], ["status", "--week-start", "xyz"],
    ["collect", "--backfill-ms", "5"], ["collect", "--min-age", "x"],
  ];
  for (const args of cases) {
    const { code, text } = await run(args);
    assert.equal(code, 2, JSON.stringify(args));
    assert.deepEqual(JSON.parse(text), usageError("The command or a flag is not valid."), JSON.stringify(args));
  }
});

test("bin: help and version write nothing, also for the commands that run without the CLI module", (t) => {
  const box = makeSandbox(t);
  const files = () => readdirSync(box.root, { recursive: true }).sort();
  const before = files();
  for (const command of ["record", "statusline", "refresh", "collect"]) {
    for (const flag of ["--help", "-h"]) {
      const child = runGuardedBin([command, flag], box.env, "{}");
      assert.equal(child.status, 0, `${command} ${flag}`);
      assert.equal(child.stderr, "");
      assert.ok(child.stdout.startsWith(`Usage: tokenmeter ${command}`), child.stdout);
    }
  }
  for (const args of [["--help"], ["--version"]]) {
    const child = runGuardedBin(args, box.env);
    assert.equal(child.status, 0, args[0]);
    assert.equal(child.stderr, "");
    assert.notEqual(child.stdout, "");
  }
  assert.deepEqual(files(), before);
  assert.equal(existsSync(box.dataDir), false);
});

test("each command of the bin is in the help", async () => {
  const bin = readFileSync(join(REPO, "bin", "tokenmeter.js"), "utf8");
  const names = [...bin.matchAll(/\bcommand === "([^"]+)"/g)].map(([, name]) => name ?? "");
  assert.deepEqual([...names].sort(), ["hud", "record", "refresh", "statusline"]);
  for (const name of names) assert.equal((await run([name, "--help"])).code, 0, name);
});
