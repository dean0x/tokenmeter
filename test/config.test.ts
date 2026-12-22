import "./isolate.ts";

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_APP_SERVER, readAppServerSetting, writeAppServerSetting } from "../src/config.ts";
import { PROVIDERS_REGISTRY } from "../src/core.ts";
import { acquireLock, defaultDeps, releaseLock } from "../src/fsafe.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();
const deps = defaultDeps();
const CURSOR_CONFIG_OFF = { [PROVIDERS_REGISTRY.cursor.limits.switchKey]: "off" } as const;

function setup(t: TestContext) {
  const box = makeSandbox(t);
  mkdirSync(box.dataDir, { mode: 0o700 });
  return { dir: box.dataDir, path: box.path("data", "config.json"), target: box.path("target") };
}

test("a missing config file gives the default setting", (t) => {
  const { dir } = setup(t);
  assert.equal(readAppServerSetting(dir, deps), DEFAULT_APP_SERVER);
});

test("the setter writes the schema at mode 0600 and can repair malformed private config", (t) => {
  const { dir, path } = setup(t);
  writeFileSync(path, "{", { mode: 0o600 });
  assert.equal(writeAppServerSetting(dir, "on", deps).ok, true);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, app_server: "on", gemini_limits: "off", kimi_limits: "off", repo_tags: "off", ...CURSOR_CONFIG_OFF });
  assert.equal(readAppServerSetting(dir, deps), "on");
});

test("the setter keeps another switch and only bounded, valid unknown settings", (t) => {
  const { dir, path } = setup(t);
  const future = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`future_${i}`, i % 2 === 0 ? "on" : "off"]));
  writeFileSync(path, JSON.stringify({
    version: 1, app_server: "off", gemini_limits: "on",
    "Upper": "on", ["a".repeat(33)]: "on", ["__proto__"]: "on", invalid: true,
    ...future, overflow: "on",
  }), { mode: 0o600 });
  assert.ok(writeAppServerSetting(dir, "on", deps).ok);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, app_server: "on", gemini_limits: "on", kimi_limits: "off", repo_tags: "on", ...CURSOR_CONFIG_OFF, ...future });
});

test("the setter refuses a held lock and leaves the config intact", (t) => {
  const { dir, path } = setup(t);
  const text = '{"version":1,"app_server":"on"}';
  writeFileSync(path, text, { mode: 0o600 });
  const lock = acquireLock(join(dir, "config.lock"), deps);
  assert.ok(lock.ok);
  t.after(() => { releaseLock(lock.value, deps); });
  assert.deepEqual(writeAppServerSetting(dir, "off", deps), { ok: false, error: { code: "lock_held", sys: null } });
  assert.equal(readFileSync(path, "utf8"), text);
});

for (const text of ["{", '{"version":2,"app_server":"on"}', '{"version":1,"app_server":true}',
  '{"version":1,"app_server":"on"}'.padEnd(4097)]) {
  test(`invalid config means off (${text.slice(0, 35)}, ${text.length} bytes)`, (t) => {
    const { dir, path } = setup(t);
    writeFileSync(path, text, { mode: 0o600 });
    assert.equal(readAppServerSetting(dir, deps), "off");
  });
}

for (const kind of ["symlink", "0644"]) {
  test(`config refuses to read or replace a ${kind} file`, { skip: process.platform === "win32" }, (t) => {
    const { dir, path, target } = setup(t);
    const text = '{"version":1,"app_server":"on"}';
    if (kind === "symlink") {
      writeFileSync(target, text, { mode: 0o600 });
      symlinkSync(target, path);
    } else {
      writeFileSync(path, text);
      chmodSync(path, 0o644);
    }
    assert.equal(readAppServerSetting(dir, deps), "off");
    assert.equal(writeAppServerSetting(dir, "off", deps).ok, false);
    assert.equal(readFileSync(path, "utf8"), text);
    assert.equal(existsSync(join(dir, "config.lock")), false);
  });
}
