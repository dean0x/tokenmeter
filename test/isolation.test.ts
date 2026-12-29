import "./isolate.ts";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { SEARCH_VARIABLES } from "../src/cost-session.ts";
import { proofFolders } from "./cost-proof.ts";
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
