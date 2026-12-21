import "./isolate.ts";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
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
