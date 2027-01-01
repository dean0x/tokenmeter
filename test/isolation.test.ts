import "./isolate.ts";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { SEARCH_VARIABLES } from "../src/cost-session.ts";
import { proofFolders, proveCodex } from "./cost-proof.ts";
import { installSuiteGuard, makeSandbox, runGuardedBin, SANDBOX_BASE } from "./helpers.ts";
import { assertChildEnv, assertTestEnv } from "./sandbox.ts";

installSuiteGuard();

const TEST_ENV_KEYS = ["HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "TMPDIR", "TOKENMETER_DATA_DIR"];

test("the test worker uses a scratch home and data paths before test modules load", () => {
  const home = homedir();
  assert.ok(home.startsWith(`${SANDBOX_BASE}${sep}`));
  for (const key of TEST_ENV_KEYS) {
    assert.ok(process.env[key]?.startsWith(`${SANDBOX_BASE}${sep}`), key);
  }
});

test("the test worker drops the session variables and log folders of the shell", (t) => {
  const box = makeSandbox(t);
  // A shell inside an agent passes these on. The values stay inside the sandbox for the child check.
  const shell = Object.fromEntries(SEARCH_VARIABLES.map((name) => [name, box.path("shell", name)]));
  const isolate = new URL("./isolate.ts", import.meta.url).href;
  const report = "import { writeSync } from 'node:fs'; writeSync(1, JSON.stringify(process.env)); process.exit(0);";
  const child = spawnSync(process.execPath, [`--import=${isolate}`, `--import=data:text/javascript,${encodeURIComponent(report)}`],
    { env: { ...box.env, ...shell }, encoding: "utf8", timeout: 8_000 });
  assert.equal(child.status, 0, child.stderr);
  const env: Record<string, string | undefined> = JSON.parse(child.stdout);
  for (const name of SEARCH_VARIABLES) assert.notEqual(env[name], shell[name], name);
});

test("the guarded bin refuses a missing, partial, or outside child env", (t) => {
  const box = makeSandbox(t);
  const outside = join(SANDBOX_BASE, "..", "test");
  // Exit before the CLI loads if the check fails to reject the env.
  const stop = "--import=data:text/javascript,process.exit(0)";
  for (const env of [undefined, { HOME: box.home }, { TOKENMETER_DATA_DIR: box.dataDir },
    { ...box.env, HOME: outside }, { ...box.env, TOKENMETER_DATA_DIR: outside }]) {
    assert.throws(() => Reflect.apply(runGuardedBin, undefined, [["config"], env, "", [stop]]), /sandbox|explicit env/);
  }
});

test("the test env check refuses a path under a fake real home", (t) => {
  const { root, home, env } = makeSandbox(t);
  const fakeHome = join(root, "account");
  mkdirSync(fakeHome);
  const options = { home: fakeHome, allowedBase: root };
  assertTestEnv(env, options);
  assert.throws(() => assertTestEnv({ ...env, HOME: fakeHome }, options), /HOME.*test sandbox/);
  assert.equal(homedir(), process.env.HOME);
  assert.notEqual(home, homedir());
});

test("the child env check refuses a path under a fake real home", (t) => {
  const { root, env } = makeSandbox(t);
  const fakeHome = join(root, "account");
  mkdirSync(fakeHome);
  const options = { home: fakeHome, allowedBase: root };
  assertChildEnv(env, options);
  assert.throws(() => assertChildEnv({ ...env, TOKENMETER_DATA_DIR: join(fakeHome, "data") }, options), /TOKENMETER_DATA_DIR.*test sandbox/);
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]) {
    assert.throws(() => assertChildEnv({ ...env, [key]: join(fakeHome, "logs") }, options), new RegExp(`${key}.*test sandbox`), key);
  }
});

test("the guarded bin refuses path flags outside the sandbox", (t) => {
  const box = makeSandbox(t);
  const outside = join(SANDBOX_BASE, "..", "test");
  const stop = "--import=data:text/javascript,process.exit(0)";
  assert.throws(() => runGuardedBin(["config", "--data-dir", outside], box.env, "", [stop]), /--data-dir.*test sandbox/);
  assert.throws(() => runGuardedBin(["sessions", `--codex-root=${outside}`], box.env, "", [stop]), /--codex-root.*test sandbox/);
});

