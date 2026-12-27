import "./isolate.ts";

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_APP_SERVER, readAppServerSetting, readSwitch, readSwitches, writeAppServerSetting, writeSwitch } from "../src/config.ts";
import { acquireLock, defaultDeps, releaseLock } from "../src/fsafe.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();
const deps = defaultDeps();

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
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, app_server: "on", gemini_limits: "off", kimi_limits: "off", grok_limits: "off", repo_tags: "off" });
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
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, app_server: "on", gemini_limits: "on", kimi_limits: "off", grok_limits: "on", repo_tags: "on", ...future });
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

for (const [label, text, appServer] of [
  ["no config file", null, DEFAULT_APP_SERVER],
  ["a file with no switch", '{"version":1}', "off"],
  ["a file with app_server off and no Grok key", '{"version":1,"app_server":"off"}', "off"],
] as const) {
  test(`${label} gives the Grok switch on and keeps the other limit switches`, (t) => {
    const { dir, path } = setup(t);
    if (text !== null) writeFileSync(path, text, { mode: 0o600 });
    assert.equal(readSwitch(dir, "grok_limits", deps), "on");
    assert.equal(readSwitch(dir, "app_server", deps), appServer);
    for (const key of ["gemini_limits", "kimi_limits"] as const) assert.equal(readSwitch(dir, key, deps), "off", key);
  });
}

test("a saved Grok off stays off, also after a write of another switch", (t) => {
  const { dir } = setup(t);
  assert.ok(writeSwitch(dir, "grok_limits", "off", deps).ok);
  assert.equal(readSwitch(dir, "grok_limits", deps), "off");
  assert.ok(writeSwitch(dir, "gemini_limits", "on", deps).ok);
  assert.equal(readSwitch(dir, "grok_limits", deps), "off");
});

test("an invalid config gives the Grok switch off", (t) => {
  const { dir, path } = setup(t);
  writeFileSync(path, "{", { mode: 0o600 });
  assert.equal(readSwitch(dir, "grok_limits", deps), "off");
});

for (const value of ["on", "off", true]) {
  test(`a config of an earlier version loads with cursor_limits ${JSON.stringify(value)}`, (t) => {
    const { dir, path } = setup(t);
    writeFileSync(path, JSON.stringify({ version: 1, app_server: "on", cursor_limits: value, gemini_limits: "on", grok_limits: "off" }), { mode: 0o600 });
    assert.deepEqual(readSwitches(dir, deps), { app_server: "on", gemini_limits: "on", kimi_limits: "off", grok_limits: "off", repo_tags: "on" });
    assert.ok(writeSwitch(dir, "kimi_limits", "on", deps).ok);
    assert.deepEqual(readSwitches(dir, deps), { app_server: "on", gemini_limits: "on", kimi_limits: "on", grok_limits: "off", repo_tags: "on" });
  });
}