test("the Node launcher refuses to use its ambient env", () => {
  assert.throws(() => spawnSync(process.execPath, ["--version"]), /explicit env/);
});

test("the cost proof refuses a folder of the real home, also through a link", (t) => {
  // These only look at names. No log is read.
  for (const folder of [userInfo().homedir, join(userInfo().homedir, "copies")]) {
    assert.deepEqual(proofFolders(folder), { ok: false, error: "under_real_home" });
  }
  const box = makeSandbox(t);
  const options = { home: box.path("account"), allowedBase: box.path("none") };
  mkdirSync(box.path("account", "logs"), { recursive: true });
  mkdirSync(box.path("copies", ".claude"), { recursive: true });
  assert.equal(proofFolders(box.path("copies"), options).ok, true);
  symlinkSync(box.path("account", "logs"), box.path("copies", ".claude", "projects"));
  assert.deepEqual(proofFolders(box.path("copies"), options), { ok: false, error: "under_real_home" });
});

const NEEDS_ZSTD = { skip: typeof zlib.zstdCompressSync === "function" ? false : "this Node has no zstd" };

test("the cost proof compares the thread total of a compressed log", NEEDS_ZSTD, async (t) => {
  const box = makeSandbox(t);
  const thread = "019a0000-0000-7000-8000-000000000001";
  const timestamp = "2026-11-03T10:00:00.000Z";
  const usage = { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100 };
  const rows = [
    { timestamp, type: "session_meta", payload: { id: thread, session_id: thread, cwd: box.root, cli_version: "0.160.0" } },
    {
      timestamp, type: "token_usage_record",
      payload: { thread_id: thread, response_id: "r1", model: "gpt-6.1-sol", usage, thread_token_usage: usage },
    },
  ];
  const folder = box.path("copies", ".codex", "sessions", "2026", "11", "03");
  mkdirSync(folder, { recursive: true });
  const text = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  writeFileSync(join(folder, `rollout-2026-11-03T10-00-00-${thread}.jsonl.zst`), zlib.zstdCompressSync(Buffer.from(text)));
  const folders = proofFolders(box.path("copies"), { home: box.path("account"), allowedBase: box.path("none") });
  assert.ok(folders.ok);
  const printed: string[] = [];
  t.mock.method(console, "log", (line: string) => void printed.push(line));
  await proveCodex(folders.value, 1);
  assert.match(printed.join("\n"), /^equal: main: 1$/m);
});

// Each of these names a place of Devin, so a test that keeps one can read a real store.
const DEVIN_PLACE_VARIABLES = ["DEVIN_SESSIONS_DIR", "XDG_DATA_HOME"] as const;

test("no test environment holds a variable that names a place of Devin", (t) => {
  const box = makeSandbox(t);
  const isolate = new URL("./isolate.ts", import.meta.url).href;
  const report = "import { writeSync } from 'node:fs'; writeSync(1, JSON.stringify(process.env)); process.exit(0);";
  // The values stay inside the sandbox for the child check.
  const shell = Object.fromEntries(DEVIN_PLACE_VARIABLES.map((name) => [name, box.path("shell", name)]));
  const child = spawnSync(process.execPath, [`--import=${isolate}`, `--import=data:text/javascript,${encodeURIComponent(report)}`],
    { env: { ...box.env, ...shell }, encoding: "utf8", timeout: 8_000 });
  assert.equal(child.status, 0, child.stderr);
  const worker: Record<string, string | undefined> = JSON.parse(child.stdout);
  const outside = join(SANDBOX_BASE, "..", "test");
  for (const name of DEVIN_PLACE_VARIABLES) {
    assert.deepEqual([name in worker, name in box.env, name in process.env], [false, false, false], name);
    assert.throws(() => assertChildEnv({ ...box.env, [name]: outside }), /sandbox/, name);
  }
});
